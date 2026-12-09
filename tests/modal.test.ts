import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { RequestStore } from "../src/store/db";
import { TimeSeries } from "../src/store/timeseries";
import { mountUI } from "../src/ui/app";

test("request modal removes underlying CJK content, including after a resize", async () => {
  const term = await createTestRenderer({ width: 102, height: 36, kittyKeyboard: true });
  const db = new RequestStore(":memory:", 0);
  db.put({ id: "test", model: "本地模型", status: "Done", ended: 1000 });
  const stop = await mountUI(term.renderer, {
    db, series: new TimeSeries(), exportCsv() { throw new Error("unexpected export"); },
    state: { started: Date.now(), service: "监控", host: {}, gpu: { name: "影".repeat(20) },
      engine: { online: false, cache: [] }, processes: [], logs: [] },
  }, error => { throw error ?? new Error("unexpected exit"); });
  try {
    await term.flush();
    expect(term.captureCharFrame()).toContain("影");
    term.mockInput.pressEnter();
    await term.flush();
    for (const width of [102, 74]) {
      term.resize(width, 36);
      await term.flush();
      const frame = term.captureCharFrame();
      expect(frame).toContain("请求详情");
      expect(frame).toContain("本地模型");
      expect(frame).not.toContain("影");
      expect(frame).not.toContain("最近请求");
    }
    term.mockInput.pressEscape();
    await term.flush();
    expect(term.captureCharFrame()).toContain("影");
  } finally { await stop(); db.close(); }
});
