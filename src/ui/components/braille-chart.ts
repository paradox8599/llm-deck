import {
  FrameBufferRenderable,
  parseColor,
  type OptimizedBuffer,
  type RGBA,
  type RenderContext,
} from "@opentui/core";
import type { Metric, Point } from "../../types";
import { ANIMATION_DURATION_MS, ANIMATION_FRAME_MS, easeOutCubic, motionEnabled } from "../number-animator";
import { palette } from "../theme";

/** Braille dot bits indexed as [row][column] inside one 2x4 character cell. */
const DOTS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
] as const;

const LABEL: Record<Metric, string> = {
  kvPct: "KV",
  mtp: "MTP",
  gpu: "GPU",
  bandwidth: "BW",
  coreMHz: "核心",
  decode: "DEC",
  vramGiB: "VRAM",
  temp: "TEMP",
  fan: "FAN",
  watts: "PWR",
  ramGiB: "RAM",
  swapGiB: "Swap",
  cpu: "CPU",
  cpuWatts: "CPU",
};

const UNIT: Record<Metric, string> = {
  kvPct: "%",
  mtp: "%",
  gpu: "%",
  bandwidth: "%",
  coreMHz: "MHz",
  decode: "tok/s",
  vramGiB: "GiB",
  temp: "\u00b0C",
  fan: "%",
  watts: "W",
  ramGiB: "GiB",
  swapGiB: "GiB",
  cpu: "%",
  cpuWatts: "W",
};

/** Metrics whose values are percentages, so their axes stay fixed at 0–100. */
const PERCENT: ReadonlySet<Metric> = new Set(["kvPct", "mtp", "gpu", "bandwidth", "fan", "cpu"]);

/** Metrics sized by a physical device capacity, reported from zero. */
const CAPACITY: ReadonlySet<Metric> = new Set(["watts", "vramGiB", "ramGiB", "swapGiB"]);

/** Physical hardware ceilings supplied by the caller, e.g. `{ watts: 450 }`. */
export type ChartLimits = Partial<Record<Metric, number>>;

/** Selected request boundaries in Unix milliseconds. */
export interface ChartMarker {
  start: number;
  end: number;
}

export interface Scale {
  lo: number;
  hi: number;
  current?: number;
  peak?: number;
  count: number;
}

interface TimeRange { from: number; to: number }
type YRange = Pick<Scale, "lo" | "hi">;
interface PlotDomains { time: TimeRange; a: YRange; b?: YRange }

function sameDomains(a: PlotDomains, b: PlotDomains): boolean {
  return a.time.from === b.time.from && a.time.to === b.time.to &&
    a.a.lo === b.a.lo && a.a.hi === b.a.hi && a.b?.lo === b.b?.lo && a.b?.hi === b.b?.hi;
}

function finite(v: number | undefined): v is number {
  return v !== undefined && Number.isFinite(v);
}

function number(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 100 || Number.isInteger(value)) return value.toFixed(0);
  if (abs >= 10) return value.toFixed(1);
  return value.toFixed(2).replace(/\.?0+$/, "");
}

/** Round a positive value up to a compact 1/2/5 × 10ⁿ ceiling. */
function niceCeil(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const fraction = value / magnitude;
  const step = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return step * magnitude;
}

/**
 * Compute the axis domain for one series.
 *
 * Percent and temperature metrics use fixed axes. Known capacities pin the
 * upper tick; other metrics scale to the observed peak.
 */
