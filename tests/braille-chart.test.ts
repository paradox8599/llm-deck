import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { parseColor } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { BrailleChart, scaleFor } from "../src/ui/components/braille-chart";
import { palette } from "../src/ui/theme";
import type { Point } from "../src/types";

const BRAILLE = /[\u2801-\u28ff]/;
const now = 10_000_000;

function brailleCells(line: string) {
  return [...line].flatMap((char, column) =>
    BRAILLE.test(char) ? [[column, char.charCodeAt(0) - 0x2800]] : []);
}

function sample(): Point[] {
  const points: Point[] = [];
  for (let i = 0; i <= 40; i++) {
    points.push({
      at: now - 40_000 + i * 1_000,
      gpu: 20 + i * 1.5,
      bandwidth: 6 - i * 0.1,
    });
  }
  return points;
}

describe("scaleFor", () => {
  test("pins percent axes to 0-100 regardless of the observed band", () => {
    const scale = scaleFor([{ at: 0, gpu: 20 }, { at: 1, gpu: 80 }], "gpu");
    expect(scale).toMatchObject({ lo: 0, hi: 100, peak: 80, count: 2 });
    // A sample above the nominal maximum is still drawn against a 0-100 axis.
    expect(scaleFor([{ at: 0, gpu: 120 }], "gpu")).toMatchObject({ lo: 0, hi: 100 });
  });

  test("pins temperature to 20-95 C and still reports peaks outside the axis", () => {
    expect(scaleFor([{ at: 0, temp: 40 }, { at: 1, temp: 80 }], "temp"))
      .toMatchObject({ lo: 20, hi: 95 });
    expect(scaleFor([{ at: 0, temp: 10 }, { at: 1, temp: 98 }], "temp"))
      .toMatchObject({ lo: 20, hi: 95, peak: 98 });
  });

  test("starts capacity metrics at zero and ends at the device limit", () => {
    expect(scaleFor([{ at: 0, watts: 120 }, { at: 1, watts: 300 }], "watts", 450))
      .toMatchObject({ lo: 0, hi: 450 });
    expect(scaleFor([{ at: 0, vramGiB: 8 }], "vramGiB", 24))
      .toMatchObject({ lo: 0, hi: 24 });
    expect(scaleFor([{ at: 0, ramGiB: 13.2 }], "ramGiB", 64))
      .toMatchObject({ lo: 0, hi: 64 });
    expect(scaleFor([{ at: 0, swapGiB: 0.5 }], "swapGiB", 8))
      .toMatchObject({ lo: 0, hi: 8 });
    // Lowering the preset must not flatten the previous load against the top edge.
    expect(scaleFor([{ at: 0, watts: 396 }, { at: 1, watts: 125 }], "watts", 180))
      .toMatchObject({ lo: 0, hi: 400, peak: 396, current: 125 });
  });

  test("uses a rounded ceiling above the peak when no capacity is known", () => {
    const ram = scaleFor([{ at: 0, ramGiB: 13.2 }], "ramGiB");
    expect(ram.lo).toBe(0);
    expect(ram.hi).toBeGreaterThanOrEqual(13.2);
    const watts = scaleFor([{ at: 0, watts: 320 }], "watts");
    expect(watts.lo).toBe(0);
    expect(watts.hi).toBeGreaterThanOrEqual(320);
  });

  test("runs decode from zero to the rounded-up peak", () => {
    expect(scaleFor([{ at: 0, decode: 12.1 }, { at: 1, decode: 37.2 }], "decode"))
      .toMatchObject({ lo: 0, hi: 38 });
  });

  test("rounds the core clock ceiling up in 500 MHz steps with a 500 MHz minimum", () => {
    for (const [coreMHz, hi] of [[0, 500], [210, 500], [500, 500], [501, 1000], [2754, 3000]]) {
      expect(scaleFor([{ at: 0, coreMHz }], "coreMHz")).toMatchObject({ lo: 0, hi });
    }
    expect(scaleFor([], "coreMHz").hi).toBe(500);
  });
});

