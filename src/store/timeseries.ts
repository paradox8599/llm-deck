import type { Metric, Point, Snapshot } from "../types";

/** Selectable history spans, shortest to longest. */
export const WINDOWS = ["15s", "1m", "5m", "15m", "1h", "6h", "24h"] as const;
export type WindowName = (typeof WINDOWS)[number];

export const WINDOW_MS: Readonly<Record<WindowName, number>> = {
  "15s": 15_000,
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
  "6h": 21_600_000,
  "24h": 86_400_000,
};

const METRICS: readonly Metric[] = [
  "kvPct", "mtp", "gpu", "bandwidth", "coreMHz", "watts", "temp", "fan",
  "cpu", "cpuWatts", "ramGiB", "swapGiB", "decode", "vramGiB",
];

export function pointFromSnapshot({ gpu, host, engine }: Snapshot, at: number): Point {
  const { kvUsed, kvTotal } = engine.task ?? {};
  return {
    at,
    kvPct: kvUsed != null && kvTotal != null && kvTotal > 0 ? kvUsed / kvTotal * 100 : undefined,
    mtp: engine.mtp == null ? undefined : engine.mtp * 100,
    gpu: gpu.util, bandwidth: gpu.bandwidth, coreMHz: gpu.coreMHz,
    watts: gpu.watts, temp: gpu.temp, fan: gpu.fan,
    cpu: host.cpu, cpuWatts: host.watts,
    ramGiB: host.totalMiB == null || host.availableMiB == null ? undefined : (host.totalMiB - host.availableMiB) / 1024,
    swapGiB: host.swapUsedMiB == null ? undefined : host.swapUsedMiB / 1024,
    decode: engine.decode, vramGiB: gpu.usedMiB == null ? undefined : gpu.usedMiB / 1024,
  };
}
/**
 * Raw points are kept for recent detail only. Anything older is folded into
 * fixed-width buckets, so memory stays bounded no matter how long the process
 * runs or how fast samples arrive.
 */
const RAW_CAPACITY = 4096;
const RAW_MAX_AGE_MS = 15 * 60_000;

interface BucketSpec {
  /** Bucket width in milliseconds. */
  ms: number;
  /** Ring capacity, enough to cover one full window plus a small margin. */
  capacity: number;
}

/**
 * One bucket ring per window. Short windows keep finer buckets; long windows
 * use wider buckets so the ring never grows with the window span. Capacities
 * are sized to hold the whole window: capacity * ms >= window length.
 */
const BUCKETS: Record<WindowName, BucketSpec> = {
  "15s": { ms: 1_000, capacity: 17 },
  "1m": { ms: 1_000, capacity: 62 },
  "5m": { ms: 2_000, capacity: 152 },
  "15m": { ms: 5_000, capacity: 182 },
  "1h": { ms: 15_000, capacity: 242 },
  "6h": { ms: 60_000, capacity: 362 },
  "24h": { ms: 180_000, capacity: 482 },
};

interface Bucket {
  index: number;
  hasSnapshot: boolean;
  /** Per-metric sum and count. A metric without samples keeps both at zero. */
  sums: Float64Array;
  counts: Uint32Array;
}

class BucketRing {
  private readonly slots: (Bucket | undefined)[];
  /** Bucket index -> slot, so late samples can still update their bucket. */
  private readonly slotsByIndex = new Map<number, number>();
  private cursor = 0;
  private lastIndex = Number.NEGATIVE_INFINITY;

  constructor(private readonly spec: BucketSpec) {
    this.slots = new Array(spec.capacity);
  }

  add(p: Point, at: number): void {
    const index = Math.floor(at / this.spec.ms);
    const existing = this.slotsByIndex.get(index);
    if (existing !== undefined) {
      this.fold(this.slots[existing]!, p);
      return;
    }
    // Out-of-order samples older than the retained range are dropped instead
    // of corrupting the ring's chronological order.
    if (index < this.lastIndex) return;

    const bucket: Bucket = {
      index,
      hasSnapshot: false,
      sums: new Float64Array(METRICS.length),
      counts: new Uint32Array(METRICS.length),
    };
    const slot = this.cursor;
    const previous = this.slots[slot];
    if (previous) this.slotsByIndex.delete(previous.index);
    this.slots[slot] = bucket;
    this.slotsByIndex.set(index, slot);
    this.cursor = (slot + 1) % this.spec.capacity;
    this.lastIndex = index;
    this.fold(bucket, p);
  }

