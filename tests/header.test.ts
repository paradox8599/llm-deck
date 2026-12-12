import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { startMock } from "../src/collectors/mock";
import { createPowerController, DEFAULT_POWER_PRESETS, type PowerController } from "../src/power";
import { RequestStore } from "../src/store/db";
import { TimeSeries } from "../src/store/timeseries";
import type { Snapshot } from "../src/types";
import { mountUI } from "../src/ui/app";

const STARTED = Date.now() - 3_723_000;

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    started: STARTED, service: "", mode: "托管服务", gpu: {}, host: {},
    engine: { online: true, model: "Qwen4-35B-A3B", phase: "Decode", prefill: 812.4, decode: 52.3, cache: [] },
    processes: [], logs: [], ...overrides,
  };
}

async function open(width: number, height: number, state = snapshot(), power?: PowerController) {
  const term = await createTestRenderer({ width, height, kittyKeyboard: true });
  const db = new RequestStore(":memory:", state.started);
  const stop = await mountUI(term.renderer,
    { state, db, series: new TimeSeries(), power, exportCsv: () => "" }, (error) => { throw error; });
  await term.flush();
  const rows = () => term.captureCharFrame().trimEnd().split("\n");
  return { term, db, stop, rows };
}

for (const width of [175, 120, 115]) {
  test(`header at ${width} columns is one full-width row: identity, tabs, live engine`, async () => {
    const { term, db, stop, rows } = await open(width, 30);
    try {
      const lines = rows();
      expect(lines).toHaveLength(30);
      const bar = lines[0]!;
      expect(Bun.stringWidth(bar)).toBe(width);
      for (const field of ["LLM DECK", "API ●", "▸[F1]", "[F2]", "[F3]", "[F4]"])
        expect(bar).toContain(field);
      expect(bar).not.toContain("[F5]");
      if (width >= 120) expect(bar).toContain("托管服务");
      expect(bar).toMatch(/· \d\d:\d\d:\d\d/);
      expect(bar).toContain("Qwen4-35B-A3B");
      expect(bar).toContain("DECODE");
      expect(bar).toContain("52.3 tok/s");
      if (width >= 145) {
        expect(bar).toContain("[F1] Dashboard");
        expect(bar).toContain("[F2] 历史统计");
        expect(bar).toContain("[F3] 请求记录");
        expect(bar).toContain("[F4] 系统日志");
      } else {
        expect(bar).toContain("[F1]总览");
        expect(bar).toContain("[F2]历史");
        expect(bar).toContain("[F3]请求");
        expect(bar).toContain("[F4]系统");
      }
      // The rate is flush right, so the first body row starts the next line.
      expect(bar.trimEnd()).toMatch(/tok\/s$|t\/s$/);
      expect(lines[1]).not.toContain("[F2]");
    } finally { await stop(); db.close(); }
  });
}

for (const [width, fullLabels] of [[114, true], [74, false]] as const) {
  test(`header at ${width} columns wraps to two responsive rows`, async () => {
    const { term, db, stop, rows } = await open(width, 30);
    try {
      const lines = rows();
      expect(lines).toHaveLength(30);
      const [identity, nav, body] = lines;
      expect(Bun.stringWidth(identity!)).toBe(width);
      expect(Bun.stringWidth(nav!)).toBe(width);
      for (const field of ["LLM DECK", "托管服务", "API ●", "Qwen4-35B-A3B", "DECODE", "52.3 tok/s"])
        expect(identity).toContain(field);
      expect(identity).toMatch(/· \d\d:\d\d:\d\d/);
      expect(identity!.trimEnd()).toContain("tok/s");
      expect(nav).toContain("▸[F1]");
      expect(nav).toContain("[F2]");
      expect(nav).toContain("[F3]");
      if (fullLabels) {
        expect(nav).toContain("Dashboard");
        expect(nav).toContain("[F4] 系统日志");
      } else {
        expect(nav).toContain("[F1]总览");
        expect(nav).toContain("[F3]请求");
        expect(nav).toContain("[F4]系统");
        expect(nav).not.toContain("Dashboard");
      }
      expect(body).not.toContain("[F3]");
    } finally { await stop(); db.close(); }
  });
}

