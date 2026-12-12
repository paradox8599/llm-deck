import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Period, RequestRow, Status } from "../types";
import { withRequestRates } from "../request-rates";
import { History } from "./history";

/**
 * Aggregated per-model statistics over a period.
 *
 * Every measurement is derived only from rows where the value is present;
 * when no row carries the measurement it is reported as `null` (unknown is
 * never silently treated as zero). `cacheRate` is token weighted and lives in
 * `0..1`. `prefillP50`/`decodeMean` & co. are throughputs in tokens/second.
 * `prefillMsP50`/`prefillMsP95` are prefill wall times in milliseconds
 * (measured, else estimated via {@link stageTime}), never throughput.
 * `input`/`output` are token sums over rows carrying the value.
 */
export interface ModelStats {
  model: string;
  count: number;
  done: number;
  error: number;
  stopped: number;
  trunc: number;
  /** sum(cached) / sum(input) over rows with both values present, 0..1. */
  cacheRate: number | null;
  prefillP50: number | null;
  prefillP95: number | null;
  /** Prefill wall time (ms), measured or estimated, P50/P95. */
  prefillMsP50: number | null;
  prefillMsP95: number | null;
  decodeMean: number | null;
  decodeP50: number | null;
  mtpMean: number | null;
  /** Σinput over rows carrying `input`, null when none does. */
  input: number | null;
  /** Σoutput over rows carrying `output`, null when none does. */
  output: number | null;
}

/**
 * Cross-model statistics over every request in the current session.
 *
 * Unlike {@link ModelStats}, percentiles here are computed over all rows as
 * one population instead of averaging per-model percentiles. `prefillMsP50`/
 * `prefillMsP95` are milliseconds and prefer measured `prefillMs`/`decodeMs`,
 * falling back to a token/throughput estimate through {@link stageTime}.
 * `decodeMean`/`decodeP50` are decode throughputs in tokens/second (never
 * milliseconds). A metric with no measurable rows is `null`, never zero.
 * `input`/`output` are token sums over rows carrying the value.
 */
export interface SessionStats {
  count: number;
  done: number;
  error: number;
  stopped: number;
  trunc: number;
  /** sum(cached) / sum(input) over rows with both values present, 0..1. */
  cacheRate: number | null;
  prefillMsP50: number | null;
  prefillMsP95: number | null;
  decodeMean: number | null;
  decodeP50: number | null;
  mtpMean: number | null;
  input: number | null;
  output: number | null;
}

export type Stage = "prefill" | "decode";

