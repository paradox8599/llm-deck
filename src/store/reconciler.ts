import type { Database, Statement } from "bun:sqlite";
import type { EngineRecord, RequestRow, Status } from "../types";
import type { RequestStore } from "./db";
import { withRequestRates } from "../request-rates";

/** Default maximum |request.ended - engine.ended| for a candidate match. */
export const MATCH_WINDOW_MS = 5000;

type CompletedMtp = Pick<RequestRow, "id" | "ended"> & { mtp: number };

export interface ReconcilerOptions {
  /** Override the candidate time window in milliseconds. */
  windowMs?: number;
  /** A committed request's first valid completion measurement. */
  onCompletedMtp?: (row: CompletedMtp) => void;
}

interface RequestMtp {
  ended: number;
  status: Status;
  mtp: number | null;
}

interface EngineDbRow {
  rid: number;
  identity: string;
  engineId: string;
  model: string;
  ended: number;
  status: string | null;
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
  claimed: number;
  claimedBy: string | null;
}

interface RequestCandidate {
  id: string;
  model: string;
  ended: number;
  input: number | null;
  output: number | null;
}

/**
 * Joins the two independent streams that describe the same requests: rows
 * observed at the HTTP layer and records observed at the inference engine.
 *
 * Matching is deliberately conservative:
 * - same model, and `ended` within {@link MATCH_WINDOW_MS};
 * - when both sides carry the same token measure it must be equal (a
 *   disagreement is a conflict, not a match);
 * - a pair becomes a claim only when the request has exactly one candidate
 *   engine *and* that engine has exactly one candidate request. Any ambiguity
 *   leaves both sides unmatched for a later ingest.
 *
 * Engine records use a stable identity (`engineId` + `ended`) so a record that
 * is later reported with additional measurements updates the buffered row
 * instead of creating a second one; if the row is already claimed, the new
 * measurements are backfilled into its request. Claims and backfills run in a
 * single `BEGIN IMMEDIATE` transaction, keeping the one-to-one invariant
 * under interruption and across processes.
 */
export class Reconciler {
  private readonly store: RequestStore;
  private readonly db: Database;
  private readonly windowMs: number;
  private readonly onCompletedMtp?: ReconcilerOptions["onCompletedMtp"];
  private readonly findRequestMtp: Statement<RequestMtp, [string]>;
  private readonly upsertEngine: Statement;
  private readonly findEngine: Statement;
  private readonly findRequestCandidates: Statement;
  private readonly claimEngine: Statement;
  private readonly claimRequest: Statement;

