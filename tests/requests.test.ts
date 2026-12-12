import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { RequestStore } from "../src/store/db";
import { TimeSeries } from "../src/store/timeseries";
import type { Snapshot } from "../src/types";
import { mountUI } from "../src/ui/app";

const MODELS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"];

function seed(db: RequestStore, rows: number, modelCount = 8) {
  for (let i = 0; i < rows; i++) {
    db.put({
      id: `r${i}`,
      model: MODELS[i % modelCount]!,
      ended: 1000 + i * 10,
      status: i % 5 === 3 ? "Error" : i % 5 === 4 ? "Stopped" : "Done",
      input: 100 + i,
      cached: 40,
      output: 20 + i,
      prefill: 1000,
      decode: 100,
      prefillMs: 500 + i * 10,
      decodeMs: 200,
      mtp: 0.5,
      durationMs: 700,
      http: 200,
    });
  }
}

async function setup(width: number, height: number, rows: number, modelCount = 8) {
  const term = await createTestRenderer({ width, height, kittyKeyboard: true });
  const db = new RequestStore(":memory:", 0);
  seed(db, rows, modelCount);
  const state: Snapshot = {
    started: Date.now(), service: "", gpu: {}, host: {},
    engine: { online: false, cache: [] }, processes: [], logs: [],
  };
  const stop = await mountUI(
    term.renderer,
    { state, db, series: new TimeSeries(), exportCsv: () => "" },
    (error) => { throw error; },
  );
  await term.flush();
  term.mockInput.pressKey("F3");
  await term.flush();
  return { term, db, stop };
}

test("F3 shows the shared full-width request table and model statistics", async () => {
  const { term, db, stop } = await setup(175, 55, 8);
  try {
    const frame = term.captureCharFrame(), rows = frame.trimEnd().split("\n");

    // Wide terminals expand the outcome counts and keep every statistic column.
    for (const label of [
      "模型", "请求", "Done", "Err", "Stop", "Trunc", "缓存命中",
      "累计 In / Out", "Prefill P50/P95", "Decode 均/P50 (t/s)", "MTP",
    ]) expect(frame).toContain(label);
    expect(frame).toContain("alpha");
    // Prefill wall times are two-decimal seconds on both P50 and P95.
    expect(frame).toMatch(/\d+\.\d\ds \/ \d+\.\d\ds/);

    // The request table shares the overview column header.
    const header = rows.findIndex((row) => row.includes("输入 (缓存%)"));
    expect(header).toBeGreaterThan(0);
    expect(rows[header]).toMatch(/时间.+状态.+模型.+输入.+输出.+Prefill.+Decode.+MTP.+总耗时/);

    // The selected row is highlighted across the panel, exactly like the home tab.
    expect(rows[header + 1]).toContain("▸");
    const selected = term.captureSpans().lines[header + 1]!.spans.find((span) => span.text.includes("▸"));
    expect(selected?.width).toBe(175 - 4);

    // Filled rows carry a clock; the remaining rows are blank, never "—".
    const dataRows = rows.slice(header + 1, header + 31);
    expect(dataRows.find(row => row.includes("Error"))).toMatch(/— \/ —\s+— \/ —/);
    expect(dataRows.filter((row) => /\d\d:\d\d:\d\d/.test(row))).toHaveLength(8);
    for (const row of dataRows.slice(8)) {
      expect(row).not.toContain("—");
      expect(row).not.toContain("▸");
      expect(row).not.toMatch(/\d\d:\d\d:\d\d/);
    }

    // With a taller (8-line) card the request list still ends on its bottom
    // border right above the footer; no rows may spill past it.
    const aboveFooter = rows[rows.length - 2]!;
    expect(aboveFooter.startsWith("└")).toBe(true);
    expect(aboveFooter.trimEnd().endsWith("┘")).toBe(true);
  } finally { await stop(); db.close(); }
});

test("F3 keeps every statistic at 120 columns by merging the outcome counts", async () => {
  const { term, db, stop } = await setup(120, 40, 20);
  try {
    const frame = term.captureCharFrame();
    // Outcome counts collapse into one concise column to make room.
    expect(frame).toContain("D/E/S/T");
    for (const label of [
      "模型", "请求", "缓存命中", "累计 In / Out",
      "Prefill P50/P95", "Decode 均/P50 (t/s)", "MTP",
    ]) expect(frame).toContain(label);
    // Every Prefill value keeps its seconds unit.
    expect(frame).toMatch(/\d+\.\d\ds \/ \d+\.\d\ds/);
  } finally { await stop(); db.close(); }
});

test("F3 sizes the model card to the model count", async () => {
  const { term, db, stop } = await setup(120, 40, 7, 2);
  try {
    const rows = term.captureCharFrame().trimEnd().split("\n");
    const top = rows.findIndex((row) => row.includes("模型统计"));
    const bottom = rows.findIndex((row, i) => i > top && row.startsWith("└"));
    expect(top).toBeGreaterThan(0);
    expect(bottom).toBeGreaterThan(top);
    // Two models: header + two rows plus borders, floored to six lines.
    expect(bottom - top + 1).toBe(6);
    // The request table still renders below the shorter card and ends on its
    // bottom border right above the footer.
    expect(rows.some((row) => row.includes("输入 (缓存%)"))).toBe(true);
    const aboveFooter = rows[rows.length - 2]!;
    expect(aboveFooter.startsWith("└")).toBe(true);
    expect(aboveFooter.trimEnd().endsWith("┘")).toBe(true);
  } finally { await stop(); db.close(); }
});

