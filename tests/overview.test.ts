import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { parseColor } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { startMock } from "../src/collectors/mock";
import { RequestStore } from "../src/store/db";
import { TimeSeries } from "../src/store/timeseries";
import type { Snapshot } from "../src/types";
import { mountUI } from "../src/ui/app";
import { BrailleChart, type ChartMarker } from "../src/ui/components/braille-chart";
import { palette } from "../src/ui/theme";

afterEach(() => setSystemTime());

const plotTitles = [
  ["Decode 速度", "MTP 接受率", "GPU 核心 / 带宽", "近24h 请求量"],
  ["GPU 核心频率", "GPU 功耗", "GPU 温度 / 风扇", "近24h Token 用量"],
  ["CPU 利用率 / 功耗", "RAM / Swap", "VRAM / KV", "近7天能耗"],
];
const cells = (line: string) => line.split("│ │");
const rightEdge = (cell: string) => Bun.stringWidth(cell.trimEnd());
const meterTrack = /[█▏▎▍▌▋▊▉┄]+/;

async function open(width: number, height: number, mock = true) {
  const term = await createTestRenderer({ width, height, kittyKeyboard: true });
  const state: Snapshot = { started: Date.now() - 360_000, service: "", gpu: {}, host: {},
    engine: { online: false, cache: [] }, processes: [], logs: [] };
  const db = new RequestStore(":memory:", state.started), series = new TimeSeries();
  if (mock) startMock(state, p => series.add(p), r => db.put(r), () => {}).stop();
  state.host.wh = 0.19;
  state.gpu.wh = 1.23;
  const stop = await mountUI(term.renderer, { state, db, series, exportCsv: () => "" }, error => { throw error; });
  await term.flush();
  return { state, db, term, rows: () => term.captureCharFrame().trimEnd().split("\n"),
    async close() { await stop(); db.close(); } };
}

for (const [width, height, capacity] of [[175, 55, 5], [190, 66, 7], [120, 40, 5], [80, 24, 3], [74, 28, 3]]) {
  test(`${width}×${height}: requests fill the panel and selection is limited to its ${capacity} rows`, async () => {
    const { term, db, rows, close } = await open(width, height);
    try {
      const lines = rows(), recent = lines.findIndex(row => row.includes("最近请求"));
      const first = recent + 3, last = first + capacity - 1;
      expect(lines).toHaveLength(height);
      expect(lines[recent + 1]).toContain(`最新 ${capacity} / 共 ${db.list("all").length} 条`);
      expect(lines[recent + 2]).toMatch(/时间.+状态.+模型.+输入 \(缓存%\).+输出.+总耗时/);
      expect(lines.slice(first, last + 1).every(row => /\d\d:\d\d:\d\d/.test(row))).toBe(true);
      expect(lines[last + 1]).toMatch(/^└/);
      expect(last + 1).toBe(height - 2);
      expect(lines[first]).toContain("▸");
      expect(Bun.stringWidth(lines[last]!)).toBe(width);
      const selected = term.captureSpans().lines[first]!.spans.find(span => span.text.includes("▸"));
      const tableWidth = Bun.stringWidth(lines[recent]!.match(/^┌[^┐]*┐/)![0]);
      expect(selected?.width).toBe(tableWidth - 4);

      term.mockInput.pressArrow("up");
      await term.flush();
      expect(rows()[first]).toContain("▸");
      for (let i = 0; i < capacity + 1; i++) term.mockInput.pressArrow("down");
      await term.flush();
      expect(rows()[last]).toContain("▸");
      term.mockInput.pressArrow("up");
      await term.flush();
      expect(rows()[last - 1]).toContain("▸");
      term.mockInput.pressArrow("down");
      term.mockInput.pressEnter();
      await term.flush();
      expect(term.captureCharFrame()).toContain(db.list("all", undefined, capacity)[capacity - 1]!.id);

      if (width === 190) {
        term.mockInput.pressEscape();
        term.resize(120, 40);
        await term.flush();
        const resized = rows(), recent = resized.findIndex(row => row.includes("最近请求"));
        expect(resized[recent + 1]).toContain(`最新 5 / 共 ${db.list("all").length} 条`);
        expect(resized[recent + 7]).toContain("▸");
        term.mockInput.pressEnter();
        await term.flush();
        expect(term.captureCharFrame()).toContain(db.list("all", undefined, 5)[4]!.id);
      }
    } finally { await close(); }
  });
}

