import { expect, setSystemTime, test } from "bun:test";
import { parseColor } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { RequestStore } from "../src/store/db";
import { TimeSeries } from "../src/store/timeseries";
import { mountUI } from "../src/ui/app";
import { palette } from "../src/ui/theme";

const divider = "  │  ";
const overview = "h/l/r 时间窗  j/k 选择  Enter 详情";
const wideRequests = "h/l 时段  j/k 选择  Enter 详情  m 模型  e CSV  [/] 统计  PgUp/Dn 翻页  g/G 首末";
const compactRequests = "h/l 时段 j/k 选择 Enter 详情 m e CSV [/] PgUp/Dn g/G";
const system = "Space 暂停/恢复日志  j/k 回看  PgUp/Dn 缓存与进程";

for (const [width, height, overviewHints, requestHints] of [
  [190, 66, overview, wideRequests],
  [120, 40, `${overview}  PgUp/Dn 图区`, wideRequests],
  [90, 30, `${overview}  PgUp/Dn 图区`, compactRequests],
  [74, 20, "h/l 时间窗  Enter 详情  PgUp/Dn 图区", "h/l 时段  m 模型  Enter 详情  e CSV"],
  [44, 13, "Enter 详情  h/l 时间窗  PgUp/Dn", "Enter 详情  h/l 时段  e CSV"],
] as const) {
  test(`footer keeps global and page shortcuts on the last row at ${width}×${height}`, async () => {
    const term = await createTestRenderer({ width, height, kittyKeyboard: true });
    const db = new RequestStore(":memory:", 0);
    const stop = await mountUI(term.renderer, {
      state: { started: Date.now(), service: "", gpu: {}, host: {},
        engine: { online: false, cache: [] }, processes: [], logs: [] },
      db, series: new TimeSeries(), exportCsv: () => "requests.csv",
    }, error => { throw error; });
    const lines = () => term.captureCharFrame().trimEnd().split("\n");
    const spans = () => term.captureSpans().lines[height - 1]!.spans;
    try {
      const globalHints = width < 56 ? " Tab  q" : " Tab 切页  q 退出";
      const systemHints = width < 56 ? "Space 暂停  j/k 回看  PgUp/Dn"
        : width < 80 ? "Space 暂停日志  j/k 回看  PgUp/Dn 上方" : system;
      const historyHints = width >= 98 ? "j/k 日期  h/l 前后一天  PgUp/Dn 翻页  g 今日" : "j/k 日期  g 今日";
      for (const [key, hints] of [["F1", overviewHints], ["F2", historyHints], ["F3", requestHints], ["F4", systemHints]] as const) {
        term.mockInput.pressKey(key);
        await term.flush();
        const rows = lines();
        expect(rows).toHaveLength(height);
        expect(rows[height - 1]).toBe(globalHints + divider + hints);
        expect(rows[height - 2]).toMatch(/^└.*┘\s*$/);
        for (const [part, color] of [[globalHints, palette.muted], [divider, palette.rule], [hints, palette.amber]] as const) {
          expect(spans().find(span => span.text === part)?.fg.equals(parseColor(color))).toBe(true);
        }
      }

      term.mockInput.pressKey("F3");
      const now = Date.now();
      setSystemTime(now);
      term.mockInput.pressKey("e");
      await term.flush();
      expect(lines()[height - 1]).toBe(" 已导出 requests.csv");
      expect(spans().find(span => span.text === " 已导出 requests.csv")?.fg.equals(parseColor(palette.amber))).toBe(true);

      setSystemTime(now + 6000);
      term.mockInput.pressKey("F3");
      await term.flush();
      expect(lines()[height - 1]).toBe(globalHints + divider + requestHints);
    } finally { setSystemTime(); await stop(); db.close(); }
  });
}
