import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { RequestStore } from "../src/store/db";
import { TimeSeries } from "../src/store/timeseries";
import type { Snapshot } from "../src/types";
import { mountUI } from "../src/ui/app";

for (const [width, height] of [[175, 55], [120, 40]] as const) {
  test(`system tab at ${width}×${height}: aligned GPU process table, unknown GPU%, one-cell gaps`, async () => {
    const term = await createTestRenderer({ width, height, kittyKeyboard: true });
    const state: Snapshot = {
      started: Date.now(), service: "监控", gpu: {}, host: {},
      engine: { online: true, cache: ["KV slots 1 / 8"] },
      // A real row has no per-process GPU usage; the next row is a mock sample.
      processes: [
        { pid: 18426, name: "strata-worker", mib: 21412 },
        { pid: 2210, name: "nvidia-persistenced", mib: 36, gpu: 0 },
      ],
      logs: Array.from({ length: 40 }, (_, i) => `日志 ${i + 1}`),
    };
    const db = new RequestStore(":memory:", 0);
    const stop = await mountUI(term.renderer, { state, db,
      series: new TimeSeries(), exportCsv: () => "" }, error => { throw error; });
    try {
      await term.flush();
      term.mockInput.pressKey("F3");
      await term.flush();
      const frame = term.captureCharFrame();
      const rows = frame.trimEnd().split("\n");
      expect(rows.find(row => row.includes("缓存快照"))).toContain("┐ ┌");
      const logStart = rows.findIndex(row => row.includes("服务日志"));
      expect(rows[logStart - 1]?.trim()).toBe("");
      expect(rows[logStart - 2]).toContain("┘ └");
      const header = rows.findIndex(row => row.includes("PID") && row.includes("进程"));
      expect(header).toBeGreaterThan(0);
      expect(rows[header]).toMatch(/PID\s+进程\s+显存\s+GPU%/);
      const worker = rows.findIndex(row => row.includes("strata-worker"));
      const daemon = rows.findIndex(row => row.includes("nvidia-persistenced"));
      expect(worker).toBeGreaterThan(header);
      expect(daemon).toBeGreaterThan(header);
      // Columns line up with the fixed header.
      expect(rows[worker]!.indexOf("18426")).toBe(rows[header]!.indexOf("PID"));
      expect(rows[daemon]!.indexOf("2210")).toBe(rows[header]!.indexOf("PID"));
      const column = (row: string, text: string) => Bun.stringWidth(row.slice(0, row.indexOf(text)));
      expect(column(rows[worker]!, "21412 MiB")).toBe(column(rows[header]!, "显存"));
      expect(column(rows[daemon]!, "36 MiB")).toBe(column(rows[header]!, "显存"));
      // The real process has no per-process GPU measurement.
      expect(rows[worker]).toContain("—");
      expect(rows[worker]).toContain("21412 MiB");
      // The simulated process reports its own GPU share.
      expect(rows[daemon]).toContain("0%");
      expect(rows.filter(row => row.includes("Xorg"))).toHaveLength(0);
      // Log tail fits inside its panel instead of spilling past the frame.
      expect(rows).toHaveLength(height);
      expect(frame).toContain("日志 40");
    } finally { await stop(); db.close(); }
  });
}
