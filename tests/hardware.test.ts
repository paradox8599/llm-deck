import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Gpu, GpuProcess, Host } from "../src/types";
import {
  createGpuAccumulator,
  createLineSplitter,
  parseGpuLine,
  parseGpuProcesses,
  parseThrottleMask,
  startGpu,
} from "../src/collectors/gpu";
import {
  createHostPowerAccumulator,
  cpuUtilization,
  parseCpuInfoMhz,
  parseLoadavg,
  parseMeminfo,
  parseProcStat,
  raplDelta,
  raplWatts,
  startHost,
} from "../src/collectors/host";

/**
 * Fixtures below are captured shapes of the real command/file output. They are
 * plain local strings so every parser is exercised without a GPU or a daemon.
 */

const GPU_ROW =
  "NVIDIA GeForce RTX 4090, 87, 45, 18234, 24564, 72, 55, 312.45, 450.00, 2610, 10501, 4, 16, 4, 16, 0x0000000000000004";

const GPU_ROW_UNAVAILABLE =
  "NVIDIA A100-SXM4-80GB, [N/A], [N/A], 0, 81920, 34, [N/A], [N/A], 400.00, 1410, 1215, [N/A], [N/A], [N/A], [N/A], [N/A]";

/**
 * Minimal stand-in for `nvidia-smi`, written in JavaScript so the same fixture
 * runs on Linux, macOS and Windows (WSL is not required). It is launched as
 * `[process.execPath, script]`. It records each invocation (pid + argv) to
 * argv.log, answers the one-shot compute-apps query, and for the persistent
 * `-lms` stream emits two full frames before idling until it is killed.
 */
const FAKE_NVIDIA_SMI_JS = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  'const dir = path.dirname(__filename);',
  'const args = process.argv.slice(2);',
  'fs.appendFileSync(path.join(dir, "argv.log"), process.pid + " " + args.join(" ") + "\\n");',
  'if (args.join(" ").includes("--query-compute-apps=")) {',
  '  process.stdout.write("12345, python3, 15234\\n");',
  '  process.exit(0);',
  '}',
  'process.stdout.write("NVIDIA GeForce RTX 4090, 80, 40, 1000, 24564, 60, 50, 300.00, 450.00, 2500, 10500, 4, 16, 4, 16, 0x0000000000000000\\n");',
  'setTimeout(() => {',
  '  process.stdout.write("NVIDIA GeForce RTX 4090, 81, 41, 1100, 24564, 61, 51, 301.00, 450.00, 2510, 10500, 4, 16, 4, 16, 0x0000000000000004\\n");',
  '}, 50);',
  'setInterval(() => {}, 1000);',
  "",
].join("\n");

describe("gpu stream framing", () => {
  it("reassembles frames split at arbitrary chunk boundaries", () => {
    const lines: string[] = [];
    const splitter = createLineSplitter((line) => lines.push(line));
    splitter.push("alpha, be");
    splitter.push("ta\nsecond line\r");
    splitter.push("\n\nthird");
    expect(lines).toEqual(["alpha, beta", "second line"]);
    splitter.push(" line");
    splitter.push("\n");
    expect(lines).toEqual(["alpha, beta", "second line", "third line"]);
    splitter.push("partial");
    splitter.flush();
    expect(lines.at(-1)).toBe("partial");
    splitter.flush();
    expect(lines.filter((line) => line === "partial")).toHaveLength(1);
  });
});

describe("gpu parser", () => {
  it("maps every queried field from a full NVIDIA row", () => {
    const gpu = parseGpuLine(GPU_ROW);
    expect(gpu).toBeDefined();
    expect(gpu).toEqual({
      name: "NVIDIA GeForce RTX 4090",
      util: 87,
      bandwidth: 45,
      usedMiB: 18234,
      totalMiB: 24564,
      temp: 72,
      fan: 55,
      watts: 312.45,
      limitW: 450,
      coreMHz: 2610,
      memMHz: 10501,
      pcie: "Gen4 ×16 / Gen4 ×16",
      throttleMask: "0x0000000000000004",
    } satisfies Gpu);
  });

  it("keeps unsupported cells unknown instead of zero", () => {
    const gpu = parseGpuLine(GPU_ROW_UNAVAILABLE);
    expect(gpu).toBeDefined();
    expect(gpu?.name).toBe("NVIDIA A100-SXM4-80GB");
    expect(gpu?.usedMiB).toBe(0);
    expect(gpu?.totalMiB).toBe(81920);
    expect(gpu?.util).toBeUndefined();
    expect(gpu?.bandwidth).toBeUndefined();
    expect(gpu?.fan).toBeUndefined();
    expect(gpu?.watts).toBeUndefined();
    expect(gpu?.pcie).toBeUndefined();
    expect(gpu?.throttleMask).toBeUndefined();
  });

  it("rejects rows with too few columns", () => {
    expect(parseGpuLine("NVIDIA GeForce RTX 4090, 87, 45")).toBeUndefined();
    expect(parseGpuLine("")).toBeUndefined();
  });

  it("parses the throttle bitmask hex value", () => {
    expect(parseThrottleMask("0x0000000000000004")).toBe(4);
    expect(parseThrottleMask("0x00000000000000ec")).toBe(0xec);
    expect(parseThrottleMask("[N/A]")).toBeUndefined();
  });
});