test("a long model is ellipsized without losing the phase or rate", async () => {
  const model = "Qwen4-35B-A3B-Instruct-2507-some-extraordinarily-long-suffix";
  for (const width of [120, 115, 74]) {
    const state = snapshot({ engine: { online: true, model, phase: "Decode", prefill: 812.4, decode: 52.3, cache: [] } });
    const { term, db, stop, rows } = await open(width, 30, state);
    try {
      const lines = rows();
      const bar = lines[0]!;
      expect(Bun.stringWidth(bar)).toBe(width);
      expect(bar).toContain("…");
      expect(bar).toContain("DEC");
      expect(bar).toMatch(/tok\/s|t\/s$/);
      expect(bar.trimEnd()).toMatch(/tok\/s$|t\/s$/);
      // The short identity block and the live rate never overlap.
      expect(bar.indexOf("API ●")).toBeLessThan(bar.indexOf("…"));
    } finally { await stop(); db.close(); }
  }
});

for (const width of [175, 115, 50]) {
  test(`prompt-reading phase and prefill rate fit the ${width}-column header`, async () => {
    const state = snapshot();
    state.engine.phase = "reading the prompt";
    const { db, stop, rows } = await open(width, 30, state);
    try {
      const bar = rows()[0]!;
      expect(Bun.stringWidth(bar)).toBe(width);
      if (width >= 115) expect(bar.trimEnd()).toMatch(/READING THE PROMPT +812\.4 tok\/s$/);
      else expect(bar.trimEnd()).toMatch(/812(?:\.4 tok| t)\/s$/);
    } finally { await stop(); db.close(); }
  });
}

test("the same header follows the active tab on every page", async () => {
  const { term, db, stop, rows } = await open(175, 30);
  try {
    for (const [tab, label, marker] of [["F2", "每日统计", "▸[F2]"], ["F3", "模型统计", "▸[F3]"],
      ["F4", "缓存快照", "▸[F4]"], ["F1", "综合运行统计", "▸[F1]"]] as const) {
      term.mockInput.pressKey(tab);
      await term.flush();
      const lines = rows();
      expect(lines).toHaveLength(30);
      expect(lines[0]).toContain(marker);
      expect(lines[0]).toContain("LLM DECK");
      expect(lines[0]).toContain("tok/s");
      expect(lines.slice(1).join("\n")).toContain(label);
      expect(lines[1]).not.toContain("[F2]");
    }
  } finally { await stop(); db.close(); }
});

test("the header height resizes with the terminal and keeps the body sized", async () => {
  const { term, db, stop, rows } = await open(175, 30);
  try {
    const headerRows = () => {
      const lines = rows();
      return lines.findIndex((line, i) =>
        i > 0 && !line.includes("LLM DECK") && !(line.includes("[F1]") && line.includes("[F3]")));
    };
    expect(headerRows()).toBe(1);

    term.resize(114, 30);
    await term.flush();
    let lines = rows();
    expect(lines).toHaveLength(30);
    expect(lines[0]).toContain("LLM DECK");
    expect(lines[1]).toContain("Dashboard");
    expect(lines[2]).not.toContain("[F2]");
    expect(headerRows()).toBe(2);

    term.resize(74, 24);
    await term.flush();
    lines = rows();
    expect(lines).toHaveLength(24);
    expect(lines[1]).toContain("[F1]总览");
    expect(lines[1]).not.toContain("Dashboard");
    expect(headerRows()).toBe(2);

    term.resize(175, 24);
    await term.flush();
    lines = rows();
    expect(lines).toHaveLength(24);
    expect(lines[0]).toContain("Dashboard");
    expect(headerRows()).toBe(1);
  } finally { await stop(); db.close(); }
});

