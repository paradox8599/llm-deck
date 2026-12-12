import type { BoxRenderable } from "@opentui/core";
import { stageTime } from "../../store/db";
import { dayLabel } from "../../store/history";
import type { RequestRow } from "../../types";
import { clipDisplay, clock, col, fmt, rate, text, type Screen } from "../layout";
import { palette as p } from "../theme";

const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`;

function stage(r: RequestRow, name: "prefill" | "decode") {
  if (r.status === "Error" || (r.http ?? 0) >= 400) return "— / —";
  const ms = stageTime(r, name);
  const measured = name === "prefill" ? r.prefillMs : r.decodeMs;
  const time = ms == null ? "—" : `${measured == null ? "≈" : ""}${seconds(ms)}`;
  return `${time} / ${fmt(r[name], 1)}`;
}

/** One column of a text table: header title, responsive thresholds and cell. */
export interface Column<T> {
  title: string;
  /** Minimum rendered width in terminal cells. */
  min: number;
  /** Terminal width at or above which the column is shown. */
  from: number;
  /** Share of any width left after the minimums are satisfied. */
  weight: number;
  cell: (row: T) => string;
}

/** Fit responsive columns within their region and share spare cells by weight. */
export function tableFormat<T>(width: number, terminalWidth: number, columns: Column<T>[]) {
  const visible: Column<T>[] = [];
  let base = 0;
  for (const column of columns) {
    if (terminalWidth < column.from) continue;
    const next = column.min + (visible.length ? 1 : 0);
    if (base + next > width) continue;
    visible.push(column);
    base += next;
  }
  const extra = Math.max(0, width - base);
  const weights = visible.reduce((n, c) => n + c.weight, 0) || 1;
  let consumed = 0;
  const sizes = visible.map((c) => {
    const start = Math.floor((extra * consumed) / weights);
    consumed += c.weight;
    return c.min + Math.floor((extra * consumed) / weights) - start;
  });
  return (row?: T) => visible.map((c, i) => col(row === undefined ? c.title : c.cell(row), sizes[i]!)).join(" ");
}

const columns: Column<RequestRow>[] = [
  { title: "时间", min: 8, from: 0, weight: 1, cell: (r) => clock(r.ended) },
  { title: "状态", min: 7, from: 0, weight: 1, cell: (r) => r.status },
  { title: "模型", min: 8, from: 32, weight: 4, cell: (r) => r.model },
  { title: "输入 (缓存%)", min: 12, from: 70, weight: 2, cell: (r) =>
    `${fmt(r.input)} (${rate(r.input != null && r.input > 0 && r.cached != null ? r.cached / r.input : undefined)})` },
  { title: "输出", min: 6, from: 54, weight: 1, cell: (r) => fmt(r.output) },
  { title: "Prefill · s / tok/s", min: 19, from: 115, weight: 2, cell: (r) => stage(r, "prefill") },
  { title: "Decode · s / tok/s", min: 18, from: 94, weight: 2, cell: (r) => stage(r, "decode") },
  { title: "MTP", min: 4, from: 115, weight: 1, cell: (r) => rate(r.mtp) },
  { title: "总耗时", min: 7, from: 46, weight: 0, cell: (r) => r.durationMs == null ? "—" : seconds(r.durationMs) },
];

/**
 * Full-width request table shared by the overview "最近请求" panel and the
 * request-history view. Renders a column header followed by `count` fixed
 * rows; the selected row is highlighted across the panel width and rows with
 * no record are left blank (no placeholder dash).
 */
export function requestTable(s: Screen, parent: BoxRenderable, count: number, width = s.width, dates = false) {
  const header = text(s, parent, 1, p.muted);
  const lines = Array.from({ length: count }, () => text(s, parent));
  const fields = dates && width >= 115 ? [
    { ...columns[0], min: 14, cell: (r: RequestRow) => `${dayLabel(r.ended).slice(5)} ${clock(r.ended)}` },
    ...columns.slice(1),
  ] : columns;
  const line = tableFormat(width - 6, width, fields); // borders, padding, selection marker
  return {
    /** `visible` caps how many of the reserved rows are shown, so a caller
     * whose table height shrinks (e.g. a taller stats card above it) collapses
     * the extra rows instead of overflowing the panel's bottom border. */
    update(rows: RequestRow[], selected: number, empty: string, visible: number = count) {
      header.content = rows.length ? `  ${line()}` : clipDisplay(empty, s.width - 4);
      lines.forEach((el, i) => {
        if (i >= visible) { el.height = 0; el.content = ""; return; }
        el.height = 1;
        const r = rows[i], active = !!r && i === selected;
        el.bg = active ? p.active : p.panel;
        el.fg = r?.status === "Error" || (r?.http ?? 0) >= 400 ? p.error : active ? p.amber : p.text;
        el.content = r ? `${active ? "▸ " : "  "}${line(r)}` : "";
      });
    },
  };
}
