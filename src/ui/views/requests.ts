import { StyledText, fg } from "@opentui/core";
import type { ModelStats } from "../../store/db";
import type { Period, RequestRow } from "../../types";
import { requestTable, tableFormat, type Column } from "../components/request-table";
import { box, clipDisplay, fmt, panel, rate, scrollPane, text, type Screen, type View } from "../layout";
import { palette as p } from "../theme";

const periods: Period[] = ["session", "today", "7d", "all"];
const labels = ["本次", "今日", "7天", "全部"];
const amber = fg(p.amber), muted = fg(p.muted);
export interface RequestsState { period: number; model?: string; selected: number; offset: number; anchor?: RequestRow }

const secs = (ms: number | null) => ms == null ? "—" : `${(ms / 1000).toFixed(2)}s`;
const slash = (a: string, b: string) => `${a} / ${b}`;

// Outcome counts. Wide terminals get a column each; narrower ones merge them
// so the remaining statistics columns still fit without truncation.
function outcomeColumns(separate: boolean): Column<ModelStats>[] {
  if (separate) {
    return [
      { title: "Done", min: 5, from: 0, weight: 1, cell: (v) => fmt(v.done) },
      { title: "Err", min: 4, from: 0, weight: 1, cell: (v) => fmt(v.error) },
      { title: "Stop", min: 5, from: 0, weight: 1, cell: (v) => fmt(v.stopped) },
      { title: "Trunc", min: 5, from: 0, weight: 1, cell: (v) => fmt(v.trunc) },
    ];
  }
  return [
    { title: "D/E/S/T", min: 9, from: 0, weight: 2,
      cell: (v) => `${fmt(v.done)}/${fmt(v.error)}/${fmt(v.stopped)}/${fmt(v.trunc)}` },
  ];
}

/** Per-model statistics columns; detail columns drop only when truly unreadable. */
function statColumns(width: number): Column<ModelStats>[] {
  return [
    { title: "模型", min: 10, from: 0, weight: 4, cell: (v) => v.model },
    { title: "请求", min: 5, from: 0, weight: 1, cell: (v) => fmt(v.count) },
    ...outcomeColumns(width >= 150),
    { title: "缓存命中", min: 9, from: 70, weight: 1, cell: (v) => rate(v.cacheRate) },
    { title: "累计 In / Out", min: 13, from: 95, weight: 3, cell: (v) => slash(fmt(v.input), fmt(v.output)) },
    { title: "Prefill P50/P95", min: 15, from: 100, weight: 3, cell: (v) => slash(secs(v.prefillMsP50), secs(v.prefillMsP95)) },
    { title: "Decode 均/P50 (t/s)", min: 19, from: 100, weight: 3, cell: (v) => slash(fmt(v.decodeMean, 1), fmt(v.decodeP50, 1)) },
    { title: "MTP", min: 5, from: 70, weight: 1, cell: (v) => rate(v.mtpMean) },
  ];
}

