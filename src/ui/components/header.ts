import { StyledText, bold, fg, t, type TextChunk } from "@opentui/core";
import type { PowerController, PowerKey } from "../../power";
import type { Snapshot } from "../../types";
import { dayLabel } from "../../store/history";
import { box, clipDisplay, clock, fmt, text, type Screen } from "../layout";
import { palette as p } from "../theme";

/** Below this many columns the header takes two rows. */
export const WIDE_HEADER = 115;
/** Full tab labels fit on one row from here on. */
const FULL_LABELS_ONE_ROW = 145;
/** Two-row terminals still have room for the full tab labels above this. */
const FULL_LABELS_TWO_ROWS = 80;

const tabs = [
  { full: "Dashboard", short: "总览" },
  { full: "历史统计", short: "历史" },
  { full: "请求记录", short: "请求" },
  { full: "系统日志", short: "系统" },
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

function leftCandidates(state: Snapshot, maxWidth: number) {
  const mode = state.mode?.trim() || state.service?.trim() || "—";
  const api = state.engine.online ? "API ●" : "API ○";
  const apiChunk = state.engine.online ? cyan(api) : error(api);
  const brand = piece("LLM DECK", bold(cyan("LLM DECK")));
  // A long mode must not evict the API state or the elapsed time.
  const modeText = clipDisplay(mode, Math.max(8, maxWidth - 31));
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
  const brand = clipDisplay("LLM DECK", maxWidth - 1);
  return join([piece(brand, bold(cyan(brand)))], " ");
}

function navLine(tab: number, mode: "full" | "short" | "keys"): Line {
  const chunks: TextChunk[] = [];
  const gap = mode === "full" ? "   " : "";
  const labels = tabs.map((item, index) => {
    if (index && gap) chunks.push(...t`${gap}`.chunks);
    const active = index === tab - 1;
    const name = mode === "full" ? ` ${item.full}` : mode === "short" ? item.short : "";
    const label = `[F${index + 1}]${name}`;
    const text = `${active ? "▸" : " "}${label}`;
    chunks.push(active ? bold(amber(text)) : muted(text));
    return text;
  });
  return { raw: labels.join(gap), content: new StyledText(chunks) };
}

function metricLine(state: Snapshot, width: number): Line {
  const engine = state.engine;
  const model = engine.model ?? "无活跃模型";
  const phase = engine.phase?.toUpperCase() ?? "等待引擎";
  const prefill = phase.includes("PREFILL") || phase === "READING THE PROMPT";
  const value = prefill ? engine.prefill : engine.decode;
  const speed = `${fmt(value, 1)} tok/s`;
  const shortPhase = prefill ? "PRE" : phase.includes("DECODE") ? "DEC" : clipDisplay(phase, 4);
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
    const clamped = clipDisplay(compactSpeed, width);
    return join([piece(clamped, amber(clamped))]);
  }
  const suffix = join(chosen.pieces, "", chosen.separator);
  const room = width - Bun.stringWidth(suffix.raw) - 2;
  if (room < 4) return suffix;
  const shown = clipDisplay(model, room);
  return {
    raw: `${shown}  ${suffix.raw}`,
    content: new StyledText([cyan(shown), ...t`${"  "}`.chunks, ...suffix.content.chunks]),
  };
}

