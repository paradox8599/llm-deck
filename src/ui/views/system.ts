import { box, clipDisplay, clock, col, fmt, panel, scrollPane, text, type Screen, type View } from "../layout";
import { palette as p } from "../theme";

export interface SystemState { paused?: string[]; offset: number }
export function system(s: Screen, pos: SystemState): View {
  // One blank cell between every card, in both directions.
  const root = box(s, { height: s.height, gap: 1 });
  const narrow = s.width < 83 && s.height >= 12;
  const infoHeight = Math.max(3, Math.min(narrow ? 7 : 13, Math.floor(s.height / (narrow ? 3 : 2)),
    narrow ? Math.floor((s.height - 6) / 2) : s.height - 5));
  const top = box(s, { flexDirection: narrow ? "column" : "row", gap: 1, flexShrink: 0 });
  root.add(top);
  // Fixed PID / name / MiB / GPU% columns; the last column has no trailing pad.
  const paneWidth = narrow ? s.width : Math.floor((s.width - 1) / 2);
  const tableWidth = paneWidth - 5; // panel insets and scroll bar
  const pidW = 6, memW = tableWidth >= 24 ? 11 : 0, gpuW = tableWidth >= 32 ? 5 : 0;
  const nameW = Math.max(0, tableWidth - pidW - 1 - (memW && memW + 1) - (gpuW && gpuW + 1));
  const tableLine = (pid: string, name: string, mem: string, gpu: string) =>
    [col(pid, pidW), col(name, nameW), col(mem, memW), col(gpu, gpuW)].filter(Boolean).join(" ").trimEnd();
  function pane(name: string, heading?: string) {
    const group = panel(s, name, { height: infoHeight, flexBasis: narrow ? "auto" : 0, flexGrow: 1, minWidth: 0 });
    top.add(group);
    const label = heading && infoHeight >= 4 ? text(s, group, 1, p.muted) : undefined;
    const scroll = scrollPane(s, group);
    const lines = text(s, scroll);
    return { scroll, set(rows: string[], empty: string) {
      const showHeading = Boolean(label && rows.length);
      if (label) {
        label.height = showHeading ? 1 : 0;
        label.content = showHeading ? heading! : "";
      }
      scroll.verticalScrollBar.visible = rows.length > infoHeight - 2 - (showHeading ? 1 : 0);
      lines.height = Math.max(1, rows.length);
      lines.content = (rows.length ? rows : [empty]).map(line => clipDisplay(line, tableWidth)).join("\n");
    } };
  }
  const cache = pane("缓存快照");
  const procs = pane("GPU 进程 / 显存", tableLine("PID", "进程", "显存", "GPU%"));
  const logs = panel(s, "服务日志", { flexGrow: 1, minHeight: 0 });
  root.add(logs);
  const topHeight = narrow ? infoHeight * 2 + 1 : infoHeight;
  // Root gap (1) and the log panel border (2) sit outside the text.
  const capacity = Math.max(1, s.height - topHeight - 3);
  const tail = text(s, logs, capacity, p.muted);
  return {
    root, hints: s.width < 56 ? "Space 暂停  j/k 回看  PgUp/Dn"
      : s.width < 80 ? "Space 暂停日志  j/k 回看  PgUp/Dn 上方"
        : "Space 暂停/恢复日志  j/k 回看  PgUp/Dn 缓存与进程",
    refresh() {
      cache.set(s.state.engine.cache, s.state.engine.online ? "引擎尚未上报缓存" : "等待引擎连接");
      // Real sessions never collect per-process GPU use, so it stays unknown.
      procs.set(s.state.processes.map(r => tableLine(String(r.pid), r.name, `${fmt(r.mib)} MiB`,
        r.gpu == null ? "—" : `${fmt(r.gpu)}%`)), "暂无 GPU 进程数据");
      logs.title = pos.paused ? " 服务日志 / 已暂停 " : " 服务日志 / 实时 ";
      const lines = pos.paused ?? s.state.logs;
      pos.offset = Math.max(0, Math.min(pos.offset, lines.length - capacity));
      const end = lines.length - pos.offset;
      tail.content = lines.slice(Math.max(0, end - capacity), end).map(line => clipDisplay(
        // Files retain the full ISO date; the live tail only needs the time.
        line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/, stamp => clock(Date.parse(stamp))), s.width - 4)).join("\n")
        || (pos.paused ? "快照为空 · 按 Space 恢复实时日志" : "等待采集日志…");
    },
    key(name) {
      if (name === "pageup" || name === "pagedown") {
        const step = name === "pageup" ? -1 : 1;
        cache.scroll.scrollBy(step, "viewport");
        procs.scroll.scrollBy(step, "viewport");
      }
      if (name === "space" || name === " ") { pos.paused = pos.paused ? undefined : [...s.state.logs]; pos.offset = 0; }
      if (pos.paused && (name === "up" || name === "k")) pos.offset++;
      if (pos.paused && (name === "down" || name === "j")) pos.offset--;
    },
  };
}
