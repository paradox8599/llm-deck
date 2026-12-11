import { BoxRenderable, ScrollBoxRenderable, TextRenderable, type BoxOptions, type CliRenderer, type TextOptions } from "@opentui/core";
import type { RequestRow, Snapshot } from "../types";
import type { RequestStore } from "../store/db";
import type { TimeSeries } from "../store/timeseries";
import { palette as p } from "./theme";

export interface Screen {
  renderer: CliRenderer; state: Snapshot; db: RequestStore; series: TimeSeries;
  width: number; height: number;
  detail(row: RequestRow): void;
  notice(text: string, error?: boolean): void;
  exportCsv(content: string): string;
}
export interface View { root: BoxRenderable; refresh(): void; key(name: string): void; hints: string; destroy?: () => void }
export function box(s: Screen, options: BoxOptions = {}) {
  return new BoxRenderable(s.renderer, { flexDirection: "column", overflow: "hidden", ...options });
}
export function panel(s: Screen, title: string, options: BoxOptions = {}) {
  return box(s, { title: ` ${title} `, titleColor: p.amber, border: true, borderColor: p.rule,
    backgroundColor: p.panel, paddingX: 1, flexShrink: 0, ...options });
}
export function text(s: Screen, parent: BoxRenderable, height: number | "auto" = 1, color: string = p.text, options: TextOptions = {}) {
  const el = new TextRenderable(s.renderer, { height, width: "100%", flexShrink: 0,
    fg: color, wrapMode: "none", truncate: false, selectable: false, ...options });
  parent.add(el);
  return el;
}
export function scrollPane(s: Screen, parent: BoxRenderable) {
  const el = new ScrollBoxRenderable(s.renderer, { flexGrow: 1, minHeight: 0, scrollX: false,
    scrollY: true, verticalScrollbarOptions: { visible: false } });
  parent.add(el);
  return el;
}
export const fmt = (n: number | null | undefined, digits = 0) => n == null ? "—" : n.toFixed(digits);
export const rate = (n: number | null | undefined) => n == null ? "—" : `${fmt(n * 100)}%`;
export const gib = (mib?: number | null) => fmt(mib == null ? undefined : mib / 1024, 1);
export const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 8);
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function fitDisplay(value: string, width: number) {
  if (width <= 0) return { value: "", cells: 0 };
  const clean = value.replace(/[\x00-\x1f\x7f]/g, " ");
  const cells = Bun.stringWidth(clean);
  if (cells <= width) return { value: clean, cells };
  let out = "", used = 0;
  for (const { segment } of graphemes.segment(clean)) {
    const w = Bun.stringWidth(segment);
    if (used + w >= width) break;
    used += w;
    out += segment;
  }
  return { value: out + "…", cells: used + 1 };
}
export function clipDisplay(value: string, width: number) {
  return fitDisplay(value, width).value.trimEnd();
}
export function padDisplayEnd(value: string, width: number) {
  const fit = fitDisplay(value, width);
  return fit.value + " ".repeat(Math.max(0, width - fit.cells));
}
export function padDisplayStart(value: string, width: number) {
  const fit = fitDisplay(value, width);
  return " ".repeat(Math.max(0, width - fit.cells)) + fit.value;
}
export const col = padDisplayEnd;
