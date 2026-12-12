import { fg, StyledText } from "@opentui/core";
import { dayLabel, localDay } from "../../store/history";
import type { Metric } from "../../types";
import { BrailleChart } from "../components/braille-chart";
import { summaryTable } from "../components/summary";
import { box, clipDisplay, clock, panel, text, type Screen, type View } from "../layout";
import { palette as p } from "../theme";

export interface HistoryState { day?: number }
const plots: [string, Metric, Metric?][] = [
  ["GPU 核心 / 带宽", "gpu", "bandwidth"], ["GPU / CPU 功耗", "watts", "cpuWatts"],
  ["VRAM / KV", "vramGiB", "kvPct"], ["GPU 温度 / 风扇", "temp", "fan"],
  ["CPU 利用率", "cpu"], ["RAM / Swap", "ramGiB", "swapGiB"],
];

export function history(s: Screen, pos: HistoryState): View {
  const root = box(s, { width: s.width, height: s.height });
  const title = text(s, root);
  const totals = s.height >= 32 ? summaryTable(s, "综合运行统计", 4) : undefined;
  if (totals) root.add(totals.root);
  const free = s.height - 1 - (totals ? 7 : 0);
  const columns = s.width >= 140 ? 3 : s.width >= 76 ? 2 : 1;
  const chartRows = Math.max(0, Math.min(plots.length / columns, Math.floor((free - 6) / 5)));
  const height = chartRows ? Math.max(5, Math.min(13, Math.floor((free - 9) / chartRows))) : 0;
  const charts: BrailleChart[] = [];
  for (let y = 0; y < chartRows; y++) {
    const row = box(s, { width: s.width, height, flexDirection: "row", gap: 1, flexShrink: 0 });
    root.add(row);
    for (let x = 0; x < columns; x++) {
      const width = Math.floor((s.width - columns + 1 + x) / columns);
      const [name, a, b] = plots[y * columns + x];
      const card = panel(s, name, { width, height });
      const chart = new BrailleChart(s.renderer, Math.max(1, width - 4), height - 2, a, b);
      card.add(chart);
      row.add(card);
      charts.push(chart);
    }
  }
  const capacity = Math.max(1, free - chartRows * height - 3);
  const table = summaryTable(s, "每日统计", capacity, true);
  root.add(table.root);
  let first = 0, previous = "";
  return {
    root, hints: s.width >= 98 ? "j/k 日期  h/l 前后一天  PgUp/Dn 翻页  g 今日" : "j/k 日期  g 今日",
    refresh() {
      const now = Date.now(), today = localDay(now), day = pos.day ?? today;
      totals?.update(s.db.report(now).periods);
      const key = `${day}:${Math.floor(now / 60_000)}:${s.db.revision()}`;
      if (previous === key) return;
      previous = key;
      first = s.db.history.firstDay(now);
      const start = Math.min(today, localDay(day, capacity - 1));
      const dates = Array.from({ length: capacity }, (_, i) => localDay(start, -i)).filter(d => d >= first);
      table.update(dates.map(d => s.db.history.day(d)), dates.indexOf(day));
      const end = Math.min(now, localDay(day, 1)), points = s.db.history.points(day, end);
      const range = `00:00 — ${day === today ? clock(end).slice(0, 5) : "24:00"}`;
      const description = points.length ? "每分钟均值 · 空白为未采集时段" : "当天暂无硬件采样";
      const stamp = ` 历史趋势  ${dayLabel(day)}  `;
      title.content = new StyledText([fg(p.amber)(stamp),
        fg(p.muted)(clipDisplay(`${range}   ${description}`, s.width - Bun.stringWidth(stamp)))]);
      for (const chart of charts) chart.update(points, day, end);
    },
    key(name) {
      const today = localDay(Date.now());
      const delta = name === "left" || name === "h" || name === "down" || name === "j" ? -1
        : name === "right" || name === "l" || name === "up" || name === "k" ? 1
        : name === "pageup" ? capacity : name === "pagedown" ? -capacity : 0;
      if (name === "g") pos.day = undefined;
      else if (delta) {
        const date = Math.max(first, localDay(pos.day ?? today, delta));
        pos.day = date >= today ? undefined : date;
      }
    },
    destroy() { for (const chart of charts) chart.destroy(); },
  };
}
