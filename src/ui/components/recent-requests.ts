import type { RequestRow } from "../../types";
import { panel, text, type Screen } from "../layout";
import { palette as p } from "../theme";
import { requestTable } from "./request-table";

export function recentRequests(s: Screen, height: number, width = s.width) {
  const root = panel(s, "最近请求", { width, height });
  const summary = text(s, root, 1, p.cyan);
  const capacity = Math.max(0, height - 4); // borders, summary and table header
  const table = requestTable(s, root, capacity, width);
  return { root, capacity, update(rows: RequestRow[], selected: number, stats: string) {
    summary.content = rows.length ? stats : "暂无请求";
    table.update(rows, selected, "推理请求结束后显示在这里");
  } };
}
