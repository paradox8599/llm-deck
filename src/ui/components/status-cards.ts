import { bg, bold, fg, t, StyledText } from "@opentui/core";
import { parseThrottleMask, THROTTLE_BOARD_LIMIT, THROTTLE_KNOWN_MASK, THROTTLE_LIMIT_MASK, THROTTLE_RELIABILITY } from "../../collectors/gpu";
import type { SessionStats } from "../../store/db";
import type { Snapshot } from "../../types";
import { box, fmt, gib, padDisplayEnd, padDisplayStart, panel, rate, text, type Screen } from "../layout";
import { ANIMATION_FRAME_MS, motionEnabled, NumberAnimator } from "../number-animator";
import { palette as p } from "../theme";

type Line = string | StyledText;
type MeterRatio = (key: string, ratio?: number) => number | undefined;
const blocks = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"] as const;
const amber = fg(p.amber), cyan = fg(p.cyan), muted = fg(p.muted), track = fg(p.rule), bright = fg(p.text);
const fraction = (n?: number, total?: number) => n != null && total != null && total > 0
  ? Math.max(0, Math.min(1, n / total)) : undefined;
const diff = (a?: number, b?: number) => a != null && b != null ? a - b : undefined;
const seconds = (ms?: number | null) => ms == null ? "—" : `${fmt(ms / 1000, 2)}s`;
const energy = (wh?: number) => wh == null ? "—" : `${fmt(wh, 2)} Wh`;

function keyValue(width: number, label: string, value: string, color = bright) {
  const labelCells = Math.min(Bun.stringWidth(label), Math.max(0, width - 2));
  const gap = labelCells > 0 ? " " : "";
  return t`${muted(padDisplayEnd(label, labelCells))}${gap}${color(padDisplayStart(value, width - labelCells - gap.length))}`;
}

// Keep the readout's right edge fixed, even when the whole track is inactive.
function meter(width: number, labelWidth: number, readoutWidth: number, label: string, value: string,
  ratio?: number, color = cyan): Line {
  const labelCells = Math.min(labelWidth, Math.max(0, width - 3));
  const readoutCells = Math.max(0, Math.min(Math.max(readoutWidth, Bun.stringWidth(value)), width - labelCells - 2));
  const extent = Math.max(0, width - labelCells - readoutCells - 2);
  const steps = Math.round(extent * 8 * Math.max(0, Math.min(1, ratio ?? 0)));
  const full = Math.floor(steps / 8);
  const remainder = steps % 8;
  const filled = blocks[8].repeat(full) + blocks[remainder]!;
  const empty = "┄".repeat(Math.max(0, extent - filled.length));
  const readout = ratio === undefined ? muted : color;
  return t`${muted(padDisplayEnd(label, labelCells))} ${color(filled)}${track(empty)} ${readout(padDisplayStart(value, readoutCells))}`;
}

function grid(width: number, k1: string, a: string, k2: string, b: string) {
  const left = Math.ceil((width - 3) / 2);
  return new StyledText([
    ...keyValue(left, k1, a).chunks, track(" │ "), ...keyValue(width - left - 3, k2, b).chunks,
  ]);
}

const reasons: [number, string][] = [
  [1, "空闲"], [2, "应用时钟"], [4, "功率墙"], [8, "硬件降频"], [16, "同步加速"],
  [32, "软件温控"], [64, "硬件温控"], [128, "外部电源制动"], [256, "显示时钟"],
  [THROTTLE_BOARD_LIMIT, "板级限制"], [THROTTLE_RELIABILITY, "可靠性限制"],
];
function throttle(raw: string | undefined, mask: number | undefined, width: number) {
  if (!raw) return "未上报";
  if (mask === undefined) return `未知标志 (${raw})`;
  const hex = `0x${mask.toString(16).padStart(4, "0")}`;
  if (mask === 0) return `正常 (${hex})`;
  const labels = reasons.filter(([bit]) => mask & bit).map(([, label]) => label);
  const hasUnknown = (mask & THROTTLE_KNOWN_MASK) !== mask;
  if (hasUnknown) labels.push("未知标志");
  const full = `${labels.join("+")} (${hex})`;
  return Bun.stringWidth(full) <= width ? full : `${hasUnknown ? "未知标志" : "受限"} (${hex})`;
}

