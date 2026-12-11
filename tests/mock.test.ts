import { describe, expect, it } from "bun:test";
import { startMock } from "../src/collectors/mock";
import type { Point, RequestRow, Snapshot } from "../src/types";

function runMock() {
  const rows: RequestRow[] = [];
  const points: Point[] = [];
  const logs: string[] = [];
  const state: Snapshot = {
    started: Date.now(),
    service: "",
    gpu: {},
    host: {},
    engine: { online: false, cache: [] },
    processes: [],
    logs: [],
  };
  const { stop } = startMock(
    state,
    (point) => points.push(point),
    (row) => rows.push(row),
    (message) => logs.push(message),
  );
  stop();
  return { rows, points, logs, state };
}

describe("startMock", () => {
  it("seeds history that is overwhelmingly Done with all three rare failures", () => {
    const { rows } = runMock();
    expect(rows.length).toBeGreaterThan(40);

    const done = rows.filter((row) => row.status === "Done").length;
    expect(done / rows.length).toBeGreaterThanOrEqual(0.9);

    const statuses = new Set(rows.map((row) => row.status));
    expect(statuses.has("Error")).toBe(true);
    expect(statuses.has("Stopped")).toBe(true);
    expect(statuses.has("Trunc")).toBe(true);
    expect(statuses.size).toBe(4);

    // A short window must never accumulate the old 9-of-26 anomaly burst.
    const latest = rows.toSorted((a, b) => b.ended - a.ended).slice(0, 26);
    expect(latest.filter((row) => row.status === "Done").length / latest.length).toBeGreaterThanOrEqual(0.9);

    const ids = new Set(rows.map((row) => row.id));
    expect(ids.size).toBe(rows.length);
  });

  it("keeps token counts, speeds and elapsed time consistent per request", () => {
    const { rows } = runMock();
    for (const row of rows) {
      expect(typeof row.input).toBe("number");
      expect(typeof row.cached).toBe("number");
      expect(typeof row.output).toBe("number");
      expect(typeof row.prefill).toBe("number");
      expect(typeof row.prefillMs).toBe("number");
      expect(typeof row.durationMs).toBe("number");
      expect(row.cached!).toBeLessThan(row.input!);

      const fresh = Math.max(0, (row.input ?? 0) - (row.cached ?? 0));
      expect(Math.abs(fresh * 1_000 / row.prefillMs! - row.prefill!)).toBeLessThan(0.02 * row.prefill!);

      if (row.status === "Error") {
        expect(row.output).toBe(0);
        expect(row.decode).toBeUndefined();
        expect(row.decodeMs).toBeUndefined();
        expect(row.durationMs).toBe(row.prefillMs);
        continue;
      }

      expect(typeof row.decodeMs).toBe("number");
      expect(typeof row.decode).toBe("number");
      expect(row.output!).toBeGreaterThan(0);
      expect(Math.abs(row.output! * 1_000 / row.decodeMs! - row.decode!)).toBeLessThan(0.02 * row.decode!);
      expect(row.durationMs).toBe((row.prefillMs ?? 0) + (row.decodeMs ?? 0));
      expect(typeof row.mtp).toBe("number");
      expect(row.mtp!).toBeGreaterThan(0);
      expect(row.mtp!).toBeLessThan(1);
    }
  });

  it("provides simulated request counts, checkpoints and headless GPU processes", () => {
    const { rows, state } = runMock();
    expect(state.requestDetail).toBeDefined();
    for (const row of rows) {
      const detail = state.requestDetail!(row.id)!;
      expect(detail).toBeDefined();
      expect(detail.accepted).toBeLessThanOrEqual(detail.generated!);
      if (detail.generated) expect(detail.accepted! / detail.generated).toBe(row.mtp!);
      else expect(row.output).toBe(0);
      if (row.status === "Error") {
        expect(detail.checkpoints).toBe(0);
        expect(detail.checkpointMiB).toBe(0);
      } else {
        expect(detail.checkpoints!).toBeGreaterThan(0);
        expect(detail.checkpointMiB!).toBeGreaterThan(0);
      }
    }
    // Unknown ids stay unknown instead of being guessed.
    expect(state.requestDetail!("missing")).toBeUndefined();
    // Headless host: the persistence daemon replaces the desktop Xorg process.
    expect(state.processes.some(p => p.name === "nvidia-persistenced")).toBe(true);
    expect(state.processes.some(p => p.name === "Xorg")).toBe(false);
    for (const process of state.processes) expect(typeof process.gpu).toBe("number");
  });

  it("exposes a simulated role, an unmanaged tunnel and a host load average", () => {
    const { state } = runMock();
    expect(state.service).toBe("本地模拟");
    expect(state.mode).toBe("本地模拟");
    expect(state.tunnel).toBe("未托管");
    expect(state.host.loadavg).toHaveLength(3);
    for (const value of state.host.loadavg!) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
  });

  it("exposes a real live task, backend, cache and log lines", () => {
    const { state, points, logs } = runMock();
    const engine = state.engine;
    expect(engine.online).toBe(true);
    expect(engine.backend).toBe("strata");
    expect(engine.model).toBe("Qwen4-35B-A3B");
    expect(engine.task).toBeDefined();

    const task = engine.task!;
    expect(task.accepted!).toBeLessThanOrEqual(task.output!);
    expect(task.accepted!).toBeLessThanOrEqual(task.drafted!);
    expect(task.prefilled!).toBeGreaterThanOrEqual(task.cached!);
    for (const value of [
      task.input,
      task.cached,
      task.output,
      task.outputLimit,
      task.prefilled,
      task.elapsedMs,
      task.accepted,
      task.drafted,
      task.slots,
      task.slotsTotal,
      task.queued,
      task.context,
      task.kvUsed,
      task.kvTotal,
    ]) {
      expect(typeof value).toBe("number");
    }

    expect(engine.cache.length).toBeGreaterThanOrEqual(3);
    expect(engine.cache[0]).toContain("context 131072 tok");
    expect(logs.length).toBeGreaterThanOrEqual(3);
    expect(points.length).toBeGreaterThan(0);
  });

  it("keeps resident KV while idle and accumulates CPU energy from changing power", async () => {
    const now = Date.now;
    let at = now();
    let onIdle!: () => void;
    const idle = new Promise<void>(resolve => { onIdle = resolve; });
    const state: Snapshot = { started: at, service: "", gpu: {}, host: {},
      engine: { online: false, cache: [] }, processes: [], logs: [] };
    Date.now = () => at;
    try {
      const points: Point[] = [];
      const { stop } = startMock(state, point => points.push(point), () => {}, line => {
        if (line.endsWith(" Idle")) onIdle();
      });
      try {
        const first = state.host;
        at += 8_000;
        await Promise.race([idle, Bun.sleep(1_500)]);
        expect(state.engine.phase).toBe("Idle");
        expect(state.engine.task).toMatchObject({ kvUsed: 36_500, kvTotal: 131_072, slots: 0 });
        for (const key of ["input", "prefilled", "cached", "output"] as const) {
          expect(state.engine.task?.[key]).toBeUndefined();
        }
        expect(state.host.watts).not.toBe(first.watts);
        expect(state.host.wh).toBeCloseTo((first.watts! + state.host.watts!) / 2 * 8 / 3600, 12);
        for (const key of ["coreMHz", "fan", "cpuWatts", "swapGiB", "mtp"] as const) {
          const values = points.filter(point => point[key] !== undefined).map(point => point[key]);
          expect(new Set(values).size).toBeGreaterThan(3);
        }
      } finally { stop(); }
    } finally { Date.now = now; }
  });
});
