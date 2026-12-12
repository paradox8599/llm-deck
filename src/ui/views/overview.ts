import { StyledText, fg } from "@opentui/core";
import { WINDOWS, WINDOW_MS, type WindowName } from "../../store/timeseries";
import type { Metric, RequestRow } from "../../types";
import { BrailleChart, type ChartMarker } from "../components/braille-chart";
import { WIDE_HEADER } from "../components/header";
import { recentRequests } from "../components/recent-requests";
import { statusCards } from "../components/status-cards";
import { summaryTable, trendCard } from "../components/summary";
import { box, clipDisplay, clock, fmt, gib, padDisplayEnd, padDisplayStart, panel, rate, scrollPane, text, type Screen, type View } from "../layout";
import { palette as p } from "../theme";

export interface OverviewState { window: number; selected: number; selectedId?: string }
const bright = fg(p.text), amber = fg(p.amber), muted = fg(p.muted);
type Plot = [string, Metric, Metric?];
const decode: Plot = ["Decode 速度", "decode"];
const mtp: Plot = ["MTP 接受率", "mtp"];
const utilization: Plot = ["GPU 核心 / 带宽", "gpu", "bandwidth"];
const frequency: Plot = ["GPU 核心频率", "coreMHz"];
const power: Plot = ["GPU 功耗", "watts"];
const temperature: Plot = ["GPU 温度 / 风扇", "temp", "fan"];
const systemPlots: Plot[] = [
  ["CPU 利用率 / 功耗", "cpu", "cpuWatts"], ["RAM / Swap", "ramGiB", "swapGiB"], ["VRAM / KV", "vramGiB", "kvPct"],
];
// The three historical plots occupy the right column, or follow the key live metrics on smaller screens.
const wideGrid = [decode, mtp, utilization, 0, frequency, power, temperature, 1, ...systemPlots, 2];
const narrowGrid = [decode, utilization, power, 0, 1, 2, mtp, frequency, temperature, ...systemPlots];