  constructor(store: RequestStore, options: ReconcilerOptions = {}) {
    this.store = store;
    this.db = store.connection();
    this.windowMs = options.windowMs ?? MATCH_WINDOW_MS;
    this.onCompletedMtp = options.onCompletedMtp;
    this.findRequestMtp = this.db.prepare("SELECT ended, status, mtp FROM requests WHERE id = ?");

    // Worker history endpoints often return the same recent records every poll.
    // Enrich missing fields, but do not dirty the WAL (or invalidate stats) on replay.
    const fields = ["durationMs", "input", "output", "cached", "prefill", "decode", "prefillMs", "decodeMs", "mtp", "http", "path"];
    this.upsertEngine = this.db.prepare(
      `INSERT INTO engine_records
         (identity, engineId, model, ended, status, durationMs, input, output,
          cached, prefill, decode, prefillMs, decodeMs, mtp, http, path, claimed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(identity) DO UPDATE SET
         status = CASE
           WHEN excluded.status IS NULL THEN engine_records.status
           WHEN engine_records.status IS NULL THEN excluded.status
           WHEN engine_records.status = 'Done'
             AND excluded.status IN ('Error', 'Stopped', 'Trunc') THEN excluded.status
           ELSE engine_records.status
         END,
         ${fields.map(f => `${f} = COALESCE(engine_records.${f}, excluded.${f})`).join(", ")}
         WHERE (engine_records.status IS NULL AND excluded.status IS NOT NULL)
            OR (engine_records.status = 'Done' AND excluded.status IN ('Error', 'Stopped', 'Trunc'))
            OR ${fields.map(f => `(engine_records.${f} IS NULL AND excluded.${f} IS NOT NULL)`).join(" OR ")}`,
    );

    this.findEngine = this.db.prepare(
      `SELECT * FROM engine_records WHERE identity = ?`,
    );

    this.findRequestCandidates = this.db.prepare(
      `SELECT id, model, ended, input, output FROM requests
       WHERE matched = 0 AND model = ? AND ended BETWEEN ? AND ?`,
    );

    this.claimEngine = this.db.prepare(
      `UPDATE engine_records SET claimed = 1, claimedBy = ? WHERE rid = ?`,
    );

    this.claimRequest = this.db.prepare(
      `UPDATE requests SET
         status     = CASE WHEN status = 'Done' AND ? IS NOT NULL THEN ? ELSE status END,
         durationMs = COALESCE(durationMs, ?),
         input      = COALESCE(input, ?),
         output     = COALESCE(output, ?),
         cached     = COALESCE(cached, ?),
         prefill    = CASE WHEN status != 'Error' AND COALESCE(http, 0) < 400 AND ?
                           THEN COALESCE(CASE WHEN prefill > 0 THEN prefill END, ?) END,
         decode     = CASE WHEN status != 'Error' AND COALESCE(http, 0) < 400 AND ?
                           THEN COALESCE(CASE WHEN decode > 0 THEN decode END, ?) END,
         prefillMs  = COALESCE(prefillMs, ?),
         decodeMs   = COALESCE(decodeMs, ?),
         mtp        = COALESCE(mtp, ?),
         http       = COALESCE(http, ?),
         path       = COALESCE(path, ?),
         engineId   = COALESCE(engineId, ?),
         matched    = 1
       WHERE id = ?`,
    );

  }

  /**
   * Ingest one batch from each side. Duplicate requests are discarded, engine
   * records are merged by stable identity, then a reconciliation pass claims
   * the pairs that are unambiguous. All writes happen in one immediate
   * transaction so an interruption can never leave a request claimed without
   * its engine (or vice versa).
   */
  ingest(http: RequestRow[], engine: EngineRecord[]): void {
    if (!http.length && !engine.length) return;
    const mtpIds = this.onCompletedMtp ? new Set<string>() : undefined;
    const completedMtp: CompletedMtp[] = [];
    this.db.run("BEGIN IMMEDIATE");
    try {
      for (const row of http) {
        // A fresh llama-swap activity DB reuses numeric IDs. Keep the original
        // key for legacy rows and qualify collisions by their completion time.
        const previous = /^https?:\/\/[^/]+:\d+$/.test(row.id)
          ? this.db.query<{ ended: number }, [string]>("SELECT ended FROM requests WHERE id = ?").get(row.id) : null;
        const request = previous && previous.ended !== row.ended ? { ...row, id: `${row.id}:${row.ended}` } : row;
        if (mtpIds && request.mtp !== undefined && !this.findRequestMtp.get(request.id)) {
          mtpIds.add(request.id);
        }
        this.store.put(request);
      }

      let backfilled = false;
      let needsMatch = http.length > 0;
      for (const raw of engine) {
        const record = withRequestRates(raw);
        const identity = engineIdentity(record);
        const result = this.upsertEngine.run(
          identity,
          record.engineId,
          record.model,
          record.ended,
          record.status ?? null,
          record.durationMs ?? null,
          record.input ?? null,
          record.output ?? null,
          record.cached ?? null,
          record.prefill ?? null,
          record.decode ?? null,
          record.prefillMs ?? null,
          record.decodeMs ?? null,
          record.mtp ?? null,
          record.http ?? null,
          record.path ?? null,
        );

        if (!result.changes) continue;
        const merged = this.findEngine.get(identity) as EngineDbRow | null;
        if (merged && merged.claimed === 1 && merged.claimedBy !== null) {
          this.applyEngine(merged, merged.claimedBy, mtpIds);
          backfilled = true;
        } else needsMatch = true;
      }

      if (needsMatch) this.reconcile(mtpIds);
      // Read the final status once per ID, after all claims and backfills in
      // this transaction. Replays cannot re-emit an already stored MTP value.
      for (const id of mtpIds ?? []) {
        const row = this.findRequestMtp.get(id);
        if (row && row.status !== "Error" && row.mtp !== null &&
            Number.isFinite(row.mtp) && row.mtp >= 0 && row.mtp <= 1) {
          completedMtp.push({ id, ended: row.ended, mtp: row.mtp });
        }
      }
      this.db.run("COMMIT");
      if (backfilled) this.store.markChanged();
    } catch (error) {
      try {
        this.db.run("ROLLBACK");
      } catch {
        // The transaction was already aborted by SQLite.
      }
      throw error;
    }
    for (const row of completedMtp) this.onCompletedMtp?.(row);
  }