describe("BrailleChart", () => {
  test("eases the curve's time and Y ranges while numbers and the marker use the target ranges immediately", async () => {
    const setup = await createTestRenderer({ width: 40, height: 10 });
    const chart = new BrailleChart(setup.renderer, 40, 10, "watts");
    setup.renderer.root.add(chart);
    const startInterval = spyOn(globalThis, "setInterval");
    const stopInterval = spyOn(globalThis, "clearInterval");
    const render = spyOn(chart, "requestRender");
    const animation = () => {
      const index = startInterval.mock.calls.findLastIndex(([, delay]) => delay === 1000 / 60);
      expect(index).toBeGreaterThanOrEqual(0);
      return { frame: startInterval.mock.calls[index]![0], timer: startInterval.mock.results[index]!.value };
    };
    try {
      setSystemTime(now);
      const gap = { at: 30 };
      chart.update([{ at: 10, watts: 80 }, gap, { at: 60, watts: 50 }], 0, 100, { watts: 100 });
      await setup.renderOnce();
      expect(startInterval).not.toHaveBeenCalled();
      expect(brailleCells(setup.captureCharFrame().split("\n")[5]!)).toEqual([[25, 0x04]]);

      const points = [gap, { at: 60, watts: 60 }];
      const marker = { start: 132, end: 132 };
      chart.update(points, 20, 140, { watts: 200 }, marker);
      const { frame, timer } = animation();
      for (const [elapsed, row, column, bits] of [
        [0, 4, 25, 0x04], [75, 6, 19, 0x20], [150, 7, 17, 0x01], [300, 7, 16, 0x02],
      ] as const) {
        if (elapsed > 0) {
          setSystemTime(now + elapsed);
          render.mockClear();
          frame();
          expect(render).toHaveBeenCalledTimes(1);
        }
        await setup.renderOnce();
        const lines = setup.captureCharFrame().split("\n");
        expect(lines[0]).toContain("● PWR 现 60W 峰 60W");
        expect(lines[1]).toMatch(/^ 200 /);
        expect(lines[5]).toMatch(/^ 100 /);
        expect(brailleCells(lines[1]!)).toEqual([[36, 0x19], [37, 0x01]]);
        expect(brailleCells(lines[9]!)).toEqual([[36, 0xe0], [37, 0x40]]);
        expect(brailleCells(lines[row]!)).toEqual([[column, bits]]);
        expect(brailleCells(lines[2]!)).toEqual(elapsed === 0 ? [[8, 0x80]] : []);
        expect(stopInterval.mock.calls.some(([id]) => id === timer)).toBe(elapsed === 300);
      }

      chart.update(points, 20, 160, { watts: 200 }, marker);
      const next = animation();
      expect(next.timer).not.toBe(timer);
      setSystemTime(now + 450);
      next.frame();
      await setup.renderOnce();
      const curve = () => brailleCells(setup.captureCharFrame().split("\n")[7]!);
      expect(curve()).toEqual([[14, 0x10]]);
      chart.update(points, 20, 180, { watts: 200 }, marker);
      await setup.renderOnce();
      expect(curve()).toEqual([[14, 0x10]]);
      expect(animation().timer).toBe(next.timer);
      chart.destroy();
      expect(stopInterval).toHaveBeenCalledWith(next.timer);
      render.mockClear();
      next.frame();
      chart.update(points, 20, 200);
      expect(render).not.toHaveBeenCalled();
      expect(animation().timer).toBe(next.timer);
    } finally {
      render.mockRestore();
      startInterval.mockRestore();
      stopInterval.mockRestore();
      setSystemTime();
      await setup.dispose();
    }
  });

  test("reduced motion draws the new chart range immediately", async () => {
    const term = await createTestRenderer({ width: 40, height: 10 });
    const previous = process.env.LLM_DECK_REDUCED_MOTION;
    try {
      process.env.LLM_DECK_REDUCED_MOTION = "1";
      const chart = new BrailleChart(term.renderer, 40, 10, "watts");
      term.renderer.root.add(chart);
      chart.update([{ at: 10, watts: 80 }], 0, 100, { watts: 100 });
      chart.update([{ at: 60, watts: 60 }], 20, 140, { watts: 200 });
      await term.renderOnce();
      expect(brailleCells(term.captureCharFrame().split("\n")[7]!)).toEqual([[16, 0x02]]);
    } finally {
      if (previous === undefined) delete process.env.LLM_DECK_REDUCED_MOTION;
      else process.env.LLM_DECK_REDUCED_MOTION = previous;
      await term.dispose();
    }
  });

  test("draws separate arrow pairs at the four-pixel threshold and merges closer endpoints at their midpoint", async () => {
    const setup = await createTestRenderer({ width: 12, height: 5 });
    try {
      const chart = new BrailleChart(setup.renderer, 12, 5, "gpu");
      setup.renderer.root.add(chart);
      // With the two gutters, the plot has 20 pixels and maps 0..19 directly.
      chart.update([], 0, 19, {}, { start: 4, end: 8 });
      await setup.renderOnce();
      const plot = () => setup.captureCharFrame().split("\n").slice(1, 5).map(brailleCells);
      expect(plot()).toEqual([
        [[2, 0x08], [3, 0x0b], [4, 0x08], [5, 0x0b]], [], [],
        [[2, 0x80], [3, 0xc4], [4, 0x80], [5, 0xc4]],
      ]);

      chart.update([], 0, 19, {}, { start: 4, end: 7 }); // midpoint rounds from 5.5 to x=6
      await setup.renderOnce();
      expect(plot()).toEqual([[[3, 0x08], [4, 0x0b]], [], [], [[3, 0x80], [4, 0xc4]]]);

      chart.update([], 0, 19, {}, { start: 4, end: 4 });
      await setup.renderOnce();
      expect(plot()).toEqual([[[2, 0x08], [3, 0x0b]], [], [], [[2, 0x80], [3, 0xc4]]]);
    } finally { await setup.dispose(); }
  });

  test("plots only visible endpoints and clips arrows at the inclusive window edges", async () => {
    const setup = await createTestRenderer({ width: 12, height: 5 });
    try {
      const chart = new BrailleChart(setup.renderer, 12, 5, "gpu");
      setup.renderer.root.add(chart);
      const plot = () => setup.captureCharFrame().split("\n").slice(1, 5).map(brailleCells);
      chart.update([], 0, 19, {}, { start: -5, end: 0 });
      await setup.renderOnce();
      expect(plot()).toEqual([[[1, 0x0b]], [], [], [[1, 0xc4]]]);

      chart.update([], 0, 19, {}, { start: 19, end: 24 });
      await setup.renderOnce();
      expect(plot()).toEqual([[[10, 0x19]], [], [], [[10, 0xe0]]]);

      for (const marker of [{ start: -5, end: -1 }, { start: -5, end: 24 }]) {
        chart.update([], 0, 19, {}, marker);
        await setup.renderOnce();
        expect(plot()).toEqual([[], [], [], []]);
      }
    } finally { await setup.dispose(); }
  });

  test("keeps both series' dots in a highlighted marker cell and clears the marker when omitted", async () => {
    const setup = await createTestRenderer({ width: 12, height: 5 });
    try {
      const chart = new BrailleChart(setup.renderer, 12, 5, "gpu", "bandwidth");
      setup.renderer.root.add(chart);
      const points = [{ at: 4, gpu: 87 }, { at: 5, bandwidth: 80 }];
      chart.update(points, 0, 19, {}, { start: 4, end: 4 });
      await setup.renderOnce();
      const top = () => setup.captureCharFrame().split("\n")[1]!;
      expect(brailleCells(top())).toEqual([[2, 0x08], [3, 0x8f]]);
      const highlight = setup.captureSpans().lines[1]!.spans.find(span => span.text.includes("\u288f"));
      expect(highlight?.fg.equals(parseColor(palette.text))).toBe(true);

      chart.update(points, 0, 19);
      await setup.renderOnce();
      expect(brailleCells(top())).toEqual([[3, 0x84]]);
    } finally { await setup.dispose(); }
  });

  test("encodes isolated opposite corners into Unicode's asymmetric dot bits", async () => {
    const setup = await createTestRenderer({ width: 1, height: 1 });
    try {
      const chart = new BrailleChart(setup.renderer, 1, 1, "gpu", "bandwidth");
      setup.renderer.root.add(chart);
      chart.update([{ at: 0, gpu: 100 }, { at: 1 }, { at: 2, gpu: 0 }], 0, 2);
      await setup.renderOnce();
      expect(setup.captureCharFrame().trim()).toBe("\u2881"); // dots 1 and 8
      chart.update([{ at: 0, gpu: 0 }, { at: 1 }, { at: 2, gpu: 100 }], 0, 2);
      await setup.renderOnce();
      expect(setup.captureCharFrame().trim()).toBe("\u2848"); // dots 7 and 4
    } finally { await setup.dispose(); }
  });

  test("draws both legends on one line and shares a single percent axis", async () => {
    const setup = await createTestRenderer({ width: 64, height: 12 });
    try {
      const chart = new BrailleChart(setup.renderer, 64, 10, "gpu", "bandwidth");
      setup.renderer.root.add(chart);
      chart.update(sample(), now - 40_000, now);
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      expect(frame.split("\n")[0]).toMatch(/● GPU 80%.*○ BW 2%/);
      expect(BRAILLE.test(frame)).toBe(true);
      // The range is carried by the axis ticks, not repeated in the legend.
      expect(frame).not.toContain("\u2013");

      const plotLines = frame.split("\n").slice(1, 10).map(line => line.trimEnd());
      expect(plotLines[0]).toMatch(/^\s*100% /);
      expect(plotLines[plotLines.length - 1]).toMatch(/^\s*0% /);
      expect(plotLines.join("\n").match(/100%/g)).toHaveLength(1);

      const lines = setup.captureSpans().lines;
      const plot = lines.slice(1).flatMap(line => line.spans);
      expect(plot.some(s => s.fg.equals(parseColor(palette.amber)))).toBe(true);
      expect(plot.some(s => s.fg.equals(parseColor(palette.cyan)))).toBe(true);
    } finally {
      await setup.dispose();
    }
  });

  test("draws a single-series legend above five canvas rows without a right axis", async () => {
    const setup = await createTestRenderer({ width: 36, height: 6 });
    try {
      const chart = new BrailleChart(setup.renderer, 36, 6, "kvPct");
      setup.renderer.root.add(chart);
      chart.update([{ at: 0, kvPct: 90 }, { at: 10, kvPct: 25 }], 0, 10);
      await setup.renderOnce();
      const lines = setup.captureCharFrame().split("\n");
      expect(lines[0]).toMatch(/● KV 现 25% 峰 90%/);
      expect(lines[1]).toMatch(/^ 100% /);
      expect(lines[3]).toMatch(/^ 50% /);
      expect(lines[5]).toMatch(/^ 0% /);
      expect(lines.slice(1).join("\n")).not.toContain("○");
    } finally { await setup.dispose(); }
  });

  test("draws single and sparse MTP points with the latest measured value and peak", async () => {
    const setup = await createTestRenderer({ width: 36, height: 6 });
    try {
      const chart = new BrailleChart(setup.renderer, 36, 6, "mtp");
      setup.renderer.root.add(chart);
      const completion: Point = { at: 200, mtp: 75, requestCompletion: true };
      chart.update([completion, { at: 500, gpu: 20 }], 0, 1000);
      await setup.renderOnce();
      const [legend, ...plot] = setup.captureCharFrame().split("\n");
      expect(legend).toContain("● MTP 现 75% 峰 75%");
      expect([...plot.join("")].filter(char => BRAILLE.test(char))).toHaveLength(1);

      chart.update([completion, { at: 500, gpu: 20 }, { at: 800, mtp: 0, requestCompletion: true },
        { at: 1000, gpu: 25 }], 0, 1000);
      await setup.renderOnce();
      const [sparseLegend, ...sparsePlot] = setup.captureCharFrame().split("\n");
      expect(sparseLegend).toContain("● MTP 现 0% 峰 75%");
      expect([...sparsePlot.join("")].filter(char => BRAILLE.test(char))).toHaveLength(2);
    } finally { await setup.dispose(); }
  });

  test("renders MHz with the rounded core clock axis and ignores MTP completion points", async () => {
    const setup = await createTestRenderer({ width: 36, height: 6 });
    try {
      const chart = new BrailleChart(setup.renderer, 36, 6, "coreMHz");
      setup.renderer.root.add(chart);
      const clocks = [{ at: 0, coreMHz: 2754 }, { at: 8, coreMHz: 210 }];
      chart.update(clocks, 0, 10);
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      const [legend, topTick] = frame.split("\n");
      expect(legend).toContain("● 核心 现 210MHz 峰 2754MHz");
      expect(topTick).toMatch(/^ 3000 /);

      chart.update([...clocks, { at: 4, mtp: 75, requestCompletion: true },
        { at: 10, mtp: 25, requestCompletion: true }], 0, 10);
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toBe(frame);
    } finally { await setup.dispose(); }
  });

  test("leaves exactly one blank column between a Y label and the plot", async () => {
    const setup = await createTestRenderer({ width: 48, height: 10 });
    try {
      const chart = new BrailleChart(setup.renderer, 48, 8, "gpu", "bandwidth");
      setup.renderer.root.add(chart);
      chart.update(sample(), now - 40_000, now);
      await setup.renderOnce();

      const top = setup.captureCharFrame().split("\n")[1]!.trimEnd();
      // Label, one blank column, then the plot/grid -- never two spaces.
      expect(top).toMatch(/^\s*100% [^\s]/);
    } finally {
      await setup.dispose();
    }
  });

  test("keeps a one-column gutter on both sides at the common card sizes", async () => {
    for (const [width, height] of [[36, 6], [40, 7], [47, 8]] as const) {
      const setup = await createTestRenderer({ width, height });
      try {
        const chart = new BrailleChart(setup.renderer, width, height, "temp", "watts");
        setup.renderer.root.add(chart);
        chart.update(sample(), now - 40_000, now, { watts: 450 });
        await setup.renderOnce();

        const lines = setup.captureCharFrame().split("\n").slice(0, height);
        expect(lines.length).toBe(height);
        for (const line of lines) {
          expect(Bun.stringWidth(line)).toBe(width);
          expect(line[0]).toBe(" ");
          expect(line.at(-1)).toBe(" ");
        }
      } finally {
        await setup.dispose();
      }
    }
  });

  test("renders the capacity supplied through update in the axis ticks", async () => {
    const setup = await createTestRenderer({ width: 40, height: 8 });
    try {
      const chart = new BrailleChart(setup.renderer, 40, 8, "vramGiB", "cpu");
      setup.renderer.root.add(chart);
      const points: Point[] = [];
      for (let i = 0; i <= 20; i++) points.push({ at: now - 20_000 + i * 1_000, vramGiB: 8, cpu: 30 });
      chart.update(points, now - 20_000, now, { vramGiB: 24 });
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      expect(frame).toContain("VRAM");
      // Top-left tick is the declared 24 GiB ceiling, not the 8 GiB peak.
      expect(frame).toContain("24");
      expect(frame.split("\n")[1]).toMatch(/^\s*24 .* 100%\s*$/);
    } finally {
      await setup.dispose();
    }
  });

  test("breaks the line when a measurement is missing", async () => {
    const setup = await createTestRenderer({ width: 40, height: 10 });
    try {
      const chart = new BrailleChart(setup.renderer, 40, 8, "gpu", "bandwidth");
      setup.renderer.root.add(chart);
      const points: Point[] = [
        { at: now - 40_000, gpu: 50 },
        { at: now - 20_000, temp: 60 },
        { at: now, gpu: 50 },
      ];
      chart.update(points, now - 40_000, now);
      await setup.renderOnce();

      const plotText = setup.captureCharFrame().split("\n").slice(1).join("\n");
      const glyphs = [...plotText].filter(char => BRAILLE.test(char));
      // Only the two isolated end points may be drawn; a bridged gap would
      // paint dozens of cells across the full plot width.
      expect(glyphs.length).toBeGreaterThan(0);
      expect(glyphs.length).toBeLessThanOrEqual(4);
    } finally {
      await setup.dispose();
    }
  });

  test("uses the text color where the two series coincide", async () => {
    const setup = await createTestRenderer({ width: 40, height: 10 });
    try {
      const chart = new BrailleChart(setup.renderer, 40, 8, "gpu", "gpu");
      setup.renderer.root.add(chart);
      const points: Point[] = [];
      for (let i = 0; i <= 20; i++) points.push({ at: now - 20_000 + i * 1_000, gpu: i * 2 });
      chart.update(points, now - 20_000, now);
      await setup.renderOnce();

      const plot = setup.captureSpans().lines.slice(1).flatMap(line => line.spans);
      expect(plot.some(s => s.fg.equals(parseColor(palette.text)))).toBe(true);
    } finally {
      await setup.dispose();
    }
  });

  test("does not label a negative percentage axis", async () => {
    const setup = await createTestRenderer({ width: 48, height: 10 });
    try {
      const chart = new BrailleChart(setup.renderer, 48, 8, "gpu", "bandwidth");
      setup.renderer.root.add(chart);
      const points: Point[] = [];
      for (let i = 0; i <= 10; i++) points.push({ at: now - 10_000 + i * 1_000, gpu: 0, bandwidth: 0 });
      chart.update(points, now - 10_000, now);
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      expect(frame).not.toMatch(/-\d/);
      expect(BRAILLE.test(frame)).toBe(true);
    } finally {
      await setup.dispose();
    }
  });

  test("degrades to a plain Braille plot on a narrow chart", async () => {
    const setup = await createTestRenderer({ width: 24, height: 10 });
    try {
      const chart = new BrailleChart(setup.renderer, 12, 8, "gpu", "bandwidth");
      setup.renderer.root.add(chart);
      chart.update(sample(), now - 40_000, now);
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      expect(BRAILLE.test(frame)).toBe(true);
      expect(frame).not.toContain("84.8%");
    } finally {
      await setup.dispose();
    }
  });

  test("repaints after the renderable is resized", async () => {
    const setup = await createTestRenderer({ width: 64, height: 14 });
    try {
      const chart = new BrailleChart(setup.renderer, 64, 10, "gpu", "bandwidth");
      setup.renderer.root.add(chart);
      chart.update(sample(), now - 40_000, now);
      await setup.renderOnce();
      expect(BRAILLE.test(setup.captureCharFrame())).toBe(true);

      chart.width = 32;
      chart.height = 8;
      await setup.renderOnce();
      expect(chart.frameBuffer.width).toBe(32);
      expect(chart.frameBuffer.height).toBe(8);
      const frame = setup.captureCharFrame();
      expect(frame).toContain("GPU");
      expect(BRAILLE.test(frame)).toBe(true);
    } finally {
      await setup.dispose();
    }
  });

  test("retains the marker and remaps its pixels on resize", async () => {
    const setup = await createTestRenderer({ width: 12, height: 5 });
    try {
      const chart = new BrailleChart(setup.renderer, 12, 5, "gpu");
      setup.renderer.root.add(chart);
      chart.update([], 0, 19, {}, { start: 19, end: 19 });
      await setup.renderOnce();
      const top = () => brailleCells(setup.captureCharFrame().split("\n")[1]!);
      expect(top()).toEqual([[10, 0x19]]);
      chart.width = 8;
      await setup.renderOnce();
      expect(top()).toEqual([[6, 0x19]]);
    } finally { await setup.dispose(); }
  });
});