export interface HeaderView {
  root: ReturnType<typeof box>;
  /** Rebuild the fields for `tab` and the current terminal width; returns the height. */
  update(tab: number): number;
  destroy(): void;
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
    return text(s, parent, 1, p.text, { width, textAlign: align });
  }

  const oneLeft = cell(row, 1, "left");
  const oneNav = cell(row, 1, "center");
  const oneRight = cell(row, 1, "right");
  const twoLeft = cell(pairRow, 1, "left");
  const twoRight = cell(pairRow, 1, "right");
  const twoNav = cell(pair, "100%", "center");
  const powerRow = power ? text(s, root) : undefined;
  let powerTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingSince: number | undefined;
  let shown: { key: PowerKey; since: number } | undefined;

  function updatePower() {
    if (!power || !powerRow) return;
    clearTimeout(powerTimer);
    const { pending } = power.status;
    const now = Date.now();
    let delay = 0;
    if (pending !== undefined) {
      pendingSince ??= now;
      delay = 300 - (now - pendingSince);
      if (shown || delay <= 0) {
        shown = { key: pending, since: shown?.since ?? now };
        delay = 0;
      }
    } else {
      pendingSince = undefined;
      if (shown) {
        delay = 400 - (now - shown.since);
        if (delay <= 0) shown = undefined;
      }
    }
    powerRow.content = powerLine(power, s, shown?.key);
    if (delay > 0) powerTimer = setTimeout(updatePower, delay);
  }

  let tab = initialTab;
  function update(nextTab: number) {
    tab = nextTab;
    const width = Math.max(1, s.width);
    const wide = width >= WIDE_HEADER;
    const height = (wide ? 1 : 2) + (powerRow ? 1 : 0);
    root.height = height;
    row.visible = wide;
    pair.visible = !wide;

    const labelsFull = wide ? width >= FULL_LABELS_ONE_ROW : width >= FULL_LABELS_TWO_ROWS;
    const nav = navLine(tab, labelsFull ? "full" : width >= 36 ? "short" : "keys");

    if (wide) {
      const maxLeft = Math.max(8, width - Bun.stringWidth(nav.raw) - 36);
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
      const maxLeft = Math.min(width - 1, Math.max(18, width - 30));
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
    updatePower();
    return height;
  }

  update(initialTab);
  return {
    root,
    update,
    destroy() { clearTimeout(powerTimer); },
  };
}

function powerLine(power: PowerController, s: Screen, pending?: PowerKey) {
  const { width, state } = s;
  const { active, failure } = power.status;
  const key = pending ?? failure?.key ?? active;
  if (key === undefined) return new StyledText([muted(clipDisplay(" 当前档位未确认", width))]);
  const { name, gpuPowerW, cpuMaxMhz } = power.presets[key];
  const label = `档位 [${key}] ${name}`;
  const limits = [gpuPowerW === null ? "" : `${gpuPowerW}W`, cpuMaxMhz === null ? "" : `${cpuMaxMhz / 1000}G`]
    .filter(Boolean).join("/");
  if (pending !== undefined)
    return new StyledText([amber(clipDisplay(` 切换中 · ${label}`, width))]);
  if (failure) {
    const retry = ` · 按 ${key} 重试`;
    const prefix = ` ${failure.partial ? "部分生效" : "切换失败"} · [${key}]`;
    const detail = `${prefix} ${failure.message}${active ? ` · 当前 [${active}]` : ""}`;
    return new StyledText([error(width < Bun.stringWidth(prefix + retry) + 3
      ? clipDisplay(prefix + retry, width) : clipDisplay(detail, width - Bun.stringWidth(retry)) + retry)]);
  }
  const short = ` ${label}${limits ? ` ${limits}` : ""}`;
  const now = Date.now();
  const time = `${dayLabel(now)} ${clock(now)} `;
  const info = `${state.engine.backend ?? ""}  ${state.service}  隧道 ${state.tunnel ?? "—"}    ${time}`;
  const presets = ([1, 2, 3, 4] as const).map(k => {
    const title = `[${k}] ${power.presets[k].name}${k === key && limits ? ` ${limits}` : ""}    `;
    return piece(title, k === key ? bold(cyan(title)) : muted(title));
  });
  const names = join(presets, " 功耗档位  ", "");
  const showAll = width >= 140 && Bun.stringWidth(names.raw + time) + 2 <= width;
  const left = showAll ? names : { raw: short, content: new StyledText([cyan(clipDisplay(short, width))]) };
  const room = width - Bun.stringWidth(left.raw);
  const right = Bun.stringWidth(info) + 2 <= room ? info : time;
  return room < Bun.stringWidth(right) + 2 ? left.content : new StyledText([
    ...left.content.chunks, muted(" ".repeat(room - Bun.stringWidth(right)) + right),
  ]);
}