for (const [width, height, columnWidths] of [
  [175, 55, [74, 54, 45]], [120, 50, [51, 37, 30]], [115, 55, [49, 35, 29]],
] as const) {
  test(`${width}×${height}: status columns keep their order and widths, and IDLE keeps resident KV visible`, async () => {
    const { state, term, rows, close } = await open(width, height);
    try {
      const lines = rows(), top = lines.findIndex(row => row.startsWith("┌─ 推理实时引擎"));
      const cards = lines.slice(top, top + 17);
      expect(cards[0]).toMatch(/^┌─ 推理实时引擎.+┐ ┌─ GPU 状态.+┐ ┌─ 主机与服务.+┐$/);
      const headers = Array.from(cards[0]!.matchAll(/┌[^┐]*┐/g), ([header]) => Bun.stringWidth(header));
      expect(headers).toEqual([...columnWidths]);
      expect(cards[11]).toMatch(/^┌─ 本次会话统计.+┐ │/);
      expect(cells(cards[12]!)[0]).toMatch(/^│ 请求 \d+ {2}Done \d+ {2}Err \d+ {2}Stop \d+ {2}Trunc \d+ {2,}$/);
      expect(cards[16]!.split("┘ └")).toHaveLength(3);
      expect(cards.every(row => Bun.stringWidth(row) === width)).toBe(true);
      expect(cards.join("\n")).not.toMatch(/…|\[object Object\]/);
      expect(cards.join("\n")).not.toContain("运行模式");

      const gpu = cards.map(cells).map(row => row[1]!);
      const host = cards.map(cells).map(row => row[2] ?? "");
      expect(rightEdge(gpu[4]!)).toBe(rightEdge(gpu[5]!)); // VRAM bar and its remaining value
      const hostValueEnd = (line: string) => rightEdge(line.replace(/│$/, ""));
      expect(hostValueEnd(host[1]!)).toBe(hostValueEnd(host[4]!));
      expect(host[4]).toMatch(/CPU 能耗 +0\.19 Wh │$/);
      expect(host[5]).toMatch(/合计能耗 +1\.42 Wh │$/);
      expect(host[14]).toContain("模拟数据源");
      expect(host[15]).toMatch(/未托管 · (本地)?模拟/);
      const engine = cards.slice(6, 9).map(row => cells(row)[0]!);
      const session = cards.slice(13, 16).map(row => cells(row)[0]!);
      const positions = [...engine, ...session].map(line => line.split(" │ ").map(rightEdge));
      expect(positions.every(([a, b]) => a === positions[0]![0] && b === positions[0]![1])).toBe(true);
      expect(engine.join("\n")).toMatch(/Prefill.+│ 槽位[\s\S]+Decode.+│ 排队[\s\S]+MTP.+│ 上下文/);
      expect(session[0]).toMatch(/缓存命中.+│ MTP 均值/);
      expect(session[1]).toMatch(/P50\/95 +\d+\.\d{2}\/\d+\.\d{2}s │ .+ +\d+\.\d\/\d+\.\d t\/s/);
      expect(session[2]).toMatch(/累计 .+\d+\.\d+k\/\d+\.\d+k │ 运行.+6m · .+ t\/s/);
      const colored = term.captureSpans().lines;
      expect(colored[top + 5]!.spans.find(span => span.text.includes("显存剩余"))?.fg.equals(parseColor(palette.muted))).toBe(true);
      expect(colored[top + 4]!.spans.find(span => span.text.includes("0.19 Wh"))?.fg.equals(parseColor(palette.text))).toBe(true);
      expect(colored[top + 6]!.spans.some(span => span.text.trim() === "│" && span.fg.equals(parseColor(palette.rule)))).toBe(true);

      state.engine.phase = "Idle";
      state.host.wh = undefined;
      term.mockInput.pressArrow("right");
      await term.flush();
      const idle = rows(), idleSpans = term.captureSpans().lines;
      expect(idle[top + 1]).toContain("IDLE");
      expect(idle[top + 5]).toMatch(/合计能耗 +— │$/);
      for (let i = top + 2; i <= top + 4; i++) {
        const active = cells(lines[i]!)[0]!.match(meterTrack)![0];
        const inactive = cells(idle[i]!)[0]!;
        expect(inactive).toMatch(/┄+\s+— \/ — tok\s*$/);
        expect(inactive).toContain("┄".repeat(active.length));
        expect(idleSpans[i]!.spans.find(span => span.text.includes("— / — tok"))?.fg.equals(parseColor(palette.muted))).toBe(true);
      }
      expect(cells(idle[top + 5]!)[0]).toMatch(/KV 驻留 [█▏▎▍▌▋▊▉][█▏▎▍▌▋▊▉┄]*\s+\d+ \/ 131072 tok\s*$/);
      state.engine.online = false;
      term.mockInput.pressArrow("left");
      await term.flush();
      expect(cells(rows()[top + 5]!)[0]).toMatch(/KV 驻留 ┄+\s+— \/ — tok\s*$/);
    } finally { await close(); }
  });
}