test("F3 drops detail columns on a narrow terminal and paginates", async () => {
  const { term, db, stop } = await setup(90, 30, 20);
  try {
    let frame = term.captureCharFrame(), rows = frame.trimEnd().split("\n");

    // Narrow screens keep model/count/outcome/cache stats, dropping detail pairs.
    expect(frame).toContain("D/E/S/T");
    expect(frame).toContain("缓存命中");
    expect(frame).toContain("MTP");
    expect(frame).not.toContain("累计 In / Out");
    expect(frame).not.toContain("Prefill P50/P95");
    expect(frame).not.toContain("Decode 均/P50");

    // The shared request table also drops slow columns but keeps essentials.
    const header = rows.findIndex((row) => row.includes("输入 (缓存%)"));
    expect(header).toBeGreaterThan(0);
    expect(rows[header]).toContain("总耗时");
    expect(rows[header]).not.toContain("Prefill");
    expect(rows[header]).not.toContain("Decode");

    expect(frame).toContain("选中 1 / 20");
    const bottom = rows.findIndex((row, index) => index > header && row.startsWith("└"));
    const pageSize = bottom - header - 1;
    expect(pageSize).toBeGreaterThan(0);
    expect(pageSize).toBeLessThan(20);
    const secondRow = rows[header + 2];
    // Moving past the first page scrolls the window and keeps the selection visible.
    for (let i = 0; i < pageSize; i++) term.mockInput.pressArrow("down");
    await term.flush();
    frame = term.captureCharFrame();
    rows = frame.trimEnd().split("\n");
    expect(frame).toContain(`选中 ${pageSize + 1} / 20`);
    expect(rows[header + 1]).toBe(secondRow);
    expect(rows[bottom - 1]).toContain("▸");
    term.mockInput.pressEnter();
    await term.flush();
    const selected = db.list("session", undefined, 1, pageSize)[0]!;
    expect(term.captureCharFrame()).toMatch(new RegExp(`请求 ID\\s+${selected.id}\\s+│`));
    term.mockInput.pressEscape();

    // The model filter cycles through the models seen in the period.
    term.mockInput.pressKey("m");
    await term.flush();
    frame = term.captureCharFrame();
    expect(frame).toContain("模型: alpha");
    expect(frame).toContain("选中 1 / 3");
  } finally { await stop(); db.close(); }
});

test("browsing a paginated result keeps the selected request when a new one completes", async () => {
  const { term, db, stop } = await setup(120, 32, 45);
  try {
    term.mockInput.pressKey("\x1b[6~");
    await term.flush();
    const selection = () => term.captureCharFrame().split("\n").find(line => line.includes("│ ▸"));
    const selected = selection();
    expect(selected).toBeDefined();
    db.put({ id: "incoming", model: "new", status: "Done", ended: Date.now() });
    term.mockInput.pressKey("x");
    await term.flush();
    expect(selection()).toBe(selected);
  } finally { await stop(); db.close(); }
});

test("F3 h/l match the arrows, wrapping periods and resetting the model and selection", async () => {
  const { term, db, stop } = await setup(80, 24, 20);
  try {
    const state = () => term.captureCharFrame().split("\n")
      .filter(line => line.includes("模型:") || line.includes("选中")).map(line => line.trim());
    const footer = term.captureCharFrame().trimEnd().split("\n").at(-1)!;
    expect(footer).toContain("h/l 时段 j/k 选择");
    expect(footer).toContain("Enter 详情");
    const fromFilteredSession = async (key: "left" | "right" | "h" | "l") => {
      term.mockInput.pressKey("F3");
      term.mockInput.pressKey("m");
      term.mockInput.pressKey("j");
      await term.flush();
      const [period, selection] = state();
      expect(period).toBe("【本次】  今日  7天  全部    模型: alpha");
      expect(selection).toContain("选中 2 / 3");
      if (key === "left" || key === "right") term.mockInput.pressArrow(key);
      else term.mockInput.pressKey(key);
      await term.flush();
      const result = state();
      if (key === "left" || key === "h") term.mockInput.pressKey("r");
      else term.mockInput.pressArrow("left");
      await term.flush();
      return result;
    };
    const all = await fromFilteredSession("h");
    expect(all[0]).toBe("本次  今日  7天  【全部】    模型: 全部");
    expect(all[1]).toContain("选中 1 / 20");
    expect(await fromFilteredSession("left")).toEqual(all);

    const today = await fromFilteredSession("l");
    expect(today[0]).toBe("本次  【今日】  7天  全部    模型: 全部");
    expect(today[1]).toContain("选中 0 / 0");
    expect(await fromFilteredSession("right")).toEqual(today);
  } finally { await stop(); db.close(); }
});

test("short request history replaces empty headers with guidance and keeps the first result selectable", async () => {
  const { term, db, stop } = await setup(44, 13, 0);
  try {
    const frame = term.captureCharFrame;
    expect(frame()).toContain("此时段暂无请求 · 按 h/l 切换时段");
    expect(frame()).not.toMatch(/时间\s+状态/);
    seed(db, 1);
    term.mockInput.pressKey("F3");
    await term.flush();
    expect(frame()).toMatch(/▸ .*Done\s+alpha/);
    term.mockInput.pressEnter();
    await term.flush();
    expect(frame()).toContain("请求详情");
  } finally { await stop(); db.close(); }
});