export function scaleFor(points: Point[], metric: Metric, limit?: number): Scale {
  let current: number | undefined;
  let peak: number | undefined;
  let count = 0;
  for (const point of points) {
    if (point.requestCompletion && metric !== "mtp") continue;
    const value = point[metric];
    if (!finite(value)) {
      if (metric !== "mtp") current = undefined;
      continue;
    }
    current = value;
    count++;
    if (peak === undefined || value > peak) peak = value;
  }
  const capacity = CAPACITY.has(metric) && finite(limit) && limit > 0 ? limit : undefined;
  let hi: number;
  if (PERCENT.has(metric)) hi = 100;
  else if (metric === "temp") hi = 95;
  else if (metric === "coreMHz") hi = Math.max(1, Math.ceil((peak ?? 0) / 500)) * 500;
  else if (metric === "decode") hi = Math.max(1, Math.ceil(peak ?? 0));
  // After reducing a power preset the visible window may still include the previous, higher load.
  else if (metric === "watts" && capacity && peak != null && peak > capacity) hi = Math.ceil(peak / 50) * 50;
  else hi = capacity ?? niceCeil(peak ?? 0);
  return { lo: metric === "temp" ? 20 : 0, hi, current, peak, count };
}

function tickText(value: number, metric: Metric): string {
  return PERCENT.has(metric) ? `${number(value)}%` : number(value);
}

function legend(metric: Metric, scale: Scale, dot: string, pair: boolean) {
  const value = (n?: number) => n === undefined ? "—" : `${number(n)}${UNIT[metric]}`;
  const label = `${dot} ${LABEL[metric]}`;
  const current = value(scale.current), peak = value(scale.peak);
  const short = pair ? `${label} ${current}` : `${label} 现${current} 峰${peak}`;
  const full = pair ? `${short} 峰 ${peak}` : `${label} 现 ${current} 峰 ${peak}`;
  return { full, short };
}

function axisTickRows(plotRows: number): number[] {
  if (plotRows >= 3) return [0, Math.floor((plotRows - 1) / 2), plotRows - 1];
  if (plotRows === 2) return [0, 1];
  return [plotRows - 1];
}

function axisTickLabels(metric: Metric, scale: Scale, rows: number[], limit?: number): string[] {
  if (scale.count === 0 && !PERCENT.has(metric) && metric !== "temp" && !(finite(limit) && limit > 0)) return [];
  const values = rows.length >= 3
    ? [scale.hi, (scale.hi + scale.lo) / 2, scale.lo]
    : rows.length === 2 ? [scale.hi, scale.lo] : [scale.lo];
  return values.map(value => tickText(value, metric));
}

/**
 * A self-contained multi-row Braille chart for one or two metrics.
 *
 * Percent pairs share an axis; other pairs get a separate tinted right axis.
 * Missing samples break the line
 * instead of bridging the gap, and cells where both series overlap use the
 * text color so the coincidence is visible. A one-column gutter on each side
 * keeps the chart from touching a neighbouring panel.
 */
export class BrailleChart extends FrameBufferRenderable {
  private metricA!: Metric;
  private metricB?: Metric;
  private points?: Point[];
  private plotPoints: Point[] = [];
  private time: TimeRange = { from: 0, to: 1 };
  private scaleA: Scale;
  private scaleB?: Scale;
  private limits: ChartLimits = {};
  private marker?: ChartMarker;
  private ready = false;
  private readonly animate = motionEnabled();
  private transition?: { from: PlotDomains; started: number };
  private timer?: ReturnType<typeof setInterval>;

  private readonly colors: Record<
    "bg" | "panel" | "text" | "muted" | "amber" | "cyan" | "rule",
    RGBA
  > = {
    bg: parseColor(palette.bg),
    panel: parseColor(palette.panel),
    text: parseColor(palette.text),
    muted: parseColor(palette.muted),
    amber: parseColor(palette.amber),
    cyan: parseColor(palette.cyan),
    rule: parseColor(palette.rule),
  };

  constructor(ctx: RenderContext, width: number, height: number, a: Metric, b?: Metric) {
    super(ctx, {
      width,
      height,
      id: b === undefined ? `braille-chart-${a}` : `braille-chart-${a}-${b}`,
      respectAlpha: false,
    });
    this.metricA = a;
    this.metricB = b;
    this.scaleA = scaleFor([], a);
    this.scaleB = b === undefined ? undefined : scaleFor([], b);
    this.ready = true;
    this.render();
  }

