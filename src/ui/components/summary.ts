import { fg, StyledText } from "@opentui/core";
import type { Report, Summary } from "../../store/history";
import { clipDisplay, clock, fmt, padDisplayStart, panel, rate, text, type Screen } from "../layout";
import { palette as p } from "../theme";
import { tableFormat } from "./request-table";

const amount = (n: number | null) => n == null ? "—" : n >= 1e9 ? `${fmt(n / 1e9, 2)}G`
  : n >= 1e6 ? `${fmt(n / 1e6, 2)}M` : n >= 10000 ? `${fmt(n / 1000, 1)}k` : fmt(n);
const duration = (ms: number) => ms >= 3_600_000 ? `${fmt(ms / 3_600_000, 1)}h` : `${Math.floor(ms / 60_000)}m`;
const energy = (wh: number | null) => wh == null ? "—" : wh >= 1000 ? `${fmt(wh / 1000, 2)} kWh` : `${fmt(wh, 1)} Wh`;
const totalWh = (row: Report["energy"][number]) =>
  row.cpuWh != null && row.gpuWh != null ? row.cpuWh + row.gpuWh : null;

/** Identical columns let the user compare a selected day against the period summaries. */
export function summaryTable(s: Screen, title: string, capacity: number, daily = false) {
  const root = panel(s, title, { width: s.width, height: capacity + 3 });
  const line = tableFormat<Summary>(s.width - 4, s.width, [
    { title: daily ? "日期" : "时段", min: daily ? 10 : 6, from: 0, weight: 1, cell: v => v.label },
    { title: "请求", min: 6, from: 0, weight: 1, cell: v => amount(v.count) },
    { title: "完成率", min: 6, from: 48, weight: 1, cell: v => rate(v.count ? v.done / v.count : null) },
    { title: "输入", min: 7, from: 56, weight: 1, cell: v => amount(v.input) },
    { title: "输出", min: 7, from: 32, weight: 1, cell: v => amount(v.output) },
    { title: "缓存率", min: 6, from: 76, weight: 1, cell: v => rate(v.cacheRate) },
    { title: "Prefill t/s", min: 11, from: 114, weight: 1, cell: v => fmt(v.prefill, 1) },
    { title: "Decode t/s", min: 10, from: 66, weight: 1, cell: v => fmt(v.decode, 1) },
    { title: "MTP", min: 5, from: 102, weight: 1, cell: v => rate(v.mtp) },
    { title: "监控时长", min: 8, from: 130, weight: 1, cell: v => v.monitored ? duration(v.monitored) : "—" },
    { title: "推理时长", min: 8, from: 146, weight: 1, cell: v => v.observed ? duration(v.busy) : "—" },
    { title: "忙碌率", min: 6, from: 86, weight: 1, cell: v => rate(v.observed ? v.busy / v.observed : null) },
    { title: "GPU 能耗", min: 10, from: 160, weight: 1, cell: v => energy(v.gpuWh) },
    { title: "CPU 能耗", min: 10, from: 175, weight: 1, cell: v => energy(v.cpuWh) },
    { title: "合计能耗", min: 10, from: 46, weight: 1, cell: v => energy(totalWh(v)) },
  ]);
  text(s, root, 1, p.muted).content = line();
  const lines = Array.from({ length: capacity }, () => text(s, root));
  return { root, update(rows: Summary[], selected = 0) {
    lines.forEach((node, i) => {
      node.fg = i === selected ? p.cyan : p.text;
      node.bg = daily && i === selected ? p.active : p.panel;
      node.content = rows[i] ? line(rows[i]) : "";
    });
  } };
}

/** Hourly and daily columns stay on fixed time scales, independent of the live charts. */
export function trendCard(s: Screen, width: number, height: number, index: number) {
  const root = panel(s, ["近24h 请求量", "近24h Token 用量", "近7天能耗"][index], { width, height });
  const w = width - 4, rows = height - 4;
  const legend = text(s, root);
  const bars = text(s, root, rows, index === 1 ? p.cyan : p.amber);
  const axis = text(s, root, 1, p.muted);
  return { root, update({ hours, energy: days, from }: Report) {
    let values: (number | null)[], label: string;
    let left = clock(from).slice(0, 5), right = "每小时 · 现在";
    if (index === 0) {
      values = hours.map(h => h.count);
      label = `共 ${hours.reduce((n, h) => n + h.count, 0)} 次`;
    } else if (index === 1) {
      const sum = (key: "input" | "output") => hours.reduce<number | null>((n, h) =>
        h[key] == null ? n : (n ?? 0) + h[key], null);
      values = hours.map(h => h.input == null && h.output == null ? null : (h.input ?? 0) + (h.output ?? 0));
      label = `输入 ${amount(sum("input"))}  输出 ${amount(sum("output"))}`;
    } else {
      const gpuOnly = days.every(d => d.cpuWh == null) && days.some(d => d.gpuWh != null);
      values = days.map(d => gpuOnly ? d.gpuWh : totalWh(d));
      const total = values.reduce<number | null>((n, v) => v == null ? n : (n ?? 0) + v, null);
      label = `${gpuOnly ? "仅 GPU" : "GPU + CPU"}  ${energy(total)}`;
      left = "6 天前";
      right = "今日";
    }
    const peak = Math.max(0, ...values.map(n => n ?? 0));
    const peakText = `峰 ${index === 2 ? energy(peak) : amount(peak)}`;
    legend.content = new StyledText([fg(p.text)(clipDisplay(label, w)),
      fg(p.muted)(peak && Bun.stringWidth(label + peakText) + 2 <= w ? padDisplayStart(peakText, w - Bun.stringWidth(label)) : "")]);
    const lines = Array.from({ length: rows }, (_, y) => values.map((value, i) => {
      const span = Math.floor((i + 1) * w / values.length) - Math.floor(i * w / values.length);
      if (span < 1) return "";
      const fill = value && peak ? Math.max(1, Math.round(value / peak * rows * 8)) - (rows - y - 1) * 8 : 0;
      const char = " ▁▂▃▄▅▆▇█"[Math.max(0, Math.min(8, fill))];
      return char.repeat(span > 1 ? span - 1 : 1) + (span > 1 ? " " : "");
    }).join(""));
    bars.content = !values.some(v => v != null) ? "暂无采样" : !peak ? "暂无用量" : lines.join("\n");
    axis.content = left + padDisplayStart(right, w - Bun.stringWidth(left));
  } };
}
