import type { Database } from "bun:sqlite";
import type { Engine, Point } from "../types";

const minute = 60_000, hour = 60 * minute;
const metrics = ["gpu", "cpu", "watts", "cpuWatts", "temp", "fan", "bandwidth", "vramGiB", "ramGiB", "swapGiB", "kvPct"] as const;
type Hardware = typeof metrics[number];
type Usage = {
  monitored: number;
  observed: number;
  busy: number;
  gpuWh: number | null;
  cpuWh: number | null;
};
type Minute = Usage & { at: number; until: number } & Partial<Record<Hardware, number | null>>;
type Totals = {
  count: number;
  done: number;
  input: number | null;
  output: number | null;
  cacheRate: number | null;
  prefill: number | null;
  decode: number | null;
  mtp: number | null;
};
export type Summary = Usage & Totals & { label: string };
export type Hour = Pick<Totals, "count" | "input" | "output">;
export type Report = { periods: Summary[]; hours: Hour[]; energy: Usage[]; from: number };

const requestTotals = `
  COUNT(*) AS count, COUNT(CASE WHEN status = 'Done' THEN 1 END) AS done,
  SUM(input) AS input, SUM(output) AS output,
  1.0 * SUM(CASE WHEN input IS NOT NULL THEN cached END)
    / SUM(CASE WHEN cached IS NOT NULL THEN input END) AS cacheRate,
  AVG(CASE WHEN status != 'Error' AND COALESCE(http,0) < 400 AND input > 0 AND prefill > 0 THEN prefill END) AS prefill,
  AVG(CASE WHEN status != 'Error' AND COALESCE(http,0) < 400 AND output > 0
    THEN CASE WHEN decode > 0 THEN decode WHEN decodeMs > 0 THEN output * 1000.0 / decodeMs END END) AS decode,
  AVG(mtp) AS mtp`;
const usageTotals = `SUM(monitored) AS monitored, SUM(observed) AS observed, SUM(busy) AS busy,
  SUM(gpuWh) AS gpuWh, SUM(cpuWh) AS cpuWh`;

const emptyUsage = (): Usage => ({ monitored: 0, observed: 0, busy: 0, gpuWh: null, cpuWh: null });
function addUsage(a: Usage, b: Usage) {
  a.monitored += b.monitored;
  a.observed += b.observed;
  a.busy += b.busy;
  if (b.gpuWh != null) a.gpuWh = (a.gpuWh ?? 0) + b.gpuWh;
  if (b.cpuWh != null) a.cpuWh = (a.cpuWh ?? 0) + b.cpuWh;
}

export function localDay(at: number, offset = 0) {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime();
}

export function busyState(engine: Engine): boolean | undefined {
  if (!engine.online) return;
  if (engine.task?.slots != null) return engine.task.slots > 0;
  const phase = engine.phase?.toLowerCase();
  if (phase === "idle") return false;
  if (phase && ["prefill", "decode", "reading the prompt", "answering"].includes(phase)) return true;
}

/** One local minute per row. Keep the open minute in memory, including on the dashboard. */
export class History {
  private previous?: { point: Point; busy?: boolean };
  private pending?: Minute;
  private durations: Partial<Record<Hardware, number>> = {};
  private readonly session = emptyUsage();
  private cache?: { key: string; data: Report };
  private hardware?: { at: number; today: Usage; week: Usage; all: Usage; energy: Usage[] };

  constructor(private db: Database, private started: number) {
    db.run(`CREATE TABLE IF NOT EXISTS hardware_minutes (
      at INTEGER PRIMARY KEY, until INTEGER NOT NULL,
      monitored INTEGER NOT NULL, observed INTEGER NOT NULL, busy INTEGER NOT NULL,
      gpuWh REAL, cpuWh REAL, ${metrics.map(m => `${m} REAL`).join(", ")}
    )`);
  }

  sample(point: Point, busy?: boolean) {
    const last = this.previous;
    this.previous = { point, busy };
    if (!last) return;
    const start = last.point.at;
    // A suspended machine or disconnected collector must leave a gap, not hours of extrapolated load.
    if (point.at <= start || point.at - start > 30_000) { this.flush(); return; }
    for (let t = start; t < point.at;) {
      const at = Math.floor(t / minute) * minute;
      const until = Math.min(point.at, at + minute);
      this.add(at, until, until - t, last.point, last.busy);
      if (until === at + minute) this.flush();
      t = until;
    }
  }

  private add(at: number, until: number, ms: number, point: Point, busy?: boolean) {
    const current = this.pending ??= { at, until, ...emptyUsage() };
    current.until = until;
    for (const metric of metrics) {
      const value = point[metric];
      if (value == null) continue;
      const old = current[metric] ?? value;
      // A missing measurement contributes neither zero nor time to its own average.
      const duration = (this.durations[metric] ?? 0) + ms;
      this.durations[metric] = duration;
      current[metric] = old + (value - old) * ms / duration;
    }
    const usage = {
      monitored: ms, observed: busy == null ? 0 : ms, busy: busy ? ms : 0,
      gpuWh: point.watts == null ? null : point.watts * ms / 3_600_000,
      cpuWh: point.cpuWatts == null ? null : point.cpuWatts * ms / 3_600_000,
    };
    addUsage(current, usage);
    if (until > this.started) addUsage(this.session, usage);
  }

