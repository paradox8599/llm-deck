import { StyledText, TextRenderable, bold, fg, t, type TextChunk } from "@opentui/core";
import type { PowerController } from "../../power";
import type { Snapshot } from "../../types";
import { box, fmt, padDisplayEnd, text, type Screen } from "../layout";
import { palette as p } from "../theme";

/** Below this many columns the header takes two rows. */
export const WIDE_HEADER = 115;
/** Full tab labels fit on one row from here on. */
const FULL_LABELS_ONE_ROW = 140;
/** Two-row terminals still have room for the full tab labels above this. */
const FULL_LABELS_TWO_ROWS = 96;

const tabs = [
  { full: "状态大屏", short: "状态" },
  { full: "请求与统计", short: "请求" },
  { full: "缓存·进程·日志", short: "缓存" },
] as const;

const cyan = fg(p.cyan), amber = fg(p.amber), muted = fg(p.muted), error = fg(p.error);

interface Piece { raw: string; chunk: TextChunk }
interface Line { raw: string; content: StyledText }

const piece = (raw: string, chunk: TextChunk): Piece => ({ raw, chunk });

function join(pieces: Piece[], prefix = "", separator = " · "): Line {
  const chunks: TextChunk[] = [...t`${prefix}`.chunks];
  pieces.forEach((part, index) => {
    if (index) chunks.push(muted(separator));
    chunks.push(part.chunk);
  });
  return { raw: prefix + pieces.map((part) => part.raw).join(separator), content: new StyledText(chunks) };
}

function uptime(started: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, "0")).join(":");
}

/** Keep a value whole when possible and end it with a single-cell ellipsis. */
function shorten(value: string, width: number) {
  return width <= 0 ? "" : padDisplayEnd(value, width).trimEnd();
}

function leftCandidates(state: Snapshot, maxWidth: number) {
  const mode = state.mode?.trim() || state.service?.trim() || "—";
  const api = state.engine.online ? "API ●" : "API ○";
  const apiChunk = state.engine.online ? cyan(api) : error(api);
  const brand = piece("LLM DECK", bold(cyan("LLM DECK")));
  // A long mode must not evict the API state or the elapsed time.
  const modeText = shorten(mode, Math.max(4, maxWidth - 31));
  const withMode = piece(modeText, amber(modeText));
  const status = piece(api, apiChunk);
  const elapsed = uptime(state.started);
  const runtime = piece(elapsed, muted(elapsed));
  return [
    [brand, withMode, status, runtime],
    [brand, status, runtime],
    [brand, status],
    [status, runtime],
    [brand],
  ].map((pieces) => join(pieces, " "));
}

function brandFallback(maxWidth: number): Line {
  const brand = shorten("LLM DECK", Math.max(1, maxWidth - 1));
  return join([piece(brand, bold(cyan(brand)))], " ");
}

function navLine(tab: number, full: boolean): Line {
  const chunks: TextChunk[] = [];
  const labels = tabs.map((item, index) => {
    if (index) chunks.push(...t`${"   "}`.chunks);
    const active = index === tab - 1;
    const label = `[F${index + 1}]${full ? " " : ""}${full ? item.full : item.short}`;
    const text = `${active ? "▸" : " "}${label}`;
    chunks.push(active ? bold(amber(text)) : muted(text));
    return text;
  });
  return { raw: labels.join("   "), content: new StyledText(chunks) };
}

function metricLine(state: Snapshot, width: number): Line {
  const engine = state.engine;
  const model = engine.model ?? "无活跃模型";
  const phase = engine.phase?.toUpperCase() ?? "等待引擎";
  const prefill = phase.includes("PREFILL") || phase === "READING THE PROMPT";
  const value = prefill ? engine.prefill : engine.decode;
  const speed = `${fmt(value, 1)} tok/s`;
  const shortPhase = prefill ? "PRE" : phase.includes("DECODE") ? "DEC" : shorten(phase, 4);
  const compactSpeed = `${fmt(value, 0)} t/s`;
  const variants = [
    { pieces: [piece(phase, muted(phase)), piece(speed, amber(speed))], raw: `${phase}  ${speed}`, separator: "  " },
    { pieces: [piece(shortPhase, muted(shortPhase)), piece(compactSpeed, amber(compactSpeed))],
      raw: `${shortPhase} ${compactSpeed}`, separator: " " },
    { pieces: [piece(compactSpeed, amber(compactSpeed))], raw: compactSpeed, separator: " " },
  ];
  // The rate and phase outrank the model name, so drop detail only when the
  // suffix itself no longer fits. Whenever four cells remain, keep the model.
  const chosen = variants.find((item) => Bun.stringWidth(item.raw) <= width);
  if (!chosen) {
    const clamped = shorten(compactSpeed, width);
    return join([piece(clamped, amber(clamped))]);
  }
  const suffix = join(chosen.pieces, "", chosen.separator);
  const room = width - Bun.stringWidth(suffix.raw) - 2;
  if (room < 4) return suffix;
  const shown = shorten(model, room);
  return {
    raw: `${shown}  ${suffix.raw}`,
    content: new StyledText([cyan(shown), ...t`${"  "}`.chunks, ...suffix.content.chunks]),
  };
}