function gpuLines({ gpu: g }: Snapshot, w: number, animate: MeterRatio): Line[] {
  const kv = (key: string, value: string, color?: typeof cyan) => keyValue(w, key, value, color);
  const bar = (key: string, label: string, value: string, ratio?: number, color = cyan) =>
    meter(w, 8, 16, label, value, animate(key, ratio), color);
  const mask = parseThrottleMask(g.throttleMask);
  const flags = mask ?? 0;
  const throttleColor = (flags & THROTTLE_LIMIT_MASK) !== 0 ? fg(p.error)
    : (flags & THROTTLE_BOARD_LIMIT) !== 0 ? amber : undefined;
  return [
    t`${bold(padDisplayEnd(g.name ?? "未检测到 NVIDIA GPU", w))}`,
    bar("gpu.util", "核心利用", `${fmt(g.util)}%`, fraction(g.util, 100), amber),
    bar("gpu.bandwidth", "显存带宽", `${fmt(g.bandwidth)}%`, fraction(g.bandwidth, 100)),
    bar("gpu.vram", "VRAM", `${gib(g.usedMiB)} / ${gib(g.totalMiB)} GiB`, fraction(g.usedMiB, g.totalMiB)),
    kv("显存剩余", `${gib(diff(g.totalMiB, g.usedMiB))} GiB`), "",
    bar("gpu.temp", "温度", `${fmt(g.temp)}°C`, fraction(g.temp, 95), amber),
    kv("峰值 / 风扇", `${fmt(g.peakTemp)}°C / ${fmt(g.fan)}%`),
    bar("gpu.watts", "功耗", `${fmt(g.watts)} / ${fmt(g.limitW)} W`, fraction(g.watts, g.limitW), amber),
    kv("累计能耗", energy(g.wh)), "",
    kv("核心 / 显存", `${fmt(g.coreMHz)} / ${fmt(g.memMHz)} MHz`),
    kv("PCIe 链路", g.pcie ?? "—"),
    kv("限频状态", throttle(g.throttleMask, mask, w - 9), throttleColor),
    kv("撞墙占比", `${fmt(g.limitedPct, 1)}%`),
  ];
}

function engineLines({ engine: e, service }: Snapshot, w: number, animate: MeterRatio): Line[] {
  const v = e.task ?? {};
  const reported = e.phase?.toUpperCase();
  const phase = reported === "STARTING" || (!reported && service === "启动中") ? "LOADING"
    : reported ?? (e.online ? (e.model ? "阶段未知" : "IDLE") : "离线");
  const idle = phase === "IDLE" || !e.online;
  const color = phase === "DECODE" || phase === "ANSWERING" ? p.cyan
    : phase === "离线" ? p.error : phase === "IDLE" ? p.muted : p.amber;
  const compact = w < 59;
  const elapsed = `${compact ? "" : "已运行 "}${seconds(idle ? undefined : v.elapsedMs)}`;
  const api = `API ${e.online ? "●" : "○"}`;
  const engineApi = e.backend == null ? api : `${e.backend} · ${api}`;
  const phaseWidth = Bun.stringWidth(phase);
  const model = e.model ?? "暂无活跃模型";
  // Drop optional metadata before clipping the phase. Budget the separators
  // with their fields so that a missing field doesn't leave an extra gap.
  const modelReserve = Math.min(8, Bun.stringWidth(model));
  const [meta, time] = [
    [` ${engineApi} `, ` ${elapsed}`], [` ${api} `, ` ${elapsed}`], [` ${api} `, ""],
  ].find(([meta, time]) => modelReserve + Bun.stringWidth(meta + time) + phaseWidth + 2 <= w) ?? ["", ""];
  const room = Math.max(0, w - Bun.stringWidth(meta + time));
  const modelWidth = Math.max(Math.min(modelReserve, Math.floor(room / 2)), room - phaseWidth - 2);
  const badgeWidth = room - modelWidth;
  const badge = badgeWidth > 2 ? ` ${padDisplayEnd(phase, badgeWidth - 2)} ` : padDisplayEnd(phase, badgeWidth);
  const headline = t`${bold(padDisplayEnd(model, modelWidth))}${muted(meta)}${bold(bg(color)(fg(p.bg)(badge)))}${time}`;
  const bar = (key: string, label: string, done?: number, total?: number, color = cyan, active = !idle) => {
    return meter(w, 7, compact ? 18 : 21, label, active ? `${fmt(done)} / ${fmt(total)} tok` : "— / — tok",
      animate(key, active ? fraction(done, total) : undefined), color);
  };
  const row = (k1: string, a: string, k2: string, b: string) => grid(w, k1, a, k2, b);
  const mtp = rate(idle ? undefined : e.mtp);
  const resident = v.kvUsed == null && v.kvResident != null && v.kvResident > 0;
  if (resident) animate("engine.kv", undefined);
  return [
    headline, bar("engine.input", "Input", v.prefilled, v.input, amber), bar("engine.cached", "Cached", v.cached, v.input),
    bar("engine.output", "Output", v.output, v.outputLimit, amber),
    resident
      ? keyValue(w, "KV 驻留", `${fmt(v.kvResident)} 位置/层`)
      : bar("engine.kv", "KV 驻留", v.kvUsed, v.kvTotal, cyan, e.online && v.kvUsed != null && v.kvTotal != null),
    row("Prefill", `${fmt(e.prefill, 1)} t/s`, "槽位", `${fmt(v.slots)} / ${fmt(v.slotsTotal)}`),
    row("Decode", `${fmt(e.decode, 1)} t/s`, "排队", fmt(v.queued)),
    row("MTP", compact || idle ? mtp : `${mtp} · ${fmt(v.accepted)}/${fmt(v.drafted)}`, "上下文", `${fmt(v.context)} tok`),
  ];
}

