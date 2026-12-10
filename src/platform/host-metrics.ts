import type { Host } from "../types";

/** Host sampling interval. CPU and power are rates, so a full second is a good window. */
export const HOST_SAMPLE_INTERVAL_MS = 1_000;

export function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export interface EnergyReading {
  /** Cumulative energy in microjoules. */
  energyUj: number;
  /** Counter width for wraparound, 0 when the kernel does not report it. */
  maxUj: number;
}

/**
 * Energy delta in microjoules, correcting a counter wraparound with the reported
 * range. Returns undefined when the counter went backwards and no range lets us
 * recover it: the caller degrades to "watts unknown" instead of a huge spike.
 */
export function energyDelta(prev: EnergyReading, cur: EnergyReading): number | undefined {
  if (!Number.isFinite(prev.energyUj) || !Number.isFinite(cur.energyUj)) return undefined;
  let delta = cur.energyUj - prev.energyUj;
  if (delta < 0) {
    const max = Math.max(prev.maxUj || 0, cur.maxUj || 0);
    if (max > 0) delta += max;
  }
  return delta >= 0 ? delta : undefined;
}

/** Sum the energy deltas of a fixed set of meters; a missing reading invalidates the set. */
export function packageEnergyUj(prev: EnergyReading[], cur: EnergyReading[]): number | undefined {
  if (prev.length === 0 || prev.length !== cur.length) return undefined;
  let totalUj = 0;
  for (let i = 0; i < cur.length; i += 1) {
    const delta = energyDelta(prev[i], cur[i]);
    if (delta === undefined) return undefined;
    totalUj += delta;
  }
  return totalUj;
}

/** Package power in watts across one or more energy meters over `dtMs`. */
export function energyWatts(prev: EnergyReading[], cur: EnergyReading[], dtMs: number): number | undefined {
  const uj = packageEnergyUj(prev, cur);
  return uj === undefined || !(dtMs > 0) ? undefined : uj / (dtMs * 1000);
}

/** Prefer exact counter deltas; account for each interval at most once. */
export function createHostPowerAccumulator() {
  let previous: { at: number; rapl?: EnergyReading[] } | undefined;
  let wh: number | undefined;
  return (at: number, rapl?: EnergyReading[], fallbackWatts?: number): Pick<Host, "watts" | "wh"> => {
    const dt = previous === undefined ? 0 : at - previous.at;
    const uj = dt > 0 && previous?.rapl && rapl ? packageEnergyUj(previous.rapl, rapl) : undefined;
    const watts = uj === undefined ? fallbackWatts : uj / (dt * 1000);
    if (watts !== undefined && dt > 0) {
      const delta = uj === undefined ? watts * dt / 3_600_000 : uj / 3_600_000_000;
      wh = (wh ?? 0) + delta;
    }
    previous = { at, rapl };
    return { watts: watts === undefined ? undefined : round(watts, 1), wh };
  };
}