test("status meters show live readouts, ease fills in eighths, and release the frame timer", async () => {
  const now = new Date(2026, 0, 2, 13, 4, 56).getTime();
  setSystemTime(now);
  const { state, term, rows, close } = await open(175, 55, false);
  const charts = spyOn(BrailleChart.prototype, "update").mockImplementation(() => {});
  const startInterval = spyOn(globalThis, "setInterval");
  const stopInterval = spyOn(globalThis, "clearInterval");
  const render = spyOn(term.renderer, "requestRender");
  let closed = false;
  try {
    const top = rows().findIndex(row => row.startsWith("┌─ 推理实时引擎"));
    const line = (column: number, offset: number) => rows()[top + offset]!.split(/[│┐┘] │/)[column]!;
    const check = (column: number, offset: number, readout: string, ratio: number) => {
      const row = line(column, offset);
      const track = row?.match(meterTrack)?.[0];
      if (!track) throw new Error(`Missing meter at column ${column}, row ${offset}: ${row}`);
      expect(track).toMatch(/^█*[▏▎▍▌▋▊▉]?┄*$/);
      const steps = [...track].reduce((sum, cell) => sum + "┄▏▎▍▌▋▊▉█".indexOf(cell), 0);
      expect(steps).toBe(Math.round(Bun.stringWidth(track) * 8 * ratio));
      const content = row.replace(/│$/, "");
      expect(content.slice(content.indexOf(track) + track.length).trim()).toBe(readout);
      expect(rightEdge(content)).toBe([72, 51, 42][column]!);
      expect(Bun.stringWidth(rows()[top + offset]!)).toBe(175);
      return track;
    };
    const refresh = async () => {
      term.mockInput.pressArrow("right");
      await term.flush();
    };
    const animation = () => {
      const index = startInterval.mock.calls.findLastIndex(([, delay]) => delay === 1000 / 60);
      expect(index).toBeGreaterThanOrEqual(0);
      return { frame: startInterval.mock.calls[index]![0], timer: startInterval.mock.results[index]!.value };
    };
    const task: NonNullable<Snapshot["engine"]["task"]> = {
      prefilled: 50, input: 100, cached: 0, output: 0, outputLimit: 100, kvUsed: 0, kvTotal: 100,
    };
    state.engine = { online: true, phase: "DECODE", cache: [], task };
    Object.assign(state.gpu, { util: 0, bandwidth: 0, usedMiB: 0, totalMiB: 8192, temp: 0, watts: 0, limitW: 200 });
    Object.assign(state.host, { cpu: 0, availableMiB: 16384, totalMiB: 16384, swapUsedMiB: 0, swapTotalMiB: 8192 });
    await refresh();
    expect(startInterval.mock.calls.some(([, delay]) => delay === 1000 / 60)).toBe(false);
    check(0, 2, "50 / 100 tok", 0.5);

    Object.assign(task, { prefilled: 100, input: 400, cached: 100, output: 100, kvUsed: 100 });
    Object.assign(state.gpu, { util: 100, bandwidth: 100, usedMiB: 8192, temp: 95, watts: 200 });
    Object.assign(state.host, { cpu: 100, availableMiB: 0, swapUsedMiB: 8192 });
    await refresh();
    const { frame, timer } = animation();
    const meters = [
      [0, 3, "100 / 400 tok", 0.25],
      [0, 4, "100 / 100 tok", 1], [0, 5, "100 / 100 tok", 1],
      [1, 2, "100%", 1], [1, 3, "100%", 1], [1, 4, "8.0 / 8.0 GiB", 1],
      [1, 7, "95°C", 1], [1, 9, "200 / 200 W", 1],
      [2, 1, "100%", 1], [2, 8, "16.0 / 16.0 GiB", 1], [2, 11, "8.0 / 8.0 GiB", 1],
    ] as const;
    check(0, 2, "100 / 400 tok", 0.5);
    for (const [column, offset, readout] of meters) check(column, offset, readout, 0);
    for (const [elapsed, fill] of [
      [1, "▎"], [2, "▌"], [3, "▊"], [5, "█▏"], [6, "█▍"], [7, "█▋"], [8, "█▉"],
    ] as const) {
      setSystemTime(now + elapsed);
      frame();
      await term.flush();
      expect(line(1, 2).match(meterTrack)?.[0]).toBe(fill + "┄".repeat(24 - fill.length));
    }
    setSystemTime(now + 75);
    frame();
    await term.flush();
    check(1, 2, "100%", 0.578125);
    setSystemTime(now + 150);
    frame();
    await term.flush();
    check(0, 2, "100 / 400 tok", 0.5 + (0.25 - 0.5) * 0.875);
    for (const [column, offset, readout, ratio] of meters) check(column, offset, readout, 0.875 * ratio);
    expect(stopInterval).not.toHaveBeenCalledWith(timer);
    setSystemTime(now + 300);
    frame();
    expect(stopInterval).toHaveBeenCalledWith(timer);
    await term.flush();
    check(0, 2, "100 / 400 tok", 0.25);
    expect(check(1, 2, "100%", 1)).toBe("█".repeat(24));
    check(2, 1, "100%", 1);

    Object.assign(task, { prefilled: 0, kvUsed: 0 });
    await refresh();
    const reset = animation();
    expect(reset.timer).not.toBe(timer);
    state.engine.phase = "IDLE";
    Object.assign(task, { kvUsed: undefined, kvResident: 256 });
    await refresh();
    check(0, 2, "— / — tok", 0);
    expect(line(0, 5)).toContain("256 位置/层");
    expect(stopInterval).toHaveBeenCalledWith(reset.timer);
    state.engine.phase = "DECODE";
    Object.assign(task, { prefilled: 25, kvUsed: 25 });
    await refresh();
    check(0, 2, "25 / 400 tok", 0.0625);
    check(0, 5, "25 / 100 tok", 0.25);

    task.output = 0;
    await refresh();
    const rebuilt = animation();
    term.mockInput.pressKey("F3");
    await term.flush();
    expect(stopInterval).toHaveBeenCalledWith(rebuilt.timer);
    render.mockClear();
    rebuilt.frame();
    expect(render).not.toHaveBeenCalled();

    term.mockInput.pressKey("F1");
    await term.flush();
    task.output = 100;
    await refresh();
    const stopped = animation();
    expect(stopped.timer).not.toBe(rebuilt.timer);
    closed = true;
    await close();
    expect(stopInterval).toHaveBeenCalledWith(stopped.timer);
    render.mockClear();
    stopped.frame();
    expect(render).not.toHaveBeenCalled();
  } finally {
    charts.mockRestore();
    render.mockRestore();
    startInterval.mockRestore();
    stopInterval.mockRestore();
    if (!closed) await close();
  }
});

