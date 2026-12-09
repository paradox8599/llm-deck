import { ScrollBoxRenderable } from "@opentui/core";
import { WINDOWS, type WindowName } from "../../store/timeseries";
import type { Metric, RequestRow } from "../../types";
import { BrailleChart } from "../components/braille-chart";
import { WIDE_HEADER } from "../components/header";
import { recentRequests } from "../components/recent-requests";
import { statusCards } from "../components/status-cards";
import { box, padDisplayEnd, panel, type Screen, type View } from "../layout";

export interface OverviewState { window: number; selected: number }
const durations: Record<WindowName, number> = { "15s": 15, "1m": 60, "5m": 300,
  "15m": 900, "1h": 3600, "6h": 21600, "24h": 86400 };
const plots: [string, Metric, Metric?][] = [
  ["Decode 速度", "decode"], ["MTP 接受率", "mtp"], ["GPU 核心 / 带宽", "gpu", "bandwidth"],
  ["GPU 核心频率", "coreMHz"], ["GPU 功耗", "watts"], ["GPU 温度 / 风扇", "temp", "fan"],
  ["CPU 利用率", "cpu"], ["CPU 功耗", "cpuWatts"], ["RAM / Swap", "ramGiB", "swapGiB"],
];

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
  const plotBand = Math.ceil(plots.length / columns) * plotHeight;
  const contentHeight = topHeight + gap + plotBand;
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

  const band = box(s, { width: s.width, flexShrink: 0 });
  content.add(band);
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
    root, hints: `← → / r 时间窗   ↑ ↓ 选择   Enter 详情   ${needsScroll ? "PgUp/Dn 图区   " : ""}2 全部`,
    refresh() {
      const stats = s.db.sessionStats();
      cards.update(stats);
      const now = Date.now(), win = WINDOWS[pos.window]!, points = s.series.read(win, now);
      const { gpu, host } = s.state;
      const limits = { watts: gpu.limitW, ramGiB: host.totalMiB == null ? undefined : host.totalMiB / 1024,
        swapGiB: host.swapTotalMiB == null ? undefined : host.swapTotalMiB / 1024 };
      for (const chart of charts) chart.update(points, now - durations[win] * 1000, now, limits);
      rows = s.db.list("all", undefined, recent.capacity);
      select(pos.selected);
      recent.update(rows, pos.selected, padDisplayEnd(
        `最新 ${rows.length} / 共 ${s.db.count()} 条    本次 ${stats.count} 请求 · ${stats.done} 完成    曲线 ${win}`, s.width - 4));
    },
    key(name) {
      if (name === "left" || name === "right" || name === "r")
        pos.window = (pos.window + (name === "left" ? -1 : 1) + WINDOWS.length) % WINDOWS.length;
      if (name === "down" || name === "j") select(pos.selected + 1);
      if (name === "up" || name === "k") select(pos.selected - 1);
      if (name === "pageup" || name === "pagedown") viewport?.scrollBy(name === "pageup" ? -1 : 1, "viewport");
      if (name === "return" && rows[pos.selected]) s.detail(rows[pos.selected]!);
    },
  };
}
