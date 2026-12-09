import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { RequestStore } from "../src/store/db";
import { TimeSeries } from "../src/store/timeseries";
import type { RequestDetail, Snapshot } from "../src/types";
import { mountUI } from "../src/ui/app";

function state(detail?: (id: string) => RequestDetail | undefined): Snapshot {
  return { started: Date.now(), service: "模拟", gpu: {}, host: {},
    engine: { online: false, cache: [] }, processes: [], logs: [], requestDetail: detail };
}

for (const [width, height] of [[175, 55], [120, 40]] as const) {
  test(`request modal at ${width}×${height}: grouped tokens, stage times, counts and checkpoints`, async () => {
    const term = await createTestRenderer({ width, height, kittyKeyboard: true });
    const stateValue = state(id => id === "sim:1"
      ? { accepted: 540, generated: 600, checkpoints: 3, checkpointMiB: 812 }
      : undefined);
    const db = new RequestStore(":memory:", 0);
    const ended = new Date(2026, 11, 9, 22, 20, 30).getTime();
    db.put({ id: "sim:1", model: "Qwen4-35B-A3B", ended, status: "Done",
      input: 6200, cached: 2500, output: 560, prefill: 1720, decode: 75,
      prefillMs: 2150, decodeMs: 7467, mtp: 0.9, http: 200,
      path: "/v1/chat/completions", engineId: "strata:1" });
    const stop = await mountUI(term.renderer, { state: stateValue, db, series: new TimeSeries(), exportCsv: () => "" },
      error => { throw error; });
    try {
      await term.flush();
      term.mockInput.pressEnter();
      await term.flush();
      const frame = term.captureCharFrame();
      expect(frame).toContain("请求详情");
      expect(frame).toContain("2026-12-09 22:20:30");
      for (const label of ["Token 明细", "输入", "缓存命中", "输出", "耗时与速度", "Prefill", "Decode"])
        expect(frame).toContain(label);
      expect(frame).toContain("accepted 540 / generated 600");
      expect(frame).toContain("Checkpoints 3 个 · 812 MiB");
      // Measured stage times must not carry the estimate marker.
      expect(frame).not.toContain("≈");
    } finally { await stop(); db.close(); }
  });
}

test("request modal leaves missing counts unknown and marks estimated stage time", async () => {
  const term = await createTestRenderer({ width: 120, height: 40, kittyKeyboard: true });
  const db = new RequestStore(":memory:", 0);
  db.put({ id: "real:1", model: "真实模型", ended: Date.now(), status: "Done",
    input: 1000, cached: 200, output: 400, prefill: 1700, decode: 70, mtp: 0.8, http: 200 });
  const stop = await mountUI(term.renderer, { state: state(), db, series: new TimeSeries(), exportCsv: () => "" },
    error => { throw error; });
  try {
    await term.flush();
    term.mockInput.pressEnter();
    await term.flush();
    const frame = term.captureCharFrame();
    expect(frame).toContain("accepted — / generated —");
    expect(frame).toContain("Checkpoints —");
    // stageTime estimates from tokens/throughput, so the time is marked ≈.
    expect(frame).toContain("≈");
    // Counts must never be reconstructed from the MTP fraction.
    expect(frame).not.toContain("accepted 320");
  } finally { await stop(); db.close(); }
});