test("GPU throttle status colors actual limits and board limits separately", async () => {
  const { state, term, rows, close } = await open(175, 55);
  try {
    const row = rows().findIndex(line => line.includes("限频状态"));
    expect(row).toBeGreaterThanOrEqual(0);
    for (const [mask, readout, color] of [
      ["0x0000", "正常 (0x0000)", palette.text],
      ["0x0001", "空闲 (0x0001)", palette.text],
      ["0x0002", "应用时钟 (0x0002)", palette.text],
      ["0x0010", "同步加速 (0x0010)", palette.text],
      ["0x0100", "显示时钟 (0x0100)", palette.text],
      ["0x0400", "可靠性限制 (0x0400)", palette.text],
      ["0x0200", "板级限制 (0x0200)", palette.amber],
      ["0x0004", "功率墙 (0x0004)", palette.error],
      ["0x0604", "功率墙+板级限制+可靠性限制 (0x0604)", palette.error],
      ["0x0800", "未知标志 (0x0800)", palette.text],
      ["0x100000200", "板级限制+未知标志 (0x100000200)", palette.amber],
      ["0x0200oops", "未知标志 (0x0200oops)", palette.text],
    ] as const) {
      state.gpu.throttleMask = mask;
      term.mockInput.pressArrow("right");
      await term.flush();
      const value = term.captureSpans().lines[row]!.spans.find(span => span.text.includes(readout));
      expect(value?.fg.equals(parseColor(color))).toBe(true);
    }
  } finally { await close(); }
});

