import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { startMock } from "../src/collectors/mock";
import { createPowerController, DEFAULT_POWER_PRESETS } from "../src/power";
import { RequestStore } from "../src/store/db";
import { monitorEvents } from "../src/store/events";
import { dayLabel, localDay } from "../src/store/history";
import { TimeSeries } from "../src/store/timeseries";
import type { Snapshot } from "../src/types";
import { mountUI } from "../src/ui/app";

test("237×70 dashboard keeps real-time and historical windows independent and fits after SSH resize", async () => {
  const term = await createTestRenderer({ width: 237, height: 70, kittyKeyboard: true });
  const state: Snapshot = { started: Date.now() - 360_000, service: "", gpu: {}, host: {},
    engine: { online: false, cache: [] }, processes: [], logs: [] };
  const db = new RequestStore(":memory:", state.started), series = new TimeSeries();
  const mock = startMock(state, (point, busy) => {
    series.add(point);
    db.history.sample(point, busy);
  }, row => db.put(row), () => {});
  mock.stop();
  const power = createPowerController(DEFAULT_POWER_PRESETS, mock.power);
  monitorEvents(state).sample(power);
  const stop = await mountUI(term.renderer, { state, db, series, power, exportCsv: () => "" }, error => { throw error; });
  const frame = term.captureCharFrame;
  const key = async (k: string) => { term.mockInput.pressKey(k); await term.flush(); };
  try {
    await term.flush();
    const initial = frame();
    for (const label of ["▸[F1] Dashboard", "综合运行统计", "近7天", "忙碌率", "GPU 能耗", "VRAM / KV",
      "近24h 请求量", "近24h Token 用量", "近7天能耗", "最新 10 /", "最近事件", "模型  Qwen4-35B-A3B"]) {
      expect(initial).toContain(label);
    }
    expect(initial).not.toContain("PgUp/Dn");
    const rows = initial.split("\n").filter(row => row.includes("┐ ┌") && row.includes("近"));
    expect(rows.filter(row => row.match(/┌─/g)?.length === 4)).toHaveLength(3);
    const energy = () => frame().split("\n").find(row => row.includes("GPU + CPU"))?.split("│ │").at(-1);
    const energyBefore = energy();
    expect(energyBefore).toContain("kWh");
    await key("h");
    expect(frame()).toContain("【15s】");
    expect(energy()).toBe(energyBefore);
    await key("j");
    const id = db.list("all", undefined, 2)[1].id;
    db.put({ id: "newest", model: "m", status: "Done", ended: Date.now() });
    await key("l");
    term.mockInput.pressEnter();
    await term.flush();
    expect(frame()).toContain(id);
    term.mockInput.pressEscape();
    await key("F2");
    await key("j");
    expect(frame()).toContain(`历史趋势  ${dayLabel(localDay(Date.now(), -1))}`);
    expect(frame()).toContain("每日统计");
    await key("F1");
    for (const [width, height] of [[80, 24], [120, 40], [237, 70]]) {
      term.resize(width, height);
      await term.flush();
      const lines = frame().trimEnd().split("\n");
      expect(lines).toHaveLength(height);
      expect(lines.at(-2)).toMatch(/^└/);
      expect(frame()).toContain("综合运行统计");
      expect(frame()).toContain("最近请求");
      const recent = lines.findIndex(line => line.includes("最近请求"));
      expect(lines[recent - 2]).toMatch(/^└.*┘$/);
    }
  } finally { await stop(); db.close(); }
});