function timeRange(from: number, to: number) {
  const start = new Date(from), end = new Date(to);
  if (start.toDateString() === end.toDateString()) return `${clock(from)} — ${clock(to)}`;
  const stamp = (date: Date) => {
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${month}-${day} ${clock(date.getTime()).slice(0, 5)}`;
  };
  return `${stamp(start)} — ${stamp(end)}`;
}

function timeBar(width: number, win: WindowName, from: number, to: number) {
  const title = " 实时走势  ";
  const labels = WINDOWS.map(name => name === win ? `【${name}】` : name);
  const full = title + labels.join(" ");
  const compact = ` 近 ${win}`;
  const range = timeRange(from, to);
  const showWindows = Bun.stringWidth(`${full}  ${range}`) < width;
  const rightWidth = width - 1 - Bun.stringWidth(showWindows ? full : compact);
  const direction = " · 左旧右新";
  const showDirection = width >= WIDE_HEADER && Bun.stringWidth(range + direction) + 2 <= rightWidth;
  const left = showWindows
    ? [bright(title), ...labels.map((label, i) => (WINDOWS[i] === win ? amber : muted)(`${i ? " " : ""}${label}`))]
    : [amber(compact)];
  const right = bright(padDisplayStart(range, rightWidth - (showDirection ? Bun.stringWidth(direction) : 0)));
  return new StyledText(showDirection ? [...left, right, muted(direction)] : [...left, right]);
}

// Integer cell boundaries, including a real terminal column between neighbours.
function trackWidth(width: number, tracks: number, index: number) {
  const free = width - tracks + 1;
  return Math.floor(free * (index + 1) / tracks) - Math.floor(free * index / tracks);
}

function compactStatus(s: Screen, height: number) {
  const root = panel(s, "推理与硬件", { width: s.width, height });
  const lines = Array.from({ length: height - 2 }, () => text(s, root));
  return { root, update() {
    const { engine: e, gpu: g, host: h } = s.state, task = e.task;
    const rows = [
      `GPU ${fmt(g.util)}%  ${fmt(g.watts)} W  ${fmt(g.temp)}°C  VRAM ${gib(g.usedMiB)}/${gib(g.totalMiB)} GiB  ${g.name ?? ""}`,
      `CPU ${fmt(h.cpu)}%  ${fmt(h.watts)} W  RAM ${gib(h.totalMiB == null || h.availableMiB == null ? undefined : h.totalMiB - h.availableMiB)}/${gib(h.totalMiB)} GiB  Swap ${gib(h.swapUsedMiB)} GiB`,
      `Prefill ${fmt(e.prefill, 1)} t/s  Decode ${fmt(e.decode, 1)} t/s  MTP ${rate(e.mtp)}  排队 ${fmt(task?.queued)}`,
      `输入 ${fmt(task?.input)}  缓存 ${fmt(task?.cached)}  输出 ${fmt(task?.output)}  KV ${fmt(task?.kvUsed)}/${fmt(task?.kvTotal)} tok`,
    ];
    lines.forEach((el, i) => { el.content = clipDisplay(rows[i], s.width - 4); });
  } };
}

export function overview(s: Screen, pos: OverviewState): View {
  const gap = 1;
  const root = box(s, { width: s.width, height: s.height, gap });
  const wide = s.width >= WIDE_HEADER;
  const columns = s.width >= 140 ? 4 : wide ? 3 : s.width >= 80 ? 2 : 1;
  const grid = columns === 4 ? wideGrid : narrowGrid;
  const chartRows = grid.length / columns;
  const minRecentHeight = Math.min(wide ? 9 : 7, Math.max(5, s.height - 4));
  const maxViewport = s.height - minRecentHeight - gap;
  const cardsHeight = wide ? 17 : 53;
  const summaryHeight = 7;
  const minPlotHeight = 5;
  const chartSpace = maxViewport - summaryHeight - 2 * gap - 1; // exclude the range bar
  // Keep a live snapshot and the period totals together if full cards would push all charts off screen.
  const compact = chartSpace < cardsHeight + minPlotHeight;
  const snapshotHeight = Math.max(4, Math.min(6, maxViewport - summaryHeight - gap));
  const topHeight = compact ? snapshotHeight : cardsHeight;
  const chartRoom = chartSpace - topHeight;
  const plotHeight = Math.max(minPlotHeight, Math.min(8, Math.floor(chartRoom / (compact ? 2 : chartRows))));
  const bandHeight = 1 + chartRows * plotHeight;
  const contentHeight = topHeight + summaryHeight + bandHeight + 2 * gap + (compact ? cardsHeight + gap : 0);
  // Give spare lines to the pinned requests rather than showing part of the next plot row.
  const visibleRows = Math.min(chartRows, Math.floor(chartRoom / plotHeight));
  const spare = visibleRows > 0 ? chartRoom - visibleRows * plotHeight : 0;
  const topInset = wide && spare > 0 ? 1 : 0;
  root.paddingTop = topInset;
  const recentHeight = Math.max(0, Math.min(s.height - gap - 1, minRecentHeight + spare - topInset));
  const content = box(s, { width: s.width, height: contentHeight, flexShrink: 0, gap });
  const needsScroll = contentHeight > maxViewport - spare;
  const viewport = needsScroll ? scrollPane(s, root) : undefined;
  (viewport ?? root).add(content);

  const details = box(s, { flexDirection: wide ? "row" : "column", width: s.width, height: cardsHeight, gap, flexShrink: 0 });
  const available = s.width - 2 * gap;
  const inference = wide ? Math.round(available * 0.43) : s.width;
  const gpu = wide ? Math.round(available * 0.31) : s.width;
  const cards = statusCards(s, { inference, gpu, host: wide ? available - inference - gpu : s.width });
  for (const column of cards.columns) details.add(column);
  const snapshot = compact ? compactStatus(s, snapshotHeight) : undefined;
  content.add(snapshot?.root ?? details);
  const summary = summaryTable(s, "综合运行统计", 4);
  content.add(summary.root);

  const band = box(s, { width: s.width, height: bandHeight, flexShrink: 0 });
  content.add(band);
  if (snapshot) content.add(details);
  const rangeBar = text(s, band);
  const charts: BrailleChart[] = [];
  const trends: ReturnType<typeof trendCard>[] = [];
  const historyWidth = columns === 4 ? trackWidth(s.width, columns, 3) : 0;
  for (let y = 0; y < chartRows; y++) {
    const row = box(s, { flexDirection: "row", width: s.width, height: plotHeight, gap: 1, flexShrink: 0 });
    band.add(row);
    for (let i = 0; i < columns; i++) {
      const width = trackWidth(s.width, columns, i);
      const plot = grid[y * columns + i];
      if (typeof plot === "number") {
        const trend = trendCard(s, width, plotHeight, plot);
        row.add(trend.root);
        trends.push(trend);
        continue;
      }
      const [title, a, b] = plot;
      const card = panel(s, title, { width, height: plotHeight });
      row.add(card);
      const chart = new BrailleChart(s.renderer, Math.max(1, width - 4), plotHeight - 2, a, b);
      card.add(chart);
      charts.push(chart);
    }
  }

  const bottom = box(s, { width: s.width, height: recentHeight, flexDirection: "row", gap, flexShrink: 0 });
  root.add(bottom);
  const eventsWidth = s.width >= 160 ? historyWidth : 0;
  const tableWidth = s.width - (eventsWidth ? eventsWidth + gap : 0);
  const recent = recentRequests(s, recentHeight, tableWidth);
  bottom.add(recent.root);
  const events = eventsWidth ? panel(s, "最近事件", { width: eventsWidth, height: recentHeight }) : undefined;
  if (events) bottom.add(events);
  const eventLines = events ? text(s, events, Math.max(1, recentHeight - 2)) : undefined;
  let rows: RequestRow[] = [];
  const select = (index: number) => {
    pos.selected = Math.max(0, Math.min(index, rows.length - 1));
    pos.selectedId = pos.selected ? rows[pos.selected]?.id : undefined;
  };
  return {
    root, hints: s.width < 56 ? "Enter 详情  h/l 时间窗  PgUp/Dn"
      : s.width < 90 ? "h/l 时间窗  Enter 详情  PgUp/Dn 图区"
        : `h/l/r 时间窗  j/k 选择  Enter 详情${needsScroll ? "  PgUp/Dn 图区" : ""}`,
    destroy() {
      cards.destroy();
      for (const chart of charts) chart.destroy();
    },
    refresh() {
      const stats = s.db.sessionStats();
      cards.update(stats);
      snapshot?.update();
      const win = WINDOWS[pos.window]!, to = Date.now(), from = to - WINDOW_MS[win];
      const points = s.series.read(win, to);
      const range = timeBar(s.width - historyWidth, win, from, to);
      rangeBar.content = historyWidth ? new StyledText([...range.chunks, fg(p.cyan)("   历史趋势")]) : range;
      const report = s.db.report(to);
      summary.update(report.periods);
      for (const trend of trends) trend.update(report);
      if (eventLines) {
        const lines = s.state.events ?? [];
        eventLines.content = lines.slice(0, recentHeight - 2).map(line => clipDisplay(line, eventsWidth - 4)).join("\n") || "等待服务事件…";
      }
      const { gpu, host } = s.state;
      const limits = { watts: gpu.limitW, vramGiB: gpu.totalMiB == null ? undefined : gpu.totalMiB / 1024,
        ramGiB: host.totalMiB == null ? undefined : host.totalMiB / 1024,
        swapGiB: host.swapTotalMiB == null ? undefined : host.swapTotalMiB / 1024 };
      rows = s.db.list("all", undefined, recent.capacity);
      const selected = pos.selectedId ? rows.findIndex(r => r.id === pos.selectedId) : -1;
      select(selected < 0 ? pos.selected : selected);
      const row = rows[pos.selected];
      let marker: ChartMarker | undefined;
      if (row) {
        const end = row.ended;
        const dur = row.durationMs != null && row.durationMs > 0 ? row.durationMs : 0;
        marker = { start: end - dur, end };
      }
      for (const chart of charts) chart.update(points, from, to, limits, marker);
      recent.update(rows, pos.selected, padDisplayEnd(
        `最新 ${rows.length} / 共 ${report.periods[3].count} 条    本次 ${stats.count} 请求 · ${stats.done} 完成    曲线 ${win}`, tableWidth - 4));
    },
    key(name) {
      if (name === "left" || name === "h") pos.window = (pos.window + WINDOWS.length - 1) % WINDOWS.length;
      if (name === "right" || name === "l" || name === "r") pos.window = (pos.window + 1) % WINDOWS.length;
      if (name === "down" || name === "j") select(pos.selected + 1);
      if (name === "up" || name === "k") select(pos.selected - 1);
      if (name === "pageup" || name === "pagedown") viewport?.scrollBy(name === "pageup" ? -1 : 1, "viewport");
      if (name === "return" && rows[pos.selected]) s.detail(rows[pos.selected]!);
    },
  };
}