test("narrow status cards stack inference, session, GPU and host in order", async () => {
  const width = 74;
  const { rows, close } = await open(width, 80);
  try {
    const lines = rows(), top = lines.findIndex(row => row.startsWith("┌─ 推理实时引擎"));
    expect(top).toBeGreaterThanOrEqual(0);
    for (const [offset, title, height] of [
      [0, "推理实时引擎", 10], [11, "本次会话统计", 6], [18, "GPU 状态", 17], [36, "主机与服务", 17],
    ] as const) {
      const card = lines.slice(top + offset, top + offset + height);
      expect(card[0]?.startsWith(`┌─ ${title} `)).toBe(true);
      expect(card[height - 1]).toMatch(/^└─+┘$/);
      expect(card.every(row => Bun.stringWidth(row) === width)).toBe(true);
      expect(card.join("\n")).not.toContain("…");
    }
  } finally { await close(); }
});

test("session counters narrow their gaps before abbreviating labels", async () => {
  const { db, term, rows, close } = await open(115, 55);
  try {
    const stats = db.sessionStats();
    db.sessionStats = () => stats;
    const summary = () => {
      const lines = rows(), start = lines.findIndex(line => line.includes("本次会话统计"));
      return cells(lines[start + 1]!)[0]!.slice(1).trim();
    };
    Object.assign(stats, { count: 15_000, done: 11_000, error: 2_000, stopped: 2, trunc: 0 });
    term.mockInput.pressArrow("right");
    await term.flush();
    expect(summary()).toBe("请求 15.0k Done 11.0k Err 2.0k Stop 2 Trunc 0");

    Object.assign(stats, { count: 50_000, done: 20_000, error: 10_000, stopped: 10_000, trunc: 10_000 });
    term.mockInput.pressArrow("right");
    await term.flush();
    expect(summary()).toBe("请求 50.0k D 20.0k E 10.0k S 10.0k T 10.0k");
  } finally { await close(); }
});

for (const width of [175, 115]) {
  test(`the engine badge fits the full Strata phase at ${width} columns`, async () => {
    const { state, term, rows, close } = await open(width, 55);
    try {
      state.engine.model = "qwen4-35b-a3b";
      for (const [phase, color] of [["reading the prompt", palette.amber], ["answering", palette.cyan]]) {
        state.engine.phase = phase;
        term.mockInput.pressArrow("right");
        await term.flush();
        const frame = rows();
        const row = frame.findIndex(line => line.includes("推理实时引擎")) + 1;
        expect(Bun.stringWidth(frame[row]!)).toBe(width);
        expect(cells(frame[row]!)[0]).toContain(phase.toUpperCase());
        const badge = term.captureSpans().lines[row]!.spans.find(span => span.text.includes(phase.toUpperCase()));
        expect(badge?.bg.equals(parseColor(color))).toBe(true);
      }
    } finally { await close(); }
  });
}