  update(points: Point[], from: number, to: number, limits: ChartLimits = {}, marker?: ChartMarker): void {
    if (this.isDestroyed) return;
    const now = Date.now();
    const previous = this.animate && this.points ? this.plotDomains(now) : undefined;
    const previousTarget = this.targetDomains();
    // A stable chronological order is required for line segments and for
    // "current" (last visible sample).
    this.points = [...points].sort((a, b) => a.at - b.at);
    this.time = { from, to: to > from ? to : from + 1 };
    this.limits = limits;
    this.marker = marker;
    this.scaleA = scaleFor(this.points, this.metricA, limits[this.metricA]);
    this.scaleB = this.metricB === undefined ? undefined : scaleFor(this.points, this.metricB, limits[this.metricB]);
    const target = this.targetDomains();
    if (previous && !sameDomains(previousTarget, target)) {
      this.transition = sameDomains(previous, target) ? undefined : { from: previous, started: now };
    }

    const domains = this.plotDomains(now);
    // Keep visible outgoing points during a pan or zoom. The latest samples
    // own the new window, including any gaps, and alone determine its labels.
    if (domains.time.from !== from || domains.time.to !== this.time.to) {
      const first = Math.min(from, this.points[0]?.at ?? from);
      const last = Math.max(this.time.to, this.points.at(-1)?.at ?? this.time.to);
      this.plotPoints = [
        ...this.plotPoints.filter(point => point.at >= domains.time.from && point.at < first),
        ...this.points,
        ...this.plotPoints.filter(point => point.at > last && point.at <= domains.time.to),
      ];
    } else this.plotPoints = this.points;
    this.render(domains);
    this.requestRender();
    if (this.transition) this.timer ??= setInterval(() => {
      if (this.isDestroyed || this.timer === undefined) return;
      this.render();
      this.requestRender();
    }, ANIMATION_FRAME_MS);
  }

  private stopAnimation(): void {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  protected override destroySelf(): void {
    this.stopAnimation();
    super.destroySelf();
  }

  private targetDomains(): PlotDomains {
    return { time: this.time, a: this.scaleA, b: this.scaleB };
  }

  private plotDomains(now = Date.now()): PlotDomains {
    const { time, scaleA, scaleB, transition } = this;
    if (!transition || now - transition.started >= ANIMATION_DURATION_MS) {
      this.transition = undefined;
      return this.targetDomains();
    }
    const progress = easeOutCubic((now - transition.started) / ANIMATION_DURATION_MS);
    const interpolate = (from: number, to: number) => from + (to - from) * progress;
    const axis = (from: YRange, to: YRange) => ({
      lo: interpolate(from.lo, to.lo), hi: interpolate(from.hi, to.hi),
    });
    return {
      time: { from: interpolate(transition.from.time.from, time.from), to: interpolate(transition.from.time.to, time.to) },
      a: axis(transition.from.a, scaleA),
      b: scaleB && axis(transition.from.b ?? scaleB, scaleB),
    };
  }

  protected onResize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    super.onResize(width, height);
    // The surface is resized by the base class; repaint with the retained data
    // so a terminal resize never leaves the chart blank or distorted.
    if (this.ready) this.render();
  }