export function requests(s: Screen, pos: RequestsState): View {
  const root = box(s, { height: s.height });
  const filter = text(s, root, 1, p.amber);
  const maxStatsHeight = s.height >= 10 ? Math.min(8, s.height - 6) : 0;
  const statsBox = panel(s, "模型统计", { visible: maxStatsHeight > 0 });
  root.add(statsBox);
  // Header stays fixed while the model rows scroll.
  const statsHeader = text(s, statsBox, 1, p.muted);
  const statsScroll = scrollPane(s, statsBox);
  const statsText = text(s, statsScroll, 1);
  const list = panel(s, "请求记录", { flexGrow: 1, minHeight: 0 });
  root.add(list);
  const heading = text(s, list, 1, p.muted);
  const maxPage = Math.max(1, s.height - Math.min(6, maxStatsHeight) - 5);
  const table = requestTable(s, list, maxPage, s.width, true);
  const statLine = tableFormat(s.width - 4, s.width, statColumns(s.width));
  let page = maxPage;
  let count = 0, rows: RequestRow[] = [], models: string[] = [];
  function reset() { pos.offset = 0; pos.selected = 0; pos.anchor = undefined; statsScroll.scrollTo(0); }
  const hints = s.width < 56 ? "Enter 详情  h/l 时段  e CSV"
    : s.width < 80 ? "h/l 时段  m 模型  Enter 详情  e CSV"
      : s.width < 115 ? "h/l 时段 j/k 选择 Enter 详情 m e CSV [/] PgUp/Dn g/G"
        : "h/l 时段  j/k 选择  Enter 详情  m 模型  e CSV  [/] 统计  PgUp/Dn 翻页  g/G 首末";
  return {
    root, hints,
    refresh() {
      const per = periods[pos.period]!;
      const all = s.db.stats(per);
      models = all.map((v) => v.model);
      const stats = all.filter((v) => !pos.model || v.model === pos.model);
      const newCount = stats.reduce((acc, v) => acc + v.count, 0);
      // Follow the head only at row zero. While browsing, a new completion must not change Enter's target.
      if (pos.anchor && newCount !== count) {
        const next = s.db.positionOf(pos.anchor, per, pos.model);
        if (next != null) {
          pos.offset += next - pos.selected;
          pos.selected = next;
        }
      }
      count = newCount;
      // Size the model card to the visible rows, floored at six and capped at
      // eight lines so a short list leaves the space to the request table.
      const statsHeight = Math.min(maxStatsHeight, Math.max(6, stats.length + 3));
      statsBox.height = statsHeight;
      page = Math.max(1, s.height - statsHeight - 5);
      pos.selected = Math.max(0, Math.min(count - 1, pos.selected));
      pos.offset = Math.max(0, Math.min(pos.offset, count - page, pos.selected));
      if (pos.selected >= pos.offset + page) pos.offset = pos.selected - page + 1;
      rows = s.db.list(per, pos.model, page, pos.offset);
      pos.anchor = pos.selected ? rows[pos.selected - pos.offset] : undefined;
      const period = ` 【${labels[pos.period]}】 `;
      const model = `模型: ${pos.model ?? "全部"}`;
      const tabs = labels.map((label, i) => i === pos.period ? period : ` ${label} `);
      filter.content = new StyledText(s.width < 46 ? [
        amber(period), muted(clipDisplay(model, s.width - Bun.stringWidth(period))),
      ] : [
        ...tabs.map((label, i) => (i === pos.period ? amber : muted)(label)),
        amber(`   ${clipDisplay(model, s.width - Bun.stringWidth(tabs.join("") + "   "))}`),
      ]);

      statsHeader.height = stats.length ? 1 : 0;
      statsHeader.content = stats.length ? statLine() : "";
      const empty = pos.model ? "暂无匹配请求 · 按 m 切换模型"
        : per === "all" ? "暂无请求 · 等待推理完成" : "此时段暂无请求 · 按 h/l 切换时段";
      const lines = stats.length ? stats.map(statLine) : ["暂无可统计的请求"];
      statsText.height = lines.length;
      statsText.content = lines.join("\n");

      heading.content = `共 ${count} 条请求    选中 ${count ? pos.selected + 1 : 0} / ${count}`;
      table.update(rows, pos.selected - pos.offset, empty, page);
    },
    key(name) {
      if (["down", "up", "j", "k", "pageup", "pagedown", "g", "G"].includes(name)) pos.anchor = undefined;
      switch (name) {
        case "left": case "h": case "right": case "l": case "r": {
          const step = name === "left" || name === "h" ? -1 : 1;
          pos.period = (pos.period + step + periods.length) % periods.length;
          pos.model = undefined; reset(); break;
        }
        case "m": {
          const choices = [undefined, ...models];
          pos.model = choices[(choices.indexOf(pos.model) + 1) % choices.length];
          reset(); break;
        }
        case "e":
          try { s.notice(`已导出 ${s.exportCsv(s.db.csv(periods[pos.period]!, pos.model))}`); }
          catch { s.notice("CSV 导出失败 · 按 e 重试 · 请检查导出目录是否可写", true); }
          break;
        case "down": case "j": pos.selected++; break;
        case "up": case "k": pos.selected--; break;
        case "pageup": pos.selected -= page; break;
        case "pagedown": pos.selected += page; break;
        case "g": pos.selected = 0; break;
        case "G": pos.selected = count - 1; break;
        case "[": statsScroll.scrollBy(-1); break;
        case "]": statsScroll.scrollBy(1); break;
        case "return": {
          const row = rows[pos.selected - pos.offset];
          if (row) s.detail(row);
        }
      }
    },
  };
}
