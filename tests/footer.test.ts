import { expect, setSystemTime, test } from "bun:test";
import { parseColor } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { RequestStore } from "../src/store/db";
import { TimeSeries } from "../src/store/timeseries";
import { mountUI } from "../src/ui/app";
import { palette } from "../src/ui/theme";

const globalHints = " Tab 切页  1-4 功耗档位  q 退出";
const divider = "  │  ";
const overview = "h/l/r 时间窗  j/k 选择  Enter 详情";
const wideRequests = "h/l 时段  j/k 选择  Enter 详情  m 模型  e CSV  [/] 统计  PgUp/Dn 翻页  g/G 首末";
const compactRequests = "h/l 时段 j/k 选择 Enter 详情 m e CSV [/] PgUp/Dn g/G";
const system = "Space 暂停/恢复日志  j/k 回看  PgUp/Dn 缓存与进程";

for (const [width, height, overviewHints, requestHints] of [
  [190, 66, overview, wideRequests],
  [120, 40, `${overview}  PgUp/Dn 图区`, wideRequests],
  [90, 30, `${overview}  PgUp/Dn 图区`, compactRequests],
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
      for (const [key, hints] of [["F1", overviewHints], ["F2", requestHints], ["F3", system]] as const) {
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

      term.mockInput.pressKey("F2");
      const now = Date.now();
      setSystemTime(now);
      term.mockInput.pressKey("e");
      await term.flush();
      expect(lines()[height - 1]).toBe(" 已导出 requests.csv");
      expect(spans().find(span => span.text === " 已导出 requests.csv")?.fg.equals(parseColor(palette.amber))).toBe(true);

      setSystemTime(now + 6000);
      term.mockInput.pressKey("F2");
      await term.flush();
      expect(lines()[height - 1]).toBe(globalHints + divider + requestHints);
    } finally { setSystemTime(); await stop(); db.close(); }
  });
}