function count(n: number | null, compact: boolean) {
  if (compact && n != null && n >= 1_000) {
    if (n >= 999_950) return `${fmt(n / 1e6, n >= 1e8 ? 0 : 1)}M`;
    return `${fmt(n / 1e3, 1)}k`;
  }
  return fmt(n);
}

function sessionLines(s: Snapshot, w: number, stats: SessionStats): Line[] {
  const compact = w < 57;
  const values = [stats.count, stats.done, stats.error, stats.stopped, stats.trunc];
  const labels = ["请求", "Done", "Err", "Stop", "Trunc"];
  let fields = labels.map((label, i) => `${label} ${count(values[i], compact)}`);
  let gap = "  ";
  if (Bun.stringWidth(fields.join(gap)) > w) {
    gap = " ";
    if (Bun.stringWidth(fields.join(gap)) > w) {
      fields = ["请求", "D", "E", "S", "T"].map((label, i) => `${label} ${count(values[i], true)}`);
    }
  }
  const summary = t`${bold(fields[0])}${gap}${cyan(fields[1])}${gap}${fg(p.error)(fields[2])}${gap}${amber(fields[3])}${gap}${muted(fields[4])}`;
  const elapsed = Math.max(0, (Date.now() - s.started) / 1000);
  const time = elapsed >= 3600 ? `${fmt(elapsed / 3600, 1)}h` : elapsed >= 60 ? `${Math.floor(elapsed / 60)}m` : `${Math.floor(elapsed)}s`;
  const speed = stats.output != null && elapsed > 0 ? stats.output / elapsed : undefined;
  const p50 = stats.prefillMsP50 == null ? "—" : fmt(stats.prefillMsP50 / 1000, 2);
  const p95 = seconds(stats.prefillMsP95);
  const mean = fmt(stats.decodeMean, 1), median = fmt(stats.decodeP50, 1);
  const totals = `${count(stats.input, true)}/${count(stats.output, true)}`;
  const average = `${time} · ${fmt(speed, 1)} t/s`;
  return [
    summary,
    grid(w, "缓存命中", rate(stats.cacheRate), "MTP 均值", rate(stats.mtpMean)),
    grid(w, compact ? "预填P50/95" : "Prefill P50/95", `${p50}/${p95}`,
      compact ? "均/P50" : "Decode 均/P50", `${mean}/${median} t/s`),
    grid(w, compact ? "累计 I/O" : "累计 In/Out", totals, compact ? "运行" : "运行 / 均速", average),
  ];
}