const REQUEST_COLUMNS = [
  "id",
  "model",
  "ended",
  "status",
  "durationMs",
  "input",
  "output",
  "cached",
  "prefill",
  "decode",
  "prefillMs",
  "decodeMs",
  "mtp",
  "http",
  "path",
  "engineId",
] as const;

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS requests (
  id         TEXT PRIMARY KEY,
  model      TEXT    NOT NULL,
  ended      INTEGER NOT NULL,
  status     TEXT    NOT NULL,
  durationMs REAL,
  input      REAL,
  output     REAL,
  cached     REAL,
  prefill    REAL,
  decode     REAL,
  prefillMs  REAL,
  decodeMs   REAL,
  mtp        REAL,
  http       INTEGER,
  path       TEXT,
  engineId   TEXT,
  matched    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_requests_ended ON requests(ended);
CREATE INDEX IF NOT EXISTS idx_requests_model_ended ON requests(model, ended);
CREATE INDEX IF NOT EXISTS idx_requests_match ON requests(matched, model, ended);

CREATE TABLE IF NOT EXISTS engine_records (
  rid        INTEGER PRIMARY KEY AUTOINCREMENT,
  identity   TEXT    NOT NULL UNIQUE,
  engineId   TEXT    NOT NULL,
  model      TEXT    NOT NULL,
  ended      INTEGER NOT NULL,
  status     TEXT,
  durationMs REAL,
  input      REAL,
  output     REAL,
  cached     REAL,
  prefill    REAL,
  decode     REAL,
  prefillMs  REAL,
  decodeMs   REAL,
  mtp        REAL,
  http       INTEGER,
  path       TEXT,
  claimed    INTEGER NOT NULL DEFAULT 0,
  claimedBy  TEXT
);
CREATE INDEX IF NOT EXISTS idx_engine_claimed ON engine_records(claimed, model, ended);
`;

/**
 * Measurement columns added after the initial schema. Older databases created
 * before they existed are upgraded in place on open; `CREATE TABLE IF NOT
 * EXISTS` cannot add columns to an existing table.
 */
const STAGE_COLUMNS = [
  { table: "requests", column: "prefillMs" },
  { table: "requests", column: "decodeMs" },
  { table: "engine_records", column: "prefillMs" },
  { table: "engine_records", column: "decodeMs" },
] as const;

/**
 * Durable request store backed by SQLite.
 *
 * The connection runs in WAL mode with `synchronous = NORMAL`, so a writer
 * never blocks readers and committed rows survive process restarts.
 */
export class RequestStore {
  readonly history: History;
  private readonly db: Database;
  private readonly sessionStart: number;
  private readonly insertRequest: ReturnType<Database["prepare"]>;
  private closed = false;
  /** Bumped whenever the `requests` table changes; gates the stats cache. */
  private version = 0;
  private readonly statsCache = new Map<string, StatsCacheEntry>();
  private sessionStatsCache: SessionStatsCacheEntry | null = null;

  constructor(path: string, sessionStart: number) {
    if (path !== ":memory:" && path !== "") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new Database(path, { create: true });
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA synchronous = NORMAL;");
    // Wait for a competing writer instead of failing immediately; the
    // reconciler issues BEGIN IMMEDIATE transactions across processes.
    this.db.run("PRAGMA busy_timeout = 5000;");
    this.db.run(SCHEMA);
    this.migrate();
    this.sessionStart = sessionStart;
    this.history = new History(this.db, sessionStart);
    // Deduplicate purely by request id: a repeated id never inserts a second
    // row and never rewrites the first one.
    this.insertRequest = this.db.prepare(
      `INSERT OR IGNORE INTO requests
         (id, model, ended, status, durationMs, input, output, cached,
          prefill, decode, prefillMs, decodeMs, mtp, http, path, engineId, matched)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    );
  }

  /**
   * Add stage-measurement columns to databases created before they existed.
   * Concurrent starts are safe: `BEGIN IMMEDIATE` serialises the check-then-
   * alter so only one process adds the column and the others see it committed.
   */
  private migrate(): void {
    this.db.run("BEGIN IMMEDIATE");
    try {
      for (const { table, column } of STAGE_COLUMNS) {
        if (!this.hasColumn(table, column)) {
          this.db.run(`ALTER TABLE ${table} ADD COLUMN ${column} REAL`);
        }
      }
      this.db.run("COMMIT");
    } catch (error) {
      try {
        this.db.run("ROLLBACK");
      } catch {
        // The transaction was already aborted by SQLite.
      }
      // A concurrent migrator may have added a column since our snapshot;
      // proceed only if every expected column now exists.
      if (STAGE_COLUMNS.every(({ table, column }) => this.hasColumn(table, column))) return;
      throw error;
    }
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
    return rows.some((row) => row.name === column);
  }

  /**
   * Internal SQLite handle for the {@link Reconciler}. Not part of the public
   * query surface; callers outside the store/reconciler pair should use the
   * typed methods below.
   * @internal
   */
  connection(): Database {
    return this.db;
  }

  /** Insert a request, deduplicating on `id`. */
  put(row: RequestRow): void {
    row = withRequestRates(row);
    const result = this.insertRequest.run(
      row.id,
      row.model,
      row.ended,
      row.status,
      row.durationMs ?? null,
      row.input ?? null,
      row.output ?? null,
      row.cached ?? null,
      row.prefill ?? null,
      row.decode ?? null,
      row.prefillMs ?? null,
      row.decodeMs ?? null,
      row.mtp ?? null,
      row.http ?? null,
      row.path ?? null,
      row.engineId ?? null,
    );
    // A duplicate id is a no-op and must not throw away a still-valid cache.
    if (result.changes > 0) this.markChanged();
  }

  /**
   * Signal that stored request rows changed outside {@link put} (the
   * reconciler backfills metrics), invalidating cached aggregations.
   * @internal
   */
  markChanged(): void {
    this.version++;
    this.statsCache.clear();
    this.sessionStatsCache = null;
  }

  /**
   * Requests whose `ended` falls inside `period` (optionally filtered to one
   * model), newest first. `limit`/`offset` paginate the same deterministic
   * ordering (`ended DESC, id DESC`).
   */
  list(period: Period, model?: string, limit?: number, offset?: number): RequestRow[] {
    return this.queryRows(period, model, Date.now(), limit, offset);
  }

  positionOf(row: RequestRow, period: Period, model?: string) {
    const start = this.periodStart(period);
    if (start != null && row.ended < start) return;
    const query = `SELECT COUNT(*) AS n FROM requests WHERE (ended, id) > (?, ?)${model ? " AND model = ?" : ""}`;
    const result = this.db.query(query).get(row.ended, row.id, ...(model ? [model] : [])) as { n: number };
    return result.n;
  }

  count(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM requests").get()!.n;
  }

  revision() {
    return `${this.version}:${this.readDataVersion()}`;
  }

  report(now = Date.now()) {
    return this.history.report(now, this.revision());
  }

  private queryRows(
    period: Period,
    model: string | undefined,
    now: number,
    limit?: number,
    offset?: number,
  ): RequestRow[] {
    const where: string[] = [];
    const params: (string | number)[] = [];

    const start = this.periodStart(period, now);
    if (start !== null) {
      where.push("ended >= ?");
      params.push(start);
    }
    if (model !== undefined) {
      where.push("model = ?");
      params.push(model);
    }

    let sql = "SELECT * FROM requests";
    if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
    sql += " ORDER BY ended DESC, id DESC";

    if (limit !== undefined) {
      sql += " LIMIT ?";
      params.push(limit);
      if (offset !== undefined) {
        sql += " OFFSET ?";
        params.push(offset);
      }
    } else if (offset !== undefined) {
      sql += " LIMIT -1 OFFSET ?";
      params.push(offset);
    }

    const rows = this.db.query(sql).all(...params) as RequestDbRow[];
    return rows.map(toRequestRow);
  }

  /** Per-model {@link ModelStats} for the period, models sorted by name. */
  stats(period: Period, model?: string): ModelStats[] {
    const key = `${period}\u0000${model ?? ""}`;
    const now = Date.now();
    const dataVersion = this.readDataVersion();
    const cached = this.statsCache.get(key);
    if (
      cached &&
      cached.version === this.version &&
      cached.dataVersion === dataVersion &&
      now < cached.validUntil
    ) {
      return cached.result.map((entry) => ({ ...entry }));
    }

    const rows = this.queryRows(period, model, now);
    const groups = new Map<string, RequestRow[]>();
    for (const row of rows) {
      const bucket = groups.get(row.model);
      if (bucket) bucket.push(row);
      else groups.set(row.model, [row]);
    }

    const result = [...groups.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, group]) => computeStats(name, group));

    this.statsCache.set(key, {
      version: this.version,
      dataVersion,
      validUntil: statsValidUntil(period, rows, now),
      result,
    });

    return result.map((entry) => ({ ...entry }));
  }

  /**
   * Cross-model statistics for every request in the current session.
   *
   * Percentiles treat all models as one population (a slow model's requests
   * are not hidden behind a per-model average). Prefill wall times use
   * measured values when present and otherwise the token/throughput estimate
   * from {@link stageTime}; decode throughput comes from `row.decode` (tok/s),
   * derived from `output`/`decodeMs` only when it is missing. Results are
   * cached on the same version signal as {@link stats}, so the TUI can call
   * this every frame.
   */
  sessionStats(): SessionStats {
    const dataVersion = this.readDataVersion();
    const cached = this.sessionStatsCache;
    if (
      cached &&
      cached.version === this.version &&
      cached.dataVersion === dataVersion
    ) {
      return { ...cached.result };
    }

    // `session` is anchored at the constructor start and never gains or loses
    // rows as wall-clock time advances, so no time-based expiry is needed.
    const rows = this.queryRows("session", undefined, Date.now());
    const result = computeSessionStats(rows);

    this.sessionStatsCache = { version: this.version, dataVersion, result };
    return { ...result };
  }

  /**
   * SQLite bumps `data_version` for a connection whenever another connection
   * commits, which is how cached stats notice a writer in another process.
   * The connection's own commits are covered by {@link markChanged}.
   */
  private readDataVersion(): number {
    const row = this.db.query("PRAGMA data_version").get() as
      | { data_version: number }
      | null;
    return row?.data_version ?? 0;
  }

  /** Request rows for the period as RFC 4180 CSV (header included). */
  csv(period: Period, model?: string): string {
    const lines: string[] = [REQUEST_COLUMNS.join(",")];
    for (const row of this.list(period, model)) {
      const record = row as unknown as Record<string, unknown>;
      lines.push(REQUEST_COLUMNS.map((column) => csvField(record[column])).join(","));
    }
    return lines.join("\n") + "\n";
  }

  close(): void {
    if (this.closed) return;
    try {
      this.history.flush();
    } finally {
      // Finalize cached statements immediately so Windows releases the file even on a failed write.
      this.db.close(true);
      this.closed = true;
    }
  }

  private periodStart(period: Period, now: number = Date.now()): number | null {
    switch (period) {
      case "session":
        return this.sessionStart;
      case "today": {
        const midnight = new Date(now);
        midnight.setHours(0, 0, 0, 0);
        return midnight.getTime();
      }
      case "7d":
        return now - SEVEN_DAYS_MS;
      case "all":
        return null;
    }
  }
}

