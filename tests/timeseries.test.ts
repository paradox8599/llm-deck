import { describe, expect, test } from "bun:test";
import { pointFromSnapshot, TimeSeries, WINDOWS, type WindowName } from "../src/store/timeseries";
import type { Metric, Point, Snapshot } from "../src/types";

const METRICS: Metric[] = [
  "kvPct", "mtp", "gpu", "bandwidth", "coreMHz", "watts", "temp", "fan",
  "cpu", "cpuWatts", "ramGiB", "swapGiB", "decode", "vramGiB",
];

describe("TimeSeries", () => {
  test("exports every window in order", () => {
    expect(WINDOWS).toEqual(["15s", "1m", "5m", "15m", "1h", "6h", "24h"]);
  });

  test("keeps exact recent samples for short windows", () => {
    const series = new TimeSeries();
    const base = 1_000_000;
    for (let i = 0; i < 120; i++) series.add({ at: base + i * 1_000, gpu: i });
    const points = series.read("15s", base + 119_000);
    // from = 104_000, so samples 104..119 inclusive.
    expect(points.length).toBe(16);
    expect(points[0]!.at).toBe(base + 104_000);
    expect(points[0]!.gpu).toBe(104);
    expect(points[points.length - 1]!.at).toBe(base + 119_000);
    expect(points[points.length - 1]!.gpu).toBe(119);
  });

  test("keeps recent completion timestamps, caps future timestamps, and ignores stale history", () => {
    const series = new TimeSeries(), now = 1_000_000;
    series.addCompletedMtp(now - 20 * 60_000, 0.25, now);
    series.addCompletedMtp(now - 1_000, 0, now);
    series.addCompletedMtp(now + 5_000, 1, now);
    expect(series.read("1h", now)).toEqual([
      { at: now - 1_000, mtp: 0, requestCompletion: true },
      { at: now, mtp: 100, requestCompletion: true },
    ]);
    const later = now + 30 * 60_000;
    series.add({ at: later, gpu: 20 });
    expect(series.read("1h", later)).toEqual([
      { at: 990_000, mtp: 50, requestCompletion: true },
      { at: later, gpu: 20 },
    ]);
  });
  test("all seven windows retain history beyond the raw ring", () => {
    const series = new TimeSeries();
    const step = 60_000;
    const base = 2_000_000;
    const count = 24 * 60 + 1; // 24 hours, one sample per minute
    for (let i = 0; i < count; i++) {
      series.add({ at: base + i * step, gpu: 40, temp: 60 });
    }
    const now = base + (count - 1) * step;
    for (const window of WINDOWS) {
      const points = series.read(window, now);
      expect(points.length).toBeGreaterThan(0);
      expect(points.every(p => p.at <= now)).toBe(true);
      expect(points.every(p => p.at >= now - duration(window))).toBe(true);
      expect(points.every(p => p.gpu === 40)).toBe(true);
      expect(points.every((p, i) => i === 0 || p.at >= points[i - 1]!.at)).toBe(true);
    }
    const day = series.read("24h", now);
    // One bucket every 3 minutes over a day is ~480 points, plus raw detail.
    expect(day.length).toBeGreaterThan(400);
    expect(day.length).toBeLessThan(520);
  });

  test("missing measurements stay missing, never zero", () => {
    const series = new TimeSeries();
    const base = 3_000_000;
    series.add({ at: base, gpu: 10 });
    series.add({ at: base + 1_000, gpu: 20, temp: 70 });
    series.add({ at: base + 2_000, temp: 71 });
    const points = series.read("15s", base + 2_000);
    expect(points[0]!.gpu).toBe(10);
    expect(points[0]!.temp).toBeUndefined();
    expect(points[1]!.temp).toBe(70);
    expect(points[2]!.gpu).toBeUndefined();
    expect("gpu" in points[2]!).toBe(false);
  });

  test("long-window buckets average each observed metric at the window's resolution", () => {
    const series = new TimeSeries();
    const base = 180_000 * 100;
    series.add({ at: base, gpu: 10 });
    series.add({ at: base + 500, gpu: 30, watts: 200 });
    series.add({ at: base + 15_000, gpu: 80 });
    const now = base + 20 * 60_000;
    series.add({ at: now, gpu: 90 }); // evicts the first three samples from the raw ring
    expect(series.read("1h", now).slice(0, -1)).toEqual([
      { at: base, gpu: 20, watts: 200 }, { at: base + 15_000, gpu: 80 },
    ]);
    expect(series.read("24h", now)[0]).toEqual({ at: base, gpu: 40, watts: 200 });
  });

  test("records all chart metrics in both raw points and history buckets", () => {
    const series = new TimeSeries(), at = 18_000_000;
    const before: Point = { at }, after: Point = { at: at + 500 }, average: Point = { at };
    METRICS.forEach((metric, i) => {
      before[metric] = i;
      after[metric] = i + 2;
      average[metric] = i + 1;
    });
    series.add(before);
    series.add(after);
    expect(series.read("15s", at + 500)).toEqual([before, after]);
    const now = at + 20 * 60_000;
    series.add({ at: now, cpuWatts: 0 });
    expect(series.read("1h", now)).toEqual([average, { at: now, cpuWatts: 0 }]);
  });

  test("converts snapshot units and preserves both missing readings and measured zero", () => {
    const state: Snapshot = { started: 0, service: "", gpu: { coreMHz: 2500, fan: 0 },
      host: { watts: 42, swapUsedMiB: 512, totalMiB: 3072, availableMiB: 1024 },
      engine: { online: true, phase: "Idle", task: { kvUsed: 32_768, kvTotal: 131_072 }, cache: [] },
      processes: [], logs: [] };
    expect(pointFromSnapshot(state, 123)).toMatchObject({
      at: 123, kvPct: 25, mtp: undefined, cpuWatts: 42, swapGiB: 0.5, ramGiB: 2, coreMHz: 2500, fan: 0,
    });
    state.engine.mtp = 0.75;
    expect(pointFromSnapshot(state, 124).mtp).toBe(75);
    state.engine.task = { kvUsed: 0, kvTotal: 0 };
    state.host = { swapUsedMiB: 0 };
    expect(pointFromSnapshot(state, 125)).toMatchObject({ kvPct: undefined, swapGiB: 0, cpuWatts: undefined });
  });

  test("raw and bucket rings stay bounded under a long high-rate stream", () => {
    const series = new TimeSeries();
    const base = 4_000_000;
    const count = 20_000;
    const step = 60_000; // about 14 days of virtual time
    for (let i = 0; i < count; i++) {
      series.add({ at: base + i * step, gpu: i % 100 });
    }
    const now = base + (count - 1) * step;
    const points = series.read("24h", now);
    expect(points.length).toBeGreaterThan(0);
    expect(points.length).toBeLessThan(1_500);
    expect(points.every(p => p.at >= now - duration("24h"))).toBe(true);
    expect(points.every(p => p.gpu !== undefined)).toBe(true);
  });
});

const DURATION: Record<WindowName, number> = {
  "15s": 15_000,
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1h": 3_600_000,
  "6h": 21_600_000,
  "24h": 86_400_000,
};
function duration(window: WindowName): number {
  return DURATION[window];
}
