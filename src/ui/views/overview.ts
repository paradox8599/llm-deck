import { ScrollBoxRenderable, StyledText, fg } from "@opentui/core";
import { WINDOWS, WINDOW_MS, type WindowName } from "../../store/timeseries";
import type { Metric, RequestRow } from "../../types";
import { BrailleChart, type ChartMarker } from "../components/braille-chart";
import { WIDE_HEADER } from "../components/header";
import { recentRequests } from "../components/recent-requests";
import { statusCards } from "../components/status-cards";
import { box, clock, padDisplayEnd, padDisplayStart, panel, text, type Screen, type View } from "../layout";
import { palette as p } from "../theme";

export interface OverviewState { window: number; selected: number }
const bright = fg(p.text), amber = fg(p.amber), muted = fg(p.muted);
const plots: [string, Metric, Metric?][] = [
  ["Decode 速度", "decode"], ["MTP 接受率", "mtp"], ["GPU 核心 / 带宽", "gpu", "bandwidth"],
  ["GPU 核心频率", "coreMHz"], ["GPU 功耗", "watts"], ["GPU 温度 / 风扇", "temp", "fan"],
  ["CPU 利用率", "cpu"], ["CPU 功耗", "cpuWatts"], ["RAM / Swap", "ramGiB", "swapGiB"],
];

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

export function overview(s: Screen, pos: OverviewState): View {
  const root = box(s, { width: s.width, height: s.height });
  const wide = s.width >= WIDE_HEADER;
  const columns = wide ? 3 : s.width >= 80 ? 2 : 1;
  const gap = 1, statusHeight = 17, plotHeight = 8;
  const topHeight = wide ? statusHeight : 3 * statusHeight + 2 * gap;
  const timeBarHeight = 1;
  const bandHeight = timeBarHeight + Math.ceil(plots.length / columns) * plotHeight;
  const contentHeight = topHeight + gap + bandHeight;
  const minRecentHeight = wide ? 9 : 7;
  // Preserve live requests when the status and chart area needs to scroll.
  const topInset = wide && s.height > contentHeight + gap + minRecentHeight ? 1 : 0;
  root.paddingTop = topInset;
  const room = s.height - topInset - gap;
  const recentHeight = Math.max(0, Math.min(room - 1, Math.max(minRecentHeight, room - contentHeight)));
  const content = box(s, { width: s.width, height: contentHeight, flexShrink: 0, gap });
  const needsScroll = contentHeight > room - recentHeight;
  let viewport: ScrollBoxRenderable | undefined;
  if (needsScroll) {
    viewport = new ScrollBoxRenderable(s.renderer, { flexGrow: 1, minHeight: 0, scrollY: true,
      scrollX: false, verticalScrollbarOptions: { visible: false } });
    viewport.add(content);
    root.add(viewport);
  } else root.add(content);

  const top = box(s, { flexDirection: wide ? "row" : "column", width: s.width, height: topHeight, gap, flexShrink: 0 });
  content.add(top);
  const available = s.width - 2 * gap;
  const inference = wide ? Math.round(available * 0.43) : s.width;
  const gpu = wide ? Math.round(available * 0.31) : s.width;
  const cards = statusCards(s, { inference, gpu, host: wide ? available - inference - gpu : s.width });
  for (const column of cards.columns) top.add(column);

  const band = box(s, { width: s.width, height: bandHeight, flexShrink: 0 });
  content.add(band);
  const rangeBar = text(s, band, timeBarHeight);
  const charts: BrailleChart[] = [];
  for (let first = 0; first < plots.length; first += columns) {
    const row = box(s, { flexDirection: "row", width: s.width, height: plotHeight, gap: 1, flexShrink: 0 });
    band.add(row);
    for (const [i, [title, a, b]] of plots.slice(first, first + columns).entries()) {
      const width = trackWidth(s.width, columns, i);
      const card = panel(s, title, { width, height: plotHeight });
      row.add(card);
      const chart = new BrailleChart(s.renderer, Math.max(1, width - 4), plotHeight - 2, a, b);
      card.add(chart);
      charts.push(chart);
    }
  }

  const recent = recentRequests(s, recentHeight);
  recent.root.marginTop = gap;
  root.add(recent.root);
  let rows: RequestRow[] = [];
  const select = (index: number) => { pos.selected = Math.max(0, Math.min(index, rows.length - 1)); };
  return {
    root, hints: `h/l/r 时间窗  j/k 选择  Enter 详情${needsScroll ? "  PgUp/Dn 图区" : ""}`,
    destroy() {
      cards.destroy();
      for (const chart of charts) chart.destroy();
    },
    refresh() {
      const stats = s.db.sessionStats();
      cards.update(stats);
      const win = WINDOWS[pos.window]!, to = Date.now(), from = to - WINDOW_MS[win];
      const points = s.series.read(win, to);
      rangeBar.content = timeBar(s.width, win, from, to);
      const { gpu, host } = s.state;
      const limits = { watts: gpu.limitW, ramGiB: host.totalMiB == null ? undefined : host.totalMiB / 1024,
        swapGiB: host.swapTotalMiB == null ? undefined : host.swapTotalMiB / 1024 };
      rows = s.db.list("all", undefined, recent.capacity);
      select(pos.selected);
      const row = rows[pos.selected];
      let marker: ChartMarker | undefined;
      if (row) {
        const end = row.ended;
        const dur = row.durationMs != null && row.durationMs > 0 ? row.durationMs : 0;
        marker = { start: end - dur, end };
      }
      for (const chart of charts) chart.update(points, from, to, limits, marker);
      recent.update(rows, pos.selected, padDisplayEnd(
        `最新 ${rows.length} / 共 ${s.db.count()} 条    本次 ${stats.count} 请求 · ${stats.done} 完成    曲线 ${win}`, s.width - 4));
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