describe("gpu process leaderboard", () => {
  it("parses pid/name/memory and sorts by memory descending", () => {
    const text = [
      "12345, python3, 15234",
      "678, /usr/bin/python3, 2048",
      "999, llama-server, [N/A]",
      "",
    ].join("\n");
    const rows = parseGpuProcesses(text);
    expect(rows.map((row: GpuProcess) => row.pid)).toEqual([12345, 678, 999]);
    expect(rows[0]).toEqual({ pid: 12345, name: "python3", mib: 15234 });
    expect(rows[1]).toEqual({ pid: 678, name: "python3", mib: 2048 });
    expect(rows[2]).toEqual({ pid: 999, name: "llama-server" });
  });

  it("returns an empty leaderboard when no compute process is listed", () => {
    expect(parseGpuProcesses("")).toEqual([]);
  });

  it("shows the image basename when WDDM reports a path but no per-process memory", () => {
    const rows = parseGpuProcesses("4321, C:\\Program Files\\Python312\\python.exe, [N/A]\r\n42, N/A, [N/A]\r\n");
    expect(rows).toEqual([{ pid: 4321, name: "python.exe" }, { pid: 42, name: "pid 42" }]);
  });
});

describe("gpu session accumulator", () => {
  it("tracks peak temperature, integrated energy and limited-time share", () => {
    const acc = createGpuAccumulator();
    const first = acc.update(
      { temp: 60, watts: 200, throttleMask: "0x0000000000000001" },
      1_000,
    );
    // GPU_IDLE (bit 0) is benign, not a throttle; no interval has elapsed yet.
    expect(first.peakTemp).toBe(60);
    expect(first.wh).toBeUndefined();
    expect(first.limitedPct).toBe(0);

    const second = acc.update(
      { temp: 70, watts: 300, throttleMask: "0x0000000000000004" },
      2_000,
    );
    expect(second.peakTemp).toBe(70);
    // Trapezoid over 1000 ms at (200+300)/2 W = 0.069 Wh.
    expect(second.wh).toBeCloseTo(0.069, 3);
    expect(second.limitedPct).toBe(50);

    // An unavailable mask must not dilute the denominator.
    const third = acc.update({ temp: 65, watts: 300 }, 3_000);
    expect(third.limitedPct).toBe(50);
    expect(third.wh).toBeCloseTo((250 * 1_000 + 300 * 1_000) / 3_600_000, 3);
  });

  it("counts power capping but excludes board and reliability flags from limited samples", () => {
    const acc = createGpuAccumulator();
    expect(acc.update({ throttleMask: "0x0200" }, 1_000).limitedPct).toBe(0);
    expect(acc.update({ throttleMask: "0x0400" }, 2_000).limitedPct).toBe(0);
    expect(acc.update({ throttleMask: "0x0004" }, 3_000).limitedPct).toBe(33.3);
  });
});

const MEMINFO = [
  "MemTotal:       65853336 kB",
  "MemFree:         1234567 kB",
  "MemAvailable:   45678901 kB",
  "Buffers:          123456 kB",
  "Cached:         12345678 kB",
  "SwapCached:            0 kB",
  "SwapTotal:       8388604 kB",
  "SwapFree:        7340032 kB",
  "Mlocked:           12345 kB",
  "",
].join("\n");

const PROC_STAT_PREV = "cpu  10000000 200000 3000000 46000000 10000 0 20000 0 0 0\ncpu0 1 2 3 4 5 6 7 8 9 10\n";
const PROC_STAT_CUR = "cpu  10100000 200000 3010000 46050000 10000 0 20000 0 0 0\ncpu0 1 2 3 4 5 6 7 8 9 10\n";

const CPUINFO = [
  "processor\t: 0",
  "cpu MHz\t\t: 3200.000",
  "processor\t: 1",
  "cpu MHz\t\t: 2800.500",
  "processor\t: 2",
  "cpu MHz\t\t: 3000.000",
  "",
].join("\n");