test("service is the fallback when mode is absent, and an offline API still renders", async () => {
  const state = snapshot({
    mode: undefined, service: "监控",
    engine: { online: false, model: undefined, cache: [] },
  });
  const { term, db, stop, rows } = await open(120, 30, state);
  try {
    const bar = rows()[0]!;
    expect(bar).toContain("监控");
    expect(bar).toContain("API ○");
    expect(bar).toContain("无活跃模型");
    expect(bar).toMatch(/等待引擎/);
    expect(Bun.stringWidth(bar)).toBe(120);
  } finally { await stop(); db.close(); }
});

test("Tab and Shift+Tab navigate independently of numeric presets, including in mock mode", async () => {
  const state = snapshot();
  const mock = startMock(state, () => {}, () => {}, () => {});
  const power = createPowerController(DEFAULT_POWER_PRESETS, mock.power);
  const { term, db, stop, rows } = await open(95, 32, state, power);
  const key = async (key: string) => { term.mockInput.pressKey(key); await term.flush(); };
  try {
    expect(rows()[2]).toContain("档位 [1] 无限制");
    let watts = state.gpu.watts!, mhz = state.host.mhz!;
    for (const [index, cap, name] of [["2", 360, "均衡 360W/5.4G"],
      ["3", 250, "低能耗 250W/4.2G"], ["4", 180, "静音 180W/3.2G"]] as const) {
      await key(index);
      expect(rows()[1]).toContain("▸[F1]");
      expect(rows()[2]).toContain(`档位 [${index}] ${name}`);
      expect(state.gpu.limitW).toBe(cap);
      expect(state.gpu.watts!).toBeLessThan(watts);
      expect(state.gpu.watts!).toBeLessThanOrEqual(cap);
      expect(state.host.mhz!).toBeLessThan(mhz);
      watts = state.gpu.watts!; mhz = state.host.mhz!;
    }
    await key("\x1b[Z"); // Shift+Tab in terminals without the Kitty keyboard protocol.
    expect(rows()[1]).toContain("▸[F4]");
    await key("\t");
    expect(rows()[1]).toContain("▸[F1]");
    await key("\t");
    expect(rows()[1]).toContain("▸[F2]");
    term.mockInput.pressKey("\t", { shift: true });
    await term.flush();
    expect(rows()[1]).toContain("▸[F1]");
    await key("F2");
    await key("1");
    expect(rows()[1]).toContain("▸[F2]");
    expect(rows()[2]).toContain("档位 [1] 无限制");
    expect(state.gpu.limitW).toBe(450);
    expect(state.gpu.watts!).toBeGreaterThan(watts);
    expect(state.host.mhz!).toBeGreaterThan(mhz);
  } finally { await stop(); mock.stop(); db.close(); }
});

test("power feedback delays and holds the pending label before showing a partial failure", async () => {
  const command = Promise.withResolvers<void>();
  const power = createPowerController(DEFAULT_POWER_PRESETS, {
    async gpu(_, __, changed) { await command.promise; changed(); },
    cpu() { throw new Error("sudo -n 授权失败"); },
  });
  const { term, db, stop, rows } = await open(120, 32, snapshot(), power);
  try {
    term.mockInput.pressKey("2");
    await term.flush();
    expect(rows()[1]).toContain("档位 [1] 无限制");
    term.mockInput.pressKey("\t");
    await term.flush();
    expect(rows()[0]).toContain("▸[F2]");
    await Bun.sleep(325);
    await term.flush();
    expect(rows()[1]).toContain("切换中 · 档位 [2] 均衡");
    command.resolve();
    await term.flush();
    expect(rows()[1]).toContain("切换中 · 档位 [2] 均衡");
    await Bun.sleep(425);
    await term.flush();
    expect(rows()[1]).toContain("部分生效 · [2] CPU: sudo -n 授权失败");
    expect(rows()[1]).toContain("按 2 重试");
  } finally { command.resolve(); await stop(); db.close(); }
});