function hostLines(s: Snapshot, w: number, animate: MeterRatio): Line[] {
  const h = s.host, used = diff(h.totalMiB, h.availableMiB);
  const kv = (key: string, value: string) => keyValue(w, key, value);
  const bar = (key: string, label: string, value: string, ratio?: number, color = cyan) =>
    meter(w, 8, w < 32 ? 12 : 16, label, value, animate(key, ratio), color);
  const memory = (a?: number, b?: number) => `${gib(a)}${w < 32 ? "/" : " / "}${gib(b)} GiB`;
  const simulated = s.mode === "本地模拟";
  const status = [s.tunnel, s.service].filter(Boolean).join(" · ") || "—";
  const compactStatus = w < 29 && simulated ? `${s.tunnel ?? "—"} · 模拟` : status;
  const totalWh = s.gpu.wh == null || h.wh == null ? undefined : s.gpu.wh + h.wh;
  return [
    bar("host.cpu", "CPU", `${fmt(h.cpu)}%`, fraction(h.cpu, 100), amber),
    kv("CPU 频率", `${fmt(h.mhz)} MHz`), kv("封装功耗", `${fmt(h.watts, 1)} W`),
    kv("CPU 能耗", energy(h.wh)), kv("合计能耗", energy(totalWh)),
    kv("系统负载", h.loadavg?.map(n => fmt(n, 2)).join(w < 32 ? "/" : " / ") ?? "—"), "",
    bar("host.ram", "RAM", memory(used, h.totalMiB), fraction(used, h.totalMiB)),
    kv("可用内存", `${gib(h.availableMiB)} GiB`), kv("锁页内存", `${gib(h.lockedMiB)} GiB`),
    bar("host.swap", "Swap", memory(h.swapUsedMiB, h.swapTotalMiB), fraction(h.swapUsedMiB, h.swapTotalMiB)), "",
    t`${muted("── 运行环境")}`,
    kv("服务监听", s.listen ?? (simulated ? "模拟数据源" : "—")),
    kv(w < 30 && !simulated ? "状态" : "隧道 / 状态", compactStatus),
  ];
}

export function statusCards(s: Screen, widths: { inference: number; gpu: number; host: number }) {
  function card<T>(title: string, width: number, height: number, render: (w: number, data: T) => Line[]) {
    const root = panel(s, title, { width, height });
    const nodes = Array.from({ length: height - 2 }, () => text(s, root));
    return { root, update(data: T) {
      render(width - 4, data).forEach((line, i) => {
        nodes[i].content = typeof line === "string" ? padDisplayEnd(line, width - 4) : line;
      });
    } };
  }
  const engine = card("推理实时引擎", widths.inference, 10, (w, animate: MeterRatio) => engineLines(s.state, w, animate));
  const session = card("本次会话统计", widths.inference, 6, (w, stats: SessionStats) => sessionLines(s.state, w, stats));
  const gpu = card("GPU 状态", widths.gpu, 17, (w, animate: MeterRatio) => gpuLines(s.state, w, animate));
  const host = card("主机与服务", widths.host, 17, (w, animate: MeterRatio) => hostLines(s.state, w, animate));
  const inference = box(s, { width: widths.inference, height: 17, gap: 1, flexShrink: 0 });
  inference.add(engine.root);
  inference.add(session.root);
  const animator = motionEnabled() ? new NumberAnimator() : undefined;
  const meterCards = [engine, gpu, host];
  let timer: ReturnType<typeof setInterval> | undefined;
  let destroyed = false;
  function drawMeters() {
    const now = Date.now();
    const animate: MeterRatio = (key, ratio) => animator ? animator.value(key, ratio, now) : ratio;
    for (const section of meterCards) section.update(animate);
  }
  function stopAnimation() {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
  }
  function animateFrame() {
    if (destroyed) return;
    drawMeters();
    if (!animator?.active) stopAnimation();
    s.renderer.requestRender();
  }
  return {
    columns: [inference, gpu.root, host.root],
    update(stats: SessionStats) {
      if (destroyed) return;
      drawMeters();
      session.update(stats);
      if (animator?.active) timer ??= setInterval(animateFrame, ANIMATION_FRAME_MS);
      else stopAnimation();
    },
    destroy() {
      destroyed = true;
      stopAnimation();
    },
  };
}