describe("host memory parser", () => {
  it("converts /proc/meminfo kB values to MiB fields", () => {
    const host = parseMeminfo(MEMINFO);
    expect(host).toEqual({
      totalMiB: 64310,
      availableMiB: 44608,
      swapTotalMiB: 8192,
      swapUsedMiB: 1024,
      lockedMiB: 12,
    } satisfies Partial<Host>);
  });

  it("leaves unavailable keys unknown", () => {
    const host = parseMeminfo("MemTotal: 1048576 kB\nMemFree: 524288 kB\n");
    expect(host.totalMiB).toBe(1024);
    expect(host.availableMiB).toBeUndefined();
    expect(host.swapUsedMiB).toBeUndefined();
    expect(host.lockedMiB).toBeUndefined();
  });
});

describe("host load average parser", () => {
  it("reads the 1/5/15-minute averages and ignores the run-queue fields", () => {
    expect(parseLoadavg("0.52 0.58 0.59 1/1234 5678\n")).toEqual([0.52, 0.58, 0.59]);
    expect(parseLoadavg("  3.10\t2.04  1.87 ")).toEqual([3.1, 2.04, 1.87]);
  });

  it("keeps malformed or incomplete input unknown", () => {
    expect(parseLoadavg("")).toBeUndefined();
    expect(parseLoadavg("0.52 0.58")).toBeUndefined();
    expect(parseLoadavg("0.52 bogus 0.59 0/1 1")).toBeUndefined();
    expect(parseLoadavg("-1 0.5 0.5")).toBeUndefined();
    expect(parseLoadavg("NaN 0.5 0.5")).toBeUndefined();
  });
});

describe("host CPU parsing", () => {  it("computes utilization from consecutive /proc/stat snapshots", () => {
    const prev = parseProcStat(PROC_STAT_PREV);
    const cur = parseProcStat(PROC_STAT_CUR);
    expect(prev).toBeDefined();
    expect(cur).toBeDefined();
    // 160000 total jiffies, 50000 idle+iowait -> 68.75% busy.
    expect(cpuUtilization(prev!, cur!)).toBe(68.8);
  });

  it("ignores a snapshot pair with no elapsed time", () => {
    const times = parseProcStat(PROC_STAT_CUR)!;
    expect(cpuUtilization(times, times)).toBeUndefined();
  });

  it("averages per-core MHz from /proc/cpuinfo", () => {
    expect(parseCpuInfoMhz(CPUINFO)).toBe(3000);
    expect(parseCpuInfoMhz("processor : 0\nmodel name : ARM\n")).toBeUndefined();
  });
});

describe("host RAPL power", () => {
  it("converts a normal energy delta to watts", () => {
    const prev = [{ energyUj: 50_000_000, maxUj: 262_143_328_850 }];
    const cur = [{ energyUj: 100_000_000, maxUj: 262_143_328_850 }];
    // 50 J over 1 s = 50 W.
    expect(raplWatts(prev, cur, 1_000)).toBe(50);
  });

  it("recovers a counter wraparound using max_energy_range_uj", () => {
    const max = 262_143_328_850;
    const prev = [{ energyUj: max - 1_000_000, maxUj: max }];
    const cur = [{ energyUj: 500_000, maxUj: max }];
    // Wrapped by 1.5 J, so 1.5 W.
    expect(raplWatts(prev, cur, 1_000)).toBeCloseTo(1.5, 6);
    expect(raplDelta(prev[0], cur[0])).toBe(1_500_000);
  });

  it("degrades to unknown when a wrap cannot be recovered", () => {
    const prev = [{ energyUj: 9_000_000, maxUj: 0 }];
    const cur = [{ energyUj: 1_000_000, maxUj: 0 }];
    expect(raplDelta(prev[0], cur[0])).toBeUndefined();
    expect(raplWatts(prev, cur, 1_000)).toBeUndefined();
  });

  it("sums multiple packages and rejects invalid intervals", () => {
    const prev = [
      { energyUj: 1_000_000, maxUj: 0 },
      { energyUj: 3_000_000, maxUj: 0 },
    ];
    const cur = [
      { energyUj: 2_000_000, maxUj: 0 },
      { energyUj: 4_000_000, maxUj: 0 },
    ];
    // 2 J total over 1 s = 2 W.
    expect(raplWatts(prev, cur, 1_000)).toBe(2);
    expect(raplWatts(prev, cur, 0)).toBeUndefined();
    expect(raplWatts(prev, cur, -5)).toBeUndefined();
    expect(raplWatts([], [], 1_000)).toBeUndefined();
  });

  it("accumulates unrounded counter deltas and uses fallback watts only for uncovered intervals", () => {
    const update = createHostPowerAccumulator();
    const maxUj = 100_000_000;
    expect(update(0, [{ energyUj: 95_000_000, maxUj }])).toEqual({ watts: undefined, wh: undefined });
    const wrapped = update(1_000, [{ energyUj: 5_050_000, maxUj }], 99);
    expect(wrapped.watts).toBe(10.1);
    expect(wrapped.wh).toBeCloseTo(10.05 / 3600, 12);
    const fallback = update(3_000, undefined, 36);
    expect(fallback.watts).toBe(36);
    expect(fallback.wh).toBeCloseTo((10.05 + 72) / 3600, 12);
    expect(update(4_000, [{ energyUj: 80_000_000, maxUj }])).toEqual({ watts: undefined, wh: fallback.wh });
    expect(update(5_000, [{ energyUj: 85_000_000, maxUj }]).wh).toBeCloseTo((10.05 + 72 + 5) / 3600, 12);
  });

  it("distinguishes power unavailable from a measured zero", () => {
    const update = createHostPowerAccumulator();
    expect(update(0).wh).toBeUndefined();
    expect(update(1_000).wh).toBeUndefined();
    expect(update(2_000, undefined, 0)).toEqual({ watts: 0, wh: 0 });
  });
});