  private render(domains = this.plotDomains()): void {
    const { scaleA, scaleB, metricB } = this;
    if (!this.transition) {
      this.stopAnimation();
      if (this.points) this.plotPoints = this.points;
    }

    const fb = this.frameBuffer;
    if (!fb || this.isDestroyed) return;
    const width = fb.width;
    const height = fb.height;
    if (width <= 0 || height <= 0) return;
    fb.clear(this.colors.bg);

    // Keep one blank column on each side so back-to-back charts never splice
    // together or clip their labels. A one-column chart keeps raw pixel
    // encoding because there is no room for a gutter.
    const pad = width >= 3 ? 1 : 0;
    const left = pad;
    const contentWidth = width - pad * 2;

    const sharedAxis = metricB !== undefined && PERCENT.has(this.metricA) && PERCENT.has(metricB);
    const top = height > 1 ? 1 : 0;
    const plotRows = height - top;
    if (top) {
      const a = legend(this.metricA, scaleA, "●", metricB !== undefined);
      const b = metricB !== undefined && scaleB !== undefined ? legend(metricB, scaleB, "○", true) : undefined;
      const full = Bun.stringWidth(a.full) + (b ? Bun.stringWidth(b.full) + 2 : 0) <= contentWidth;
      const labelA = full ? a.full : a.short;
      const labelB = b && (full ? b.full : b.short);
      const roomA = labelB ? Math.min(Bun.stringWidth(labelA), Math.floor((contentWidth - 2) / 2) +
        Math.max(0, Math.ceil((contentWidth - 2) / 2) - Bun.stringWidth(labelB))) : contentWidth;
      if (roomA > 0) fb.drawTextFit(labelA, left, 0, roomA, this.colors.amber, this.colors.panel);
      const roomB = contentWidth - roomA - 2;
      if (labelB && roomB > 0) fb.drawTextFit(labelB, left + roomA + 2, 0, roomB, this.colors.cyan, this.colors.panel);
    }

    const tickRows = axisTickRows(plotRows);
    const labelsA = axisTickLabels(this.metricA, scaleA, tickRows, this.limits[this.metricA]);
    const labelsB = !sharedAxis && metricB !== undefined && scaleB !== undefined
      ? axisTickLabels(metricB, scaleB, tickRows, this.limits[metricB]) : [];
    const labelWidth = (labels: string[]) =>
      labels.length === 0 ? 0 : Math.max(...labels.map(label => Bun.stringWidth(label)));

    // Reserve gutters only when tick labels plus a usable plot still fit.
    // Narrow charts keep the Braille plot and fall back to the legend's values
    // instead of squeezing the data away. A single series can still get its
    // axis when the other side has nothing to draw.
    const widthA = labelWidth(labelsA);
    const widthB = labelWidth(labelsB);
    let axisA = 0;
    let axisB = 0;
    if (widthA > 0 && widthB > 0 && contentWidth >= widthA + widthB + 14) {
      axisA = widthA + 1;
      axisB = widthB + 1;
    } else if (widthA > 0 && contentWidth >= widthA + 12) {
      axisA = widthA + 1;
    } else if (widthB > 0 && contentWidth >= widthB + 12) {
      axisB = widthB + 1;
    }
    const plotLeft = left + axisA;
    const plotWidth = contentWidth - axisA - axisB;
    if (plotWidth < 1 || plotRows < 1) return;

    this.drawGrid(fb, plotLeft, plotWidth, top, tickRows);

    const cells = plotWidth * plotRows;
    const bitsA = new Uint8Array(cells);
    const bitsB = new Uint8Array(cells);
    const bitsM = new Uint8Array(cells);
    this.plotSeries(bitsA, this.plotPoints, this.metricA, domains.time, domains.a, plotWidth, plotRows);
    if (metricB !== undefined && domains.b !== undefined) {
      this.plotSeries(bitsB, this.plotPoints, metricB, domains.time, domains.b, plotWidth, plotRows);
    }
    if (this.marker) this.plotMarker(bitsM, this.marker, plotWidth, plotRows);

    for (let cy = 0; cy < plotRows; cy++) {
      for (let cx = 0; cx < plotWidth; cx++) {
        const i = cy * plotWidth + cx;
        const a = bitsA[i]!;
        const b = bitsB[i]!;
        const m = bitsM[i]!;
        const bits = a | b | m;
        if (bits === 0) continue;
        const color = m !== 0 || (a !== 0 && b !== 0)
          ? this.colors.text : a !== 0 ? this.colors.amber : this.colors.cyan;
        const char = String.fromCharCode(0x2800 | bits);
        fb.setCell(plotLeft + cx, top + cy, char, color, this.colors.bg);
      }
    }

    if (axisA > 0 || axisB > 0) {
      for (let i = 0; i < tickRows.length; i++) {
        const y = top + tickRows[i]!;
        if (axisA > 0) fb.drawTextFit(labelsA[i]!, left, y, widthA, this.colors.amber, this.colors.bg);
        if (axisB > 0) fb.drawTextFit(labelsB[i]!, plotLeft + plotWidth + 1, y, widthB, this.colors.cyan, this.colors.bg);
      }
    }
  }

