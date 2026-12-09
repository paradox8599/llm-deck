import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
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

async function open(width: number, height: number, state = snapshot()) {
  const term = await createTestRenderer({ width, height, kittyKeyboard: true });
  const db = new RequestStore(":memory:", state.started);
  const stop = await mountUI(term.renderer,
    { state, db, series: new TimeSeries(), exportCsv: () => "" }, (error) => { throw error; });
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
      for (const field of ["LLM DECK", "托管服务", "API ●", "▸[1]", "[2]", "[3]"])
        expect(bar).toContain(field);
      expect(bar).toMatch(/· \d\d:\d\d:\d\d/);
      expect(bar).toContain("Qwen4-35B-A3B");
      expect(bar).toContain("DECODE");
      expect(bar).toContain("52.3 tok/s");
      if (width >= 140) {
        expect(bar).toContain("状态大屏");
        expect(bar).toContain("请求与统计");
        expect(bar).toContain("缓存·进程·日志");
      } else {
        expect(bar).toContain("[1]状态");
        expect(bar).toContain("[2]请求");
        expect(bar).toContain("[3]缓存");
      }
      // The rate is flush right, so the first body row starts the next line.
      expect(bar.trimEnd()).toMatch(/tok\/s$|t\/s$/);
      expect(lines[1]).not.toContain("[2]");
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
      expect(nav).toContain("▸[1]");
      expect(nav).toContain("[2]");
      expect(nav).toContain("[3]");
      if (fullLabels) {
        expect(nav).toContain("状态大屏");
        expect(nav).toContain("缓存·进程·日志");
      } else {
        expect(nav).toContain("[1]状态");
        expect(nav).toContain("[2]请求");
        expect(nav).toContain("[3]缓存");
        expect(nav).not.toContain("状态大屏");
      }
      expect(body).not.toContain("[3]");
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
    for (const [tab, label, marker] of [["2", "本次", "▸[2]"], ["3", "缓存快照", "▸[3]"], ["1", "GPU 状态", "▸[1]"]] as const) {
      term.mockInput.pressKey(tab);
      await term.flush();
      const lines = rows();
      expect(lines).toHaveLength(30);
      expect(lines[0]).toContain(marker);
      expect(lines[0]).toContain("LLM DECK");
      expect(lines[0]).toContain("tok/s");
      expect(lines.slice(1).join("\n")).toContain(label);
      expect(lines[1]).not.toContain("[2]");
    }
  } finally { await stop(); db.close(); }
});

test("the header height resizes with the terminal and keeps the body sized", async () => {
  const { term, db, stop, rows } = await open(175, 30);
  try {
    const headerRows = () => {
      const lines = rows();
      return lines.findIndex((line, i) =>
        i > 0 && !line.includes("LLM DECK") && !(line.includes("[1]") && line.includes("[3]")));
    };
    expect(headerRows()).toBe(1);

    term.resize(114, 30);
    await term.flush();
    let lines = rows();
    expect(lines).toHaveLength(30);
    expect(lines[0]).toContain("LLM DECK");
    expect(lines[1]).toContain("状态大屏");
    expect(lines[2]).not.toContain("[2]");
    expect(headerRows()).toBe(2);

    term.resize(74, 24);
    await term.flush();
    lines = rows();
    expect(lines).toHaveLength(24);
    expect(lines[1]).toContain("[1]状态");
    expect(lines[1]).not.toContain("状态大屏");
    expect(headerRows()).toBe(2);

    term.resize(175, 24);
    await term.flush();
    lines = rows();
    expect(lines).toHaveLength(24);
    expect(lines[0]).toContain("状态大屏");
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
