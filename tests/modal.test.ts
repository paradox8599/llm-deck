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

test("short request details wrap long fields, scroll by keyboard, and return to the selected row", async () => {
  const term = await createTestRenderer({ width: 44, height: 13, kittyKeyboard: true });
  const db = new RequestStore(":memory:", 0);
  db.put({ id: "older", model: "older-model", status: "Done", ended: 1000,
    path: `/v1/${"segment/".repeat(8)}path-tail` });
  db.put({ id: "newer", model: "newer-model", status: "Done", ended: 2000 });
  const stop = await mountUI(term.renderer, {
    db, series: new TimeSeries(), exportCsv: () => "",
    state: { started: Date.now(), service: "监控", host: {}, gpu: {},
      engine: { online: false, cache: [] }, processes: [], logs: [] },
  }, error => { throw error; });
  const frame = term.captureCharFrame;
  try {
    term.mockInput.pressArrow("down");
    term.mockInput.pressEnter();
    await term.flush();
    expect(frame()).toContain("older-model");
    expect(frame()).toContain("Esc  返回  j/k 滚动");
    expect(frame()).toContain("path-tail");
    expect(frame()).not.toContain("Checkpoints —");
    term.mockInput.pressKey("END");
    await term.flush();
    expect(frame()).toContain("Checkpoints —");
    term.resize(46, 13);
    await term.flush();
    expect(frame()).toContain("Checkpoints —");
    term.mockInput.pressKey("HOME");
    await term.flush();
    expect(frame()).toContain("older-model");
    term.mockInput.pressTab();
    term.mockInput.pressEscape();
    await term.flush();
    expect(frame()).toMatch(/▸ .*older-model/);
  } finally { await stop(); db.close(); }
});