export interface HeaderView {
  root: ReturnType<typeof box>;
  /** Rows currently occupied by the header. */
  height: number;
  /** Rebuild the fields for `tab` and the current terminal width; returns the height. */
  update(tab: number): number;
}

/**
 * Shared top bar for every page. Wide terminals get one full-width row with
 * identity on the left, the active tab in the middle and live engine data on
 * the right; narrow terminals wrap the tabs onto a second row. Power status
 * uses a separate row so errors can be read without hiding engine data.
 */
export function header(s: Screen, initialTab: number, power?: PowerController): HeaderView {
  const root = box(s, { width: "100%", flexShrink: 0, height: 1 });
  const row = box(s, { flexDirection: "row", width: "100%", height: 1, flexShrink: 0 });
  const pair = box(s, { flexDirection: "column", width: "100%", height: 2, flexShrink: 0 });
  const pairRow = box(s, { flexDirection: "row", width: "100%", height: 1, flexShrink: 0 });
  root.add(row);
  root.add(pair);
  pair.add(pairRow);

  function cell(parent: ReturnType<typeof box>, width: number | `${number}%`, align: "left" | "center" | "right") {
    const el = new TextRenderable(s.renderer, {
      height: 1, width, flexShrink: 0, fg: p.text, wrapMode: "none",
      truncate: false, selectable: false, textAlign: align,
    });
    parent.add(el);
    return el;
  }

  const oneLeft = cell(row, 1, "left");
  const oneNav = cell(row, 1, "center");
  const oneRight = cell(row, 1, "right");
  const twoLeft = cell(pairRow, 1, "left");
  const twoRight = cell(pairRow, 1, "right");
  const twoNav = cell(pair, "100%", "center");
  const powerRow = power ? text(s, root) : undefined;

  let tab = initialTab;
  function update(nextTab: number) {
    tab = nextTab;
    const width = Math.max(1, s.width);
    const wide = width >= WIDE_HEADER;
    root.height = (wide ? 1 : 2) + (powerRow ? 1 : 0);
    row.visible = wide;
    pair.visible = !wide;

    // Below 140 the full labels would squeeze the live model/phase/rate, so
    // keep the shorter tab names there. Two-row layouts shorten them only when
    // the terminal is genuinely narrow.
    const labelsFull = wide ? width >= FULL_LABELS_ONE_ROW : width >= FULL_LABELS_TWO_ROWS;
    const nav = navLine(tab, labelsFull);

    if (wide) {
      const maxLeft = Math.max(8, width - Bun.stringWidth(nav.raw) - 22);
      const left = leftCandidates(s.state, maxLeft).find((line) => Bun.stringWidth(line.raw) <= maxLeft)
        ?? brandFallback(maxLeft);
      const leftBlock = Bun.stringWidth(left.raw) + 1;
      const maxRight = Math.max(1, width - leftBlock - Bun.stringWidth(nav.raw) - 2);
      const right = metricLine(s.state, maxRight);
      const rightWidth = Math.max(1, Math.min(Bun.stringWidth(right.raw), maxRight));
      const navWidth = Math.max(1, width - leftBlock - rightWidth);

      oneLeft.width = leftBlock;
      oneLeft.content = left.content;
      oneNav.width = navWidth;
      oneNav.content = nav.content;
      oneRight.width = rightWidth;
      oneRight.content = right.content;
    } else {
      // Keep roughly half the row for the live model, phase and rate.
      const maxLeft = Math.max(8, width - 30);
      const left = leftCandidates(s.state, maxLeft).find((line) => Bun.stringWidth(line.raw) <= maxLeft)
        ?? brandFallback(maxLeft);
      const leftBlock = Math.min(width - 1, Bun.stringWidth(left.raw) + 1);
      const rightWidth = width - leftBlock;

      twoLeft.width = leftBlock;
      twoLeft.content = left.content;
      twoRight.width = rightWidth;
      twoRight.content = metricLine(s.state, rightWidth).content;
      twoNav.content = nav.content;
    }
    if (power && powerRow) powerRow.content = powerLine(power, width);
    return root.height;
  }

  update(initialTab);
  return {
    root,
    get height() { return root.height; },
    update,
  };
}

function powerLine(power: PowerController, width: number) {
  const { active, pending, failure } = power.status;
  const key = pending ?? failure?.key ?? active ?? 1;
  const { name, gpuPowerW, cpuMaxMhz } = power.presets[key];
  const label = `档位 [${key}] ${name}`;
  const limits = [gpuPowerW === null ? "" : `${gpuPowerW}W`, cpuMaxMhz === null ? "" : `${cpuMaxMhz / 1000}G`]
    .filter(Boolean).join("/");
  if (pending !== undefined)
    return new StyledText([amber(shorten(` 切换中 · ${label}`, width))]);
  if (failure)
    return new StyledText([error(shorten(` ${failure.partial ? "部分生效" : "切换失败"} · [${key}] ${failure.message}${active ? ` · 当前 [${active}]` : ""}`, width))]);
  return new StyledText([cyan(shorten(` ${label}${limits ? ` ${limits}` : ""}`, width))]);
}