  flush() {
    const row = this.pending;
    if (!row) return;
    this.pending = undefined;
    this.durations = {};
    this.hardware = this.cache = undefined;
    // A restart can split one minute in two. Never sum overlapping monitors.
    const old = this.db.query<Minute, [number]>("SELECT * FROM hardware_minutes WHERE at = ?").get(row.at);
    if (old && old.until <= row.until - row.monitored) {
      for (const metric of metrics) {
        const a = old[metric], b = row[metric];
        row[metric] = a == null || b == null ? a ?? b
          : (a * old.monitored + b * row.monitored) / (old.monitored + row.monitored);
      }
      addUsage(row, old);
    } else if (old && old.monitored >= row.monitored) return;
    this.db.query(`INSERT OR REPLACE INTO hardware_minutes
      (at, until, monitored, observed, busy, gpuWh, cpuWh, ${metrics.join(",")})
      VALUES (?, ?, ?, ?, ?, ?, ?, ${metrics.map(() => "?").join(",")})`)
      .run(row.at, row.until, row.monitored, row.observed, row.busy, row.gpuWh, row.cpuWh,
        ...metrics.map(m => row[m] ?? null));
  }

  private usage(from: number, to: number): Usage {
    const result = this.db.query<Usage, [number, number]>(
      `SELECT ${usageTotals} FROM hardware_minutes WHERE at >= ? AND at < ?`).get(from, to);
    return result?.monitored ? result : emptyUsage();
  }

  private totals(from: number, to: number): Totals {
    return this.db.query<Totals, [number, number]>(
      `SELECT ${requestTotals} FROM requests WHERE ended >= ? AND ended < ?`).get(from, to)!;
  }

  /** Aggregate SQL runs on request changes or clock boundaries, never at the UI frame rate. */
  report(now: number, revision: string): Report {
    const at = Math.floor(now / minute) * minute, today = localDay(now);
    const key = `${revision}:${at}`;
    if (!this.hardware || this.hardware.at !== at) {
      const end = at + minute;
      this.hardware = {
        at, today: this.usage(today, end), week: this.usage(at - 168 * hour, end), all: this.usage(0, end),
        energy: Array.from({ length: 7 }, (_, i) => this.usage(localDay(now, i - 6), localDay(now, i - 5))),
      };
    }
    if (this.cache?.key !== key) {
      const periods = [this.started, today, now - 168 * hour, 0].map((start, i) => ({
        label: ["本次", "今日", "近7天", "累计"][i], ...this.totals(start, Number.MAX_SAFE_INTEGER), ...emptyUsage(),
      }));
      const from = now - 24 * hour;
      const hours = Array.from({ length: 24 }, (): Hour => ({ count: 0, input: null, output: null }));
      const rows = this.db.query<Hour & { i: number }, [number, number, number]>(
        `SELECT MIN(23, CAST((ended - ?) / 3600000 AS INTEGER)) AS i, COUNT(*) AS count, SUM(input) AS input, SUM(output) AS output
         FROM requests WHERE ended >= ? AND ended <= ? GROUP BY i`).all(from, from, now);
      for (const row of rows) hours[row.i] = row;
      this.cache = { key, data: { periods, hours, energy: [], from } };
    }
    const { data } = this.cache;
    const { week, all, energy, today: daily } = this.hardware;
    const current = this.pending ?? emptyUsage();
    const plus = (usage: Usage) => { const copy = { ...usage }; addUsage(copy, current); return copy; };
    const values = [this.session, plus(daily), plus(week), plus(all)];
    data.periods.forEach((row, i) => Object.assign(row, values[i]));
    data.energy = [...energy.slice(0, 6), plus(energy[6])];
    return data;
  }

  day(at: number): Summary {
    const end = localDay(at, 1);
    const usage = this.usage(at, end);
    if (this.pending && this.pending.at >= at && this.pending.at < end) addUsage(usage, this.pending);
    return { label: dayLabel(at), ...this.totals(at, end), ...usage };
  }

  firstDay(now: number) {
    const data = this.db.query<{ start: number | null }, []>(`SELECT MIN(t) AS start FROM (
      SELECT MIN(ended) AS t FROM requests UNION ALL SELECT MIN(at) FROM hardware_minutes)`).get();
    return localDay(Math.min(now, data?.start ?? now));
  }

  points(from: number, to: number): Point[] {
    const rows = this.db.query<Minute, [number, number]>(
      "SELECT * FROM hardware_minutes WHERE at >= ? AND at < ? ORDER BY at").all(from, to);
    if (this.pending && this.pending.at >= from && this.pending.at < to) rows.push(this.pending);
    const points: Point[] = [];
    for (const row of rows) {
      const last = points.at(-1);
      if (last && row.at - last.at > minute) points.push({ at: last.at + minute });
      const point: Point = { at: row.at };
      for (const metric of metrics) if (row[metric] != null) point[metric] = row[metric]!;
      points.push(point);
    }
    return points;
  }
}

export function dayLabel(at: number) {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