describe("gpu streaming lifecycle", () => {
  it("runs a single persistent -lms 500 child and stops both processes cleanly", async () => {
    await mkdir(join(process.cwd(), ".local"), { recursive: true });
    const dir = await mkdtemp(join(process.cwd(), ".local", "gpu-fake-"));
    // .cjs keeps `require`/`__filename` available even though package.json is type=module.
    const script = join(dir, "nvidia-smi.cjs");
    const argvLog = join(dir, "argv.log");
    await writeFile(script, FAKE_NVIDIA_SMI_JS);

    const samples: Gpu[] = [];
    const processBatches: GpuProcess[][] = [];
    const logs: string[] = [];
    let resolveFrames!: () => void;
    const twoFrames = new Promise<void>((resolve) => {
      resolveFrames = resolve;
    });
    let resolveProcess!: () => void;
    const oneBatch = new Promise<void>((resolve) => {
      resolveProcess = resolve;
    });

    const stop = startGpu(
      (gpu) => {
        samples.push(gpu);
        if (samples.length >= 2) resolveFrames();
      },
      (rows) => {
        processBatches.push(rows);
        resolveProcess();
      },
      (line) => logs.push(line),
      { command: [process.execPath, script] },
    );

    try {
      const gotFrames = await Promise.race([
        twoFrames.then(() => true),
        Bun.sleep(4_000).then(() => false),
      ]);
      expect(gotFrames).toBe(true);
      const gotProcesses = await Promise.race([
        oneBatch.then(() => true),
        Bun.sleep(2_000).then(() => false),
      ]);
      expect(gotProcesses).toBe(true);

      const invocations = (await readFile(argvLog, "utf8")).trim().split("\n");
      const sampler = invocations.filter((line) => line.includes("-lms"));
      const queries = invocations.filter((line) => line.includes("--query-compute-apps"));
      expect(sampler).toHaveLength(1);
      expect(sampler[0]).toContain("-lms 500");
      expect(queries).toHaveLength(1);

      const persistentPid = Number(sampler[0]!.split(" ")[0]);
      const queryPid = Number(queries[0]!.split(" ")[0]);
      expect(Number.isFinite(persistentPid)).toBe(true);
      expect(Number.isFinite(queryPid)).toBe(true);

      const framesBeforeStop = samples.length;
      const logsBeforeStop = logs.length;
      await stop();

      // stop() already waited for both children: their PIDs are gone on return.
      expect(() => process.kill(persistentPid, 0)).toThrow();
      expect(() => process.kill(queryPid, 0)).toThrow();

      // Nothing may fire after shutdown either.
      await Bun.sleep(150);
      expect(samples.length).toBe(framesBeforeStop);
      expect(logs.length).toBe(logsBeforeStop);
      expect(samples.length).toBeGreaterThanOrEqual(2);
      expect(processBatches.length).toBeGreaterThanOrEqual(1);

      await stop(); // idempotent
    } finally {
      await stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("logs and degrades when the executable is missing", async () => {
    const logs: string[] = [];
    const stop = startGpu(
      () => {},
      () => {},
      (line) => logs.push(line),
      { command: join(process.cwd(), ".local", "no-such-nvidia-smi") },
    );
    await Bun.sleep(50);
    await stop();
    await stop();
    expect(logs.some((line) => /unavailable|exited|disabled/i.test(line))).toBe(true);
  });

  it("startHost stops idempotently when /proc is absent", async () => {
    const logs: string[] = [];
    const stop = startHost(() => {}, (line) => logs.push(line));
    expect(typeof stop).toBe("function");
    await Bun.sleep(80);
    await stop();
    await stop();
    for (const line of logs) expect(line.length).toBeGreaterThan(0);
  });
});