  /** Aggregate buckets that overlap `from` and end at or before `cutoff`. */
  read(from: number, cutoff: number, now: number): Point[] {
    const out: Point[] = [];
    const span = this.spec.ms;
    for (const bucket of this.slots) {
      if (!bucket) continue;
      const start = bucket.index * span;
      if (start + span <= from || start >= now || start + span > cutoff) continue;
      const at = Math.max(start, from);
      const point: Point = { at };
      if (!bucket.hasSnapshot) point.requestCompletion = true;
      let hasMetric = false;
      for (let i = 0; i < METRICS.length; i++) {
        const count = bucket.counts[i]!;
        if (count === 0) continue;
        point[METRICS[i]!] = bucket.sums[i]! / count;
        hasMetric = true;
      }
      if (hasMetric) out.push(point);
    }
    return out;
  }

  private fold(bucket: Bucket, p: Point): void {
    if (!p.requestCompletion) bucket.hasSnapshot = true;
    for (let i = 0; i < METRICS.length; i++) {
      const value = p[METRICS[i]!];
      if (value === undefined || !Number.isFinite(value)) continue;
      bucket.sums[i] += value;
      bucket.counts[i]++;
    }
  }
}

/**
 * Bounded in-memory history for every dashboard metric.
 *
 * Recent samples live in a raw ring so short windows keep exact timestamps.
 * Older samples are aggregated into per-window bucket rings; both rings use
 * fixed capacity, so adding samples forever cannot grow memory without limit.
 */
export class TimeSeries {
  private readonly raw: (Point | undefined)[] = new Array(RAW_CAPACITY);
  private rawHead = 0;
  private rawSize = 0;
  private latest = Number.NEGATIVE_INFINITY;
  private readonly buckets: Record<WindowName, BucketRing>;

  constructor() {
    this.buckets = {
      "15s": new BucketRing(BUCKETS["15s"]),
      "1m": new BucketRing(BUCKETS["1m"]),
      "5m": new BucketRing(BUCKETS["5m"]),
      "15m": new BucketRing(BUCKETS["15m"]),
      "1h": new BucketRing(BUCKETS["1h"]),
      "6h": new BucketRing(BUCKETS["6h"]),
      "24h": new BucketRing(BUCKETS["24h"]),
    };
  }

  addCompletedMtp(ended: number, mtp: number, now: number = Date.now()): void {
    // Keep the actual finish time for recent backfills and cap clock skew at
    // now. Older imports must not create apparent recent completions.
    if (!Number.isFinite(ended) || ended < now - RAW_MAX_AGE_MS) return;
    this.add({ at: Math.min(ended, now), mtp: mtp * 100, requestCompletion: true });
  }

  add(p: Point): void {
    if (!Number.isFinite(p.at)) return;
    this.latest = Math.max(this.latest, p.at);

    this.raw[this.rawHead] = p;
    this.rawHead = (this.rawHead + 1) % RAW_CAPACITY;
    if (this.rawSize < RAW_CAPACITY) this.rawSize++;

    // Time-based eviction keeps the raw ring from holding needless history
    // when the sample rate is low; the capacity check handles high rates.
    while (this.rawSize > 0) {
      const oldestSlot = (this.rawHead - this.rawSize + RAW_CAPACITY) % RAW_CAPACITY;
      const oldest = this.raw[oldestSlot];
      if (!oldest) {
        this.rawSize--;
        continue;
      }
      if (this.rawSize <= RAW_CAPACITY && oldest.at >= this.latest - RAW_MAX_AGE_MS) break;
      this.raw[oldestSlot] = undefined;
      this.rawSize--;
    }

    for (const name of WINDOWS) this.buckets[name].add(p, p.at);
  }

  /**
   * Return the points visible in `window`, oldest first. Recent points keep
   * their raw timestamps; older points are bucket averages. A metric that was
   * never measured in a bucket stays absent instead of becoming zero.
   */
  read(window: WindowName, now: number = Date.now()): Point[] {
    const span = WINDOW_MS[window];
    const from = now - span;

    const raw: Point[] = [];
    for (let i = 0; i < this.rawSize; i++) {
      const slot = (this.rawHead - this.rawSize + i + RAW_CAPACITY) % RAW_CAPACITY;
      const point = this.raw[slot];
      if (!point || point.at < from || point.at > now) continue;
      raw.push(point);
    }
    raw.sort((a, b) => a.at - b.at);

    // Buckets only cover history older than the raw ring, so no interval is
    // represented twice.
    const cutoff = raw.length > 0 ? raw[0]!.at : Number.POSITIVE_INFINITY;
    const older = this.buckets[window].read(from, cutoff, now);
    older.sort((a, b) => a.at - b.at);

    return older.length === 0 ? raw : raw.length === 0 ? older : older.concat(raw);
  }
}