test("wide dashboard pairs each row of three 8-line live plots with a historical plot", async () => {
  const { rows, close } = await open(237, 70);
  try {
    const lines = rows(), start = lines.findIndex(line => line.startsWith("┌─ Decode 速度"));
    expect(cells(lines[start + 1]!)[0]).toContain("tok/s");
    const recent = lines.findIndex(line => line.includes("最近请求"));
    expect(recent - start - 1).toBe(24);
    for (const [index, titles] of plotTitles.entries()) {
      const row = start + index * 8, headers = lines[row]!.split("┐ ┌");
      expect(headers).toHaveLength(4);
      titles.forEach((title, i) => expect(headers[i]).toContain(title));
      expect(lines[row + 1]!.match(/●/g)).toHaveLength(3);
      for (let i = row + 2; i <= row + 6; i++) expect(lines[i]).not.toMatch(/[●○]/);
      expect(lines.slice(row + 2, row + 7).join("\n")).toMatch(/[\u2801-\u28ff]/);
      expect(lines[row + 7]!.split("┘ └")).toHaveLength(4);
    }
    expect(cells(lines[start + 2]!)[2]!.match(/100%/g)).toHaveLength(1);
    expect(cells(lines[start + 10]!)[2]).toMatch(/95.+100%/);
    expect(cells(lines[start + 18]!)[1]).toMatch(/62.+ 8\s*$/);
  } finally { await close(); }
});

for (const [width, height] of [[120, 40], [80, 24]]) {
  test(`${width}×${height}: all plots and detailed status cards scroll above the pinned requests`, async () => {
    const { term, rows, close } = await open(width, height);
    try {
      const initial = rows(), recent = initial.findIndex(line => line.includes("最近请求"));
      expect(initial.join("\n")).toContain("推理与硬件");
      expect(initial.join("\n")).toContain("综合运行统计");
      let seen = initial.join("\n"), pages = 0;
      while (!seen.includes("主机与服务") && pages < 10) {
        term.mockInput.pressKey("\x1b[6~");
        await term.flush();
        const moved = rows();
        expect(moved.slice(recent)).toEqual(initial.slice(recent));
        seen += "\n" + moved.slice(0, recent).join("\n");
        pages++;
      }
      for (const title of [...plotTitles.flat(), "推理实时引擎", "本次会话统计", "GPU 状态", "主机与服务"])
        expect(seen).toContain(title);
      for (let i = 0; i < pages; i++) term.mockInput.pressKey("\x1b[5~");
      await term.flush();
      expect(rows().join("\n")).toContain("推理与硬件");
    } finally { await close(); }
  });
}

test("all nine charts follow request selection and redraw markers as the window changes", async () => {
  const now = new Date(2026, 0, 2, 13, 4, 56, 789).getTime();
  setSystemTime(now);
  const { term, db, rows, close } = await open(175, 55, false);
  const updates = spyOn(BrailleChart.prototype, "update");
  try {
    const top = rows().findIndex(line => line.startsWith("┌─ Decode 速度")) + 2;
    const arrow = () => cells(rows()[top]!)[0]!;
    const step = async (key: "j" | "k" | "up" | "down" | "h" | "l", marker?: ChartMarker) => {
      updates.mockClear();
      if (key === "up" || key === "down") term.mockInput.pressArrow(key);
      else term.mockInput.pressKey(key);
      await term.flush();
      const charts = updates.mock.calls.slice(-9);
      expect(charts).toHaveLength(9);
      for (const [, , , , actual] of charts) expect(actual).toEqual(marker);
      return arrow();
    };
    const empty = await step("k");
    expect(empty).not.toMatch(/[\u2801-\u28ff]/);

    const recent = now - 4_000, unknown = now - 22_000, zero = now - 33_000;
    db.put({ id: "recent", model: "test", status: "Done", ended: recent, durationMs: 8_000 });
    db.put({ id: "unknown", model: "test", status: "Done", ended: unknown });
    db.put({ id: "zero", model: "test", status: "Done", ended: zero, durationMs: 0 });
    const first = { start: recent - 8_000, end: recent };
    const second = { start: unknown, end: unknown };
    const firstFrame = await step("k", first);
    expect(firstFrame).toMatch(/[\u2801-\u28ff]/);
    const secondFrame = await step("j", second);
    expect(secondFrame).toMatch(/[\u2801-\u28ff]/);
    expect(secondFrame).not.toBe(firstFrame);
    expect(await step("h", second)).toBe(empty);
    expect(await step("l", second)).toBe(secondFrame);
    expect(await step("down", { start: zero, end: zero })).not.toBe(secondFrame);
    expect(await step("up", second)).toBe(secondFrame);
    expect(await step("k", first)).toBe(firstFrame);
  } finally { updates.mockRestore(); await close(); }
});