interface StatsCacheEntry {
  version: number;
  /**
   * `PRAGMA data_version` at compute time. It changes when another connection
   * commits, so a second process writing requests also invalidates this cache.
   */
  dataVersion: number;
  /** Wall-clock instant after which the period's row set may have changed. */
  validUntil: number;
  result: ModelStats[];
}

interface SessionStatsCacheEntry {
  version: number;
  dataVersion: number;
  result: SessionStats;
}

/**
 * How long a computed `stats` result stays exact without re-reading rows.
 *
 * - `all` and `session` never gain or lose rows as wall-clock time advances.
 * - `today` flips at the next local midnight.
 * - `7d` is rolling: the oldest included row drops out exactly at
 *   `ended + 7d`, so that is the next possible change.
 *
 * Any insert or reconciliation backfill bumps the store version and clears
 * the cache separately, so this only tracks time-driven changes.
 */
function statsValidUntil(period: Period, rows: RequestRow[], now: number): number {
  switch (period) {
    case "session":
    case "all":
      return Number.POSITIVE_INFINITY;
    case "today": {
      const next = new Date(now);
      next.setDate(next.getDate() + 1);
      next.setHours(0, 0, 0, 0);
      return next.getTime();
    }
    case "7d": {
      let oldest = Number.POSITIVE_INFINITY;
      for (const row of rows) {
        if (row.ended < oldest) oldest = row.ended;
      }
      return oldest === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : oldest + SEVEN_DAYS_MS;
    }
  }
}