  private reconcile(mtpIds?: Set<string>): void {
    const engines = this.db
      .query("SELECT * FROM engine_records WHERE claimed = 0")
      .all() as EngineDbRow[];
    if (engines.length === 0) return;

    // engine rid -> ids of requests it could match, and the inverse count of
    // how many engines could match each request.
    const candidatesByEngine = new Map<number, string[]>();
    const engineCountByRequest = new Map<string, number>();

    for (const engine of engines) {
      const requests = this.findRequestCandidates.all(
        engine.model,
        engine.ended - this.windowMs,
        engine.ended + this.windowMs,
      ) as RequestCandidate[];

      const matched: string[] = [];
      for (const request of requests) {
        if (!tokensCompatible(request, engine)) continue;
        matched.push(request.id);
        engineCountByRequest.set(
          request.id,
          (engineCountByRequest.get(request.id) ?? 0) + 1,
        );
      }
      candidatesByEngine.set(engine.rid, matched);
    }

    let claimedAny = false;
    for (const engine of engines) {
      const candidates = candidatesByEngine.get(engine.rid) ?? [];
      if (candidates.length !== 1) continue; // ambiguous on the engine side
      const requestId = candidates[0];
      if (engineCountByRequest.get(requestId) !== 1) continue; // ambiguous on the request side

      this.applyEngine(engine, requestId, mtpIds);
      this.claimEngine.run(requestId, engine.rid);
      claimedAny = true;
    }

    if (claimedAny) this.store.markChanged();
  }

  private applyEngine(engine: EngineDbRow, requestId: string, mtpIds?: Set<string>) {
    if (mtpIds && engine.mtp !== null && this.findRequestMtp.get(requestId)?.mtp === null) {
      mtpIds.add(requestId);
    }
    const status = promotableStatus(engine.status);
    const valid = status !== "Error" && (engine.http ?? 0) < 400 ? 1 : 0;
    this.claimRequest.run(status, status, engine.durationMs, engine.input, engine.output, engine.cached,
      valid, engine.prefill, valid, engine.decode, engine.prefillMs, engine.decodeMs, engine.mtp, engine.http, engine.path, engine.engineId, requestId);
  }
}

/**
 * Only an explicit failure result may override a plain HTTP `Done`. HTTP
 * already carrying `Error`/`Stopped`/`Trunc` keeps its own, more precise value.
 */
function promotableStatus(status: string | null): Status | null {
  if (status === "Error" || status === "Stopped" || status === "Trunc") return status;
  return null;
}

/**
 * Stable engine-record identity: one engine finishes a request at one moment.
 * Measurements and status may be filled in over several sightings and must not
 * create a new identity.
 */
function engineIdentity(record: EngineRecord): string {
  return `${record.engineId}\u0000${record.ended}`;
}

/** Tokens present on both sides must agree; a disagreement is a conflict. */
function tokensCompatible(request: RequestCandidate, engine: EngineDbRow): boolean {
  if (request.input !== null && engine.input !== null && request.input !== engine.input) {
    return false;
  }
  if (request.output !== null && engine.output !== null && request.output !== engine.output) {
    return false;
  }
  return true;
}