test("the chart time bar highlights the window and follows h/l and the arrows immediately", async () => {
  const now = new Date(2026, 0, 2, 13, 4, 56, 789);
  setSystemTime(now);
  const { term, rows, close } = await open(175, 55);
  const updates = spyOn(BrailleChart.prototype, "update");
  const startInterval = spyOn(globalThis, "setInterval");
  const stopInterval = spyOn(globalThis, "clearInterval");
  try {
    const barIndex = rows().findIndex(line => line.startsWith("┌─ Decode 速度")) - 1;
    const bar = () => rows()[barIndex]!;
    const step = async (key: "left" | "right" | "h" | "l" | "r", duration: number) => {
      updates.mockClear();
      if (key === "left" || key === "right") term.mockInput.pressArrow(key);
      else term.mockInput.pressKey(key);
      await term.flush();
      const charts = updates.mock.calls.slice(-9);
      expect(charts).toHaveLength(9);
      for (const [, from, to] of charts) {
        expect([from, to]).toEqual([now.getTime() - duration, now.getTime()]);
      }
      return bar();
    };

    expect(bar()).toMatch(/^ 实时走势  15s 【1m】 5m 15m 1h 6h 24h\s+13:03:56 — 13:04:56 · 左旧右新\s+历史趋势\s*$/);
    const spans = term.captureSpans().lines[barIndex]!.spans;
    expect(spans.find(span => span.text.includes("【1m】"))?.fg.equals(parseColor(palette.amber))).toBe(true);
    expect(spans.find(span => span.text.includes("15s"))?.fg.equals(parseColor(palette.muted))).toBe(true);
    const shorter = await step("h", 15_000);
    expect(shorter).toMatch(/【15s】 1m.+13:04:41 — 13:04:56/);
    const initial = await step("l", 60_000);
    expect(initial).toMatch(/【1m】.+13:03:56 — 13:04:56/);
    expect(await step("left", 15_000)).toBe(shorter);
    expect(await step("right", 60_000)).toBe(initial);
    startInterval.mockClear();
    expect(await step("r", 300_000)).toMatch(/【5m】.+12:59:56 — 13:04:56/);
    const timers = startInterval.mock.results.map(result => result.value);
    expect(timers).toHaveLength(9);
    term.mockInput.pressKey("F3");
    await term.flush();
    for (const timer of timers) expect(stopInterval).toHaveBeenCalledWith(timer);
  } finally {
    updates.mockRestore();
    startInterval.mockRestore();
    stopInterval.mockRestore();
    await close();
  }
});

for (const width of [80, 56]) {
  test(`${width}×24: the chart time bar fits cross-midnight ranges and keeps recent requests in place`, async () => {
    setSystemTime(new Date(2026, 0, 1, 0, 0, 35));
    const { term, rows, close } = await open(width, 24);
    try {
      const recent = rows().findIndex(line => line.includes("最近请求"));
      const bottom = rows().slice(recent);
      const chartStart = () => rows().findIndex(line => line.startsWith("┌─ Decode 速度"));
      for (let i = 0; i < 5 && chartStart() < 1; i++) {
        term.mockInput.pressKey("\x1b[6~");
        await term.flush();
      }
      expect(chartStart()).toBeGreaterThan(0);
      const bar = () => rows()[chartStart() - 1]!;
      expect(bar().trimStart()).toMatch(width === 80 ? /^实时走势.+【1m】/ : /^近 1m\s/);
      expect(bar().trimEnd()).toEndWith("12-31 23:59 — 01-01 00:00");
      expect(Bun.stringWidth(bar().trimEnd())).toBe(width - 1);

      term.mockInput.pressKey("h");
      await term.flush();
      expect(bar().trimEnd()).toEndWith("00:00:20 — 00:00:35");
      term.mockInput.pressKey("h");
      await term.flush();
      expect(bar().trimStart()).toMatch(width === 80 ? /^实时走势.+【24h】/ : /^近 24h\s/);
      expect(bar().trimEnd()).toEndWith("12-31 00:00 — 01-01 00:00");
      expect(Bun.stringWidth(bar().trimEnd())).toBe(width - 1);
      expect(rows()[recent]).toBe(bottom[0]);
      expect(rows().slice(recent + 2)).toEqual(bottom.slice(2));
    } finally { await close(); }
  });
}