interface RequestDbRow {
  id: string;
  model: string;
  ended: number;
  status: Status;
  durationMs: number | null;
  input: number | null;
  output: number | null;
  cached: number | null;
  prefill: number | null;
  decode: number | null;
  prefillMs: number | null;
  decodeMs: number | null;
  mtp: number | null;
  http: number | null;
  path: string | null;
  engineId: string | null;
}

function toRequestRow(row: RequestDbRow): RequestRow {
  const out: RequestRow = {
    id: row.id,
    model: row.model,
    ended: row.ended,
    status: row.status,
  };
  if (row.durationMs !== null) out.durationMs = row.durationMs;
  if (row.input !== null) out.input = row.input;
  if (row.output !== null) out.output = row.output;
  if (row.cached !== null) out.cached = row.cached;
  if (row.prefill !== null) out.prefill = row.prefill;
  if (row.decode !== null) out.decode = row.decode;
  if (row.prefillMs !== null) out.prefillMs = row.prefillMs;
  if (row.decodeMs !== null) out.decodeMs = row.decodeMs;
  if (row.mtp !== null) out.mtp = row.mtp;
  if (row.http !== null) out.http = row.http;
  if (row.path !== null) out.path = row.path;
  if (row.engineId !== null) out.engineId = row.engineId;
  return withRequestRates(out);
}