  private drawGrid(
    fb: OptimizedBuffer,
    left: number,
    width: number,
    top: number,
    tickRows: number[],
  ): void {
    // Sparse dotted rules; chart cells overwrite them wherever data is drawn.
    for (const row of tickRows) {
      const y = top + row;
      for (let x = left; x < left + width; x += 3) {
        fb.setCell(x, y, "\u00b7", this.colors.rule, this.colors.bg);
      }
    }
  }

  private plotSeries(
    bits: Uint8Array,
    points: Point[],
    metric: Metric,
    time: TimeRange,
    { lo, hi }: YRange,
    width: number,
    plotRows: number,
  ): void {
    const pixelsW = width * 2;
    const pixelsH = plotRows * 4;
    let previous: { x: number; y: number } | undefined;

    for (const point of points) {
      if (point.requestCompletion && metric !== "mtp") continue;
      if (point.at < time.from) continue;
      if (point.at > time.to) break;
      const value = point[metric];
      if (!finite(value)) {
        // A missing sample must not connect its neighbours.
        previous = undefined;
        continue;
      }
      const x = this.timeX(point.at, pixelsW, time);
      const ratio = (value - lo) / (hi - lo);
      const y = Math.round((1 - ratio) * (pixelsH - 1));
      const current = { x, y: clamp(y, 0, pixelsH - 1) };
      if (previous) this.line(bits, width, plotRows, previous, current);
      else this.dot(bits, width, plotRows, current.x, current.y);
      previous = current;
    }
  }

  private plotMarker(bits: Uint8Array, marker: ChartMarker, width: number, plotRows: number): void {
    const pixelsW = width * 2;
    const pixelsH = plotRows * 4;
    const { from, to } = this.time;
    const visibleX = (at: number) =>
      at >= from && at <= to ? this.timeX(at, pixelsW, this.time) : undefined;
    const xStart = visibleX(marker.start);
    const xEnd = visibleX(marker.end);
    // Leave at least one blank pixel between the three-dot arrowheads.
    const positions = xStart !== undefined && xEnd !== undefined && Math.abs(xEnd - xStart) < 4
      ? [Math.round((xStart + xEnd) / 2)] : [xStart, xEnd];
    for (const x of positions) {
      if (x === undefined) continue;
      for (let dx = -1; dx <= 1; dx++) {
        this.dot(bits, width, plotRows, x + dx, 0);
        this.dot(bits, width, plotRows, x + dx, pixelsH - 1);
      }
      this.dot(bits, width, plotRows, x, 1);
      this.dot(bits, width, plotRows, x, pixelsH - 2);
    }
  }

  private timeX(at: number, pixelsW: number, { from, to }: TimeRange): number {
    return clamp(Math.round(((at - from) / (to - from)) * (pixelsW - 1)), 0, pixelsW - 1);
  }

  private line(
    bits: Uint8Array,
    width: number,
    plotRows: number,
    a: { x: number; y: number },
    b: { x: number; y: number },
  ): void {
    let x0 = a.x;
    let y0 = a.y;
    const x1 = b.x;
    const y1 = b.y;
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let error = dx + dy;
    for (;;) {
      this.dot(bits, width, plotRows, x0, y0);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * error;
      if (e2 >= dy) {
        error += dy;
        x0 += sx;
      }
      if (e2 <= dx) {
        error += dx;
        y0 += sy;
      }
    }
  }

  private dot(bits: Uint8Array, width: number, plotRows: number, x: number, y: number): void {
    const pixelsW = width * 2;
    const pixelsH = plotRows * 4;
    if (x < 0 || y < 0 || x >= pixelsW || y >= pixelsH) return;
    const cx = Math.floor(x / 2);
    const cy = Math.floor(y / 4);
    bits[cy * width + cx]! |= DOTS[y % 4]![x % 2]!;
  }
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}
