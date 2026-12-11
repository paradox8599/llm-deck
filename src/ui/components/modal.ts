import type { RequestRow } from "../../types";
import { stageTime } from "../../store/db";
import { box, fmt, panel, rate, scrollPane, text, type Screen } from "../layout";
import { palette as p } from "../theme";

/** Local wall-clock time, always `YYYY-MM-DD HH:mm:ss` (24-hour). */
function stamp(ms: number) {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Stage wall time plus throughput, marking an estimated time with `≈`. */
function stage(row: RequestRow, name: "prefill" | "decode") {
  const ms = stageTime(row, name);
  const measured = name === "prefill" ? row.prefillMs : row.decodeMs;
  const time = ms == null ? "—" : `${measured == null ? "≈" : ""}${fmt(ms / 1000, 2)} s`;
  return `${time} · ${fmt(row[name], 1)} tok/s`;
}

export function requestModal(s: Screen, row: RequestRow) {
  const overlay = box(s, { position: "absolute", top: 0, left: 0, width: "100%", height: "100%",
    backgroundColor: p.bg, justifyContent: "center", alignItems: "center", zIndex: 20 });
  const height = Math.min(s.renderer.height, 21);
  const card = panel(s, "请求详情", { width: Math.min(s.width, 78), height, borderColor: p.amber });
  overlay.add(card);
  const scroll = scrollPane(s, card);
  text(s, scroll, "auto", p.cyan, { wrapMode: "char" }).content = `${row.model}   /   ${row.status}`;
  // Per-request counts and checkpoints exist only for simulated sessions; the
  // durable schema has no columns for them, so real rows stay unknown.
  const detail = s.state.requestDetail?.(row.id);
  const hit = row.input != null && row.input > 0 && row.cached != null ? row.cached / row.input : undefined;
  const checkpoints = detail?.checkpoints === 0 || (detail?.checkpoints == null && detail?.checkpointMiB == null)
    ? "—"
    : `${fmt(detail.checkpoints)} 个 · ${fmt(detail.checkpointMiB)} MiB`;
  const lines = [
    `请求 ID      ${row.id}`,
    `结束时间     ${stamp(row.ended)}`,
    `HTTP         ${fmt(row.http)}   ${row.path ?? "—"}`,
    `引擎记录     ${row.engineId ?? "尚未匹配"}`,
    "",
    "Token 明细",
    `  输入       ${fmt(row.input)} tok`,
    `  缓存命中   ${fmt(row.cached)} tok${hit == null ? "" : ` (${rate(hit)})`}`,
    `  输出       ${fmt(row.output)} tok`,
    "",
    `耗时与速度   总耗时 ${row.durationMs == null ? "—" : `${fmt(row.durationMs / 1000, 2)} s`}`,
    `  Prefill    ${stage(row, "prefill")}`,
    `  Decode     ${stage(row, "decode")}`,
    "",
    "MTP / Checkpoints",
    `  MTP 接受率 ${rate(row.mtp)}   accepted ${fmt(detail?.accepted)} / generated ${fmt(detail?.generated)}`,
    `  Checkpoints ${checkpoints}`,
  ];
  text(s, scroll, "auto", p.text, { wrapMode: "char" }).content = lines.join("\n");
  const footer = text(s, card, 1, p.amber);
  footer.content = "Esc  返回";
  scroll.afterLayout(() => {
    if (scroll.scrollHeight > scroll.viewport.height) footer.content = "Esc  返回  j/k 滚动";
  });
  return { root: overlay, scroll };
}