/**
 * Measured or estimated wall-clock milliseconds spent in one stage.
 *
 * A measured `prefillMs`/`decodeMs` always wins. When it is absent the value
 * is estimated from token counts and throughput (tok/s):
 *
 * - prefill: `(input - cached) * 1000 / prefill`; requires both `input` and
 *   `cached` to be known, since the cached tokens were not prefilled.
 * - decode: `output * 1000 / decode`.
 *
 * Returns `undefined` when neither the measurement nor a valid estimate is
 * available; unknown is never coerced to zero.
 */
export function stageTime(row: RequestRow, stage: Stage): number | undefined {
  if (stage === "prefill") {
    if (row.prefillMs !== undefined) return row.prefillMs;
    if (
      row.input === undefined ||
      row.cached === undefined ||
      row.prefill === undefined ||
      row.prefill <= 0
    ) {
      return undefined;
    }
    const fresh = row.input - row.cached;
    if (fresh < 0) return undefined;
    return (fresh * 1000) / row.prefill;
  }

  if (row.decodeMs !== undefined) return row.decodeMs;
  if (row.output === undefined || row.decode === undefined || row.decode <= 0) {
    return undefined;
  }
  return (row.output * 1000) / row.decode;
}

interface RowTotals {
  count: number;
  done: number;
  error: number;
  stopped: number;
  trunc: number;
  cacheRate: number | null;
  /** Σinput over rows carrying `input`, `null` when no row does. */
  input: number | null;
  /** Σoutput over rows carrying `output`, `null` when no row does. */
  output: number | null;
  /** Prefill throughput (tok/s), one sample per row carrying `prefill`. */
  prefillRates: number[];
  /** Decode throughput (tok/s), measured or derived per row. */
  decodeRates: number[];
  /** Prefill wall time (ms), measured or estimated per row. */
  prefillTimes: number[];
  mtps: number[];
}

/**
 * Whether decode throughput was reported, or can be derived from a measured
 * decode duration and known output tokens: `output * 1000 / decodeMs`. This
 * keeps a measured stage duration usable even when the engine omitted tok/s.
 */
function decodeRate(row: RequestRow): number | undefined {
  if (row.decode !== undefined) return row.decode;
  if (row.decodeMs !== undefined && row.decodeMs > 0 && row.output !== undefined) {
    return (row.output * 1000) / row.decodeMs;
  }
  return undefined;
}

/** Shared status, cache, token and stage accumulation for both stat shapes. */
function accumulate(rows: RequestRow[]): RowTotals {
  let done = 0;
  let error = 0;
  let stopped = 0;
  let trunc = 0;
  let cacheInput = 0;
  let cacheCached = 0;
  let cacheSamples = 0;
  let inputSum = 0;
  let inputSamples = 0;
  let outputSum = 0;
  let outputSamples = 0;

  const prefillRates: number[] = [];
  const decodeRates: number[] = [];
  const prefillTimes: number[] = [];
  const mtps: number[] = [];

  for (const row of rows) {
    switch (row.status) {
      case "Done":
        done++;
        break;
      case "Error":
        error++;
        break;
      case "Stopped":
        stopped++;
        break;
      case "Trunc":
        trunc++;
        break;
    }

    if (row.input !== undefined) {
      inputSum += row.input;
      inputSamples++;
    }
    if (row.output !== undefined) {
      outputSum += row.output;
      outputSamples++;
    }
    if (row.input !== undefined && row.cached !== undefined) {
      cacheInput += row.input;
      cacheCached += row.cached;
      cacheSamples++;
    }

    if (row.mtp !== undefined) mtps.push(row.mtp);
    if (row.status === "Error" || (row.http ?? 0) >= 400) continue;
    if (row.prefill !== undefined) prefillRates.push(row.prefill);
    const rate = decodeRate(row);
    if (rate !== undefined && rate > 0) decodeRates.push(rate);
    const prefillTime = stageTime(row, "prefill");
    if ((row.input ?? 0) > 0 && prefillTime !== undefined && prefillTime > 0) prefillTimes.push(prefillTime);
  }

  return {
    count: rows.length,
    done,
    error,
    stopped,
    trunc,
    cacheRate: cacheSamples > 0 && cacheInput > 0
      ? clamp01(cacheCached / cacheInput)
      : null,
    input: inputSamples > 0 ? inputSum : null,
    output: outputSamples > 0 ? outputSum : null,
    prefillRates,
    decodeRates,
    prefillTimes,
    mtps,
  };
}

function computeStats(model: string, rows: RequestRow[]): ModelStats {
  const totals = accumulate(rows);
  const [prefillP50, prefillP95] = percentiles(totals.prefillRates, [0.5, 0.95]);
  const [prefillMsP50, prefillMsP95] = percentiles(totals.prefillTimes, [0.5, 0.95]);

  return {
    model,
    count: totals.count,
    done: totals.done,
    error: totals.error,
    stopped: totals.stopped,
    trunc: totals.trunc,
    cacheRate: totals.cacheRate,
    prefillP50,
    prefillP95,
    prefillMsP50,
    prefillMsP95,
    decodeMean: mean(totals.decodeRates),
    decodeP50: percentiles(totals.decodeRates, [0.5])[0] ?? null,
    mtpMean: mean(totals.mtps),
    input: totals.input,
    output: totals.output,
  };
}

function computeSessionStats(rows: RequestRow[]): SessionStats {
  const totals = accumulate(rows);
  const [prefillMsP50, prefillMsP95] = percentiles(totals.prefillTimes, [0.5, 0.95]);

  return {
    count: totals.count,
    done: totals.done,
    error: totals.error,
    stopped: totals.stopped,
    trunc: totals.trunc,
    cacheRate: totals.cacheRate,
    prefillMsP50,
    prefillMsP95,
    decodeMean: mean(totals.decodeRates),
    decodeP50: percentiles(totals.decodeRates, [0.5])[0] ?? null,
    mtpMean: mean(totals.mtps),
    input: totals.input,
    output: totals.output,
  };
}

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

/**
 * Linear-interpolation percentiles (the common "inclusive" definition).
 * Sorts the sample once for every requested percentile.
 */
function percentiles(values: number[], ps: number[]): Array<number | null> {
  if (values.length === 0) return ps.map(() => null);
  const sorted = [...values].sort((a, b) => a - b);
  return ps.map((p) => percentileSorted(sorted, p));
}

function percentileSorted(sorted: number[], p: number): number {
  if (sorted.length === 1) return sorted[0];
  const index = p * (sorted.length - 1);
  const low = Math.floor(index);
  const high = Math.ceil(index);
  if (low === high) return sorted[low];
  return sorted[low] + (sorted[high] - sorted[low]) * (index - low);
}

function csvField(value: unknown): string {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}
