import { describe, expect, it } from "bun:test";
import { createHostPowerAccumulator } from "../src/platform/host-metrics";
import {
  applyPower,
  bytesToMiB,
  cpuPercentFromTimes,
  HOST_SAMPLE_INTERVAL_MS,
  hostFromSample,
  packageWatts,
  startHost,
} from "../src/platform/windows/host";
import { pagefileBytes, sumPackagePower, WINDOWS_HOST_COUNTERS } from "../src/platform/windows/native";

describe("windows host memory mapping", () => {
  it("maps physical memory, pagefile capacity and usage into the Host fields", () => {
    const mib = 1024 ** 2;
    const host = hostFromSample({
      totalPhysBytes: 32 * 1024 * mib,
      availPhysBytes: 12 * 1024 * mib,
      pagefileTotalBytes: 8192 * mib,
      pagefileUsedBytes: 2048 * mib,
      actualMHz: 4597.885526,
    }, 21.84);
    expect(host).toEqual({
      loadavg: null, lockedMiB: null, load: null,
      totalMiB: 32768, availableMiB: 12288, availMiB: 12288, usedMiB: 20480,
      swapTotalMiB: 8192, swapUsedMiB: 2048,
      cpu: 21.8, cpuPct: 21.8,
      mhz: 4598, cpuMHz: 4598,
    });
  });

  it("keeps missing measurements unknown and nulls load/locked", () => {
    expect(hostFromSample({}, undefined)).toEqual({ loadavg: null, lockedMiB: null, load: null });
    expect(hostFromSample({ actualMHz: 0 }, undefined)).toEqual({ loadavg: null, lockedMiB: null, load: null });
    expect(hostFromSample({ actualMHz: Number.NaN }, undefined)).toEqual({ loadavg: null, lockedMiB: null, load: null });
  });

  it("maps enumerated pagefile bytes directly", () => {
    const mib = 1024 ** 2;
    const host = hostFromSample({
      pagefileTotalBytes: 23_552 * mib,
      pagefileUsedBytes: 456.5546875 * mib,
    }, undefined);
    expect(host.swapTotalMiB).toBe(23_552);
    expect(host.swapUsedMiB).toBe(457);
    expect(hostFromSample({ pagefileTotalBytes: 2 * mib }, undefined).swapUsedMiB).toBeUndefined();
    expect(hostFromSample({ pagefileUsedBytes: mib }, undefined).swapTotalMiB).toBeUndefined();
  });

  it("turns enumerated page counts into bytes", () => {
    expect(pagefileBytes(3, 2, 4096)).toEqual({ total: 12_288, used: 8192 });
    expect(pagefileBytes(0, 0, 4096)).toEqual({ total: 0, used: 0 });
    expect(pagefileBytes(-1, 0, 4096)).toBeUndefined();
    expect(pagefileBytes(1, 1, 0)).toBeUndefined();
    expect(pagefileBytes(1, 1, Number.NaN)).toBeUndefined();
  });

  it("converts bytes to whole MiB", () => {
    expect(bytesToMiB(1_048_576)).toBe(1);
    expect(bytesToMiB(1_048_575)).toBe(1);
    expect(bytesToMiB(0)).toBe(0);
    expect(bytesToMiB(-1)).toBeUndefined();
    expect(bytesToMiB(Number.NaN)).toBeUndefined();
    expect(bytesToMiB(undefined)).toBeUndefined();
  });
});

describe("windows host CPU times", () => {
  it("computes busy time without double-counting idle in kernel time", () => {
    const prev = { idle: 1_000, kernel: 2_000, user: 1_000 };
    const cur = { idle: 1_500, kernel: 2_500, user: 1_500 };
    // 1000 total ticks, 500 idle -> 50%.
    expect(cpuPercentFromTimes(prev, cur)).toBe(50);
    // Kernel delta includes idle, so this is 1500 total with 500 idle.
    expect(cpuPercentFromTimes({ idle: 0, kernel: 0, user: 0 }, { idle: 500, kernel: 1_500, user: 0 })).toBe(66.7);
  });

  it("degrades when there is no usable interval", () => {
    expect(cpuPercentFromTimes(undefined, { idle: 0, kernel: 1, user: 1 })).toBeUndefined();
    expect(cpuPercentFromTimes({ idle: 0, kernel: 1, user: 1 }, undefined)).toBeUndefined();
    expect(cpuPercentFromTimes({ idle: 5, kernel: 5, user: 5 }, { idle: 5, kernel: 5, user: 5 })).toBeUndefined();
  });
});

describe("windows host package power", () => {
  it("converts the RAPL Power counter's milliwatts to watts", () => {
    expect(packageWatts(81_343.321302)).toBeCloseTo(81.343321302, 9);
    expect(packageWatts(0)).toBe(0);
    expect(packageWatts(undefined)).toBeUndefined();
    expect(packageWatts(Number.NaN)).toBeUndefined();
    expect(packageWatts(-1)).toBeUndefined();
  });

  it("adds the explicit state.host power aliases while keeping the UI fields", () => {
    const host = hostFromSample({}, undefined);
    applyPower(host, { watts: 14.8, wh: 0.004 });
    expect(host).toMatchObject({ watts: 14.8, cpuWatts: 14.8, wh: 0.004, cpuEnergyWh: 0.004 });
    expect(applyPower({}, {})).toEqual({});
  });

  it("queries every actual package through a package-only wildcard", () => {
    expect(WINDOWS_HOST_COUNTERS.powerPattern).toBe("\\Energy Meter(RAPL_Package*_PKG)\\Power");
    expect(WINDOWS_HOST_COUNTERS.powerPattern).not.toMatch(/PP0|PP1|DRAM|TOTAL/i);
    expect(WINDOWS_HOST_COUNTERS.frequency).toContain("Actual Frequency");
    expect(WINDOWS_HOST_COUNTERS.utility).toContain("% Processor Utility");
    expect(HOST_SAMPLE_INTERVAL_MS).toBe(1_000);
  });

  it("sums every package value and rejects a partial or invalid array", () => {
    const item = (status: number, milliwatts: number) => {
      const buffer = Buffer.alloc(24);
      buffer.writeUInt32LE(status, 8);
      buffer.writeDoubleLE(milliwatts, 16);
      return buffer;
    };
    expect(sumPackagePower(Buffer.concat([item(0, 30_000), item(1, 50_000)]), 2)).toBe(80_000);
    expect(sumPackagePower(item(0xC0000BC6, 1), 1)).toBeUndefined();
    expect(sumPackagePower(item(0, -1), 1)).toBeUndefined();
    expect(sumPackagePower(item(0, 1), 2)).toBeUndefined();
    expect(sumPackagePower(Buffer.alloc(0), 0)).toBeUndefined();
  });

  it("accumulates package watt-hours from successive milliwatt samples", () => {
    const update = createHostPowerAccumulator();
    expect(update(0, undefined, packageWatts(81_343))).toEqual({ watts: 81.3, wh: undefined });
    const second = update(1_000, undefined, packageWatts(100_000));
    expect(second.watts).toBe(100);
    expect(second.wh).toBeCloseTo(100 / 3_600, 12);
    const third = update(2_000, undefined, packageWatts(50_000));
    expect(third.wh).toBeCloseTo(150 / 3_600, 12);
    expect(update(3_000, undefined, undefined).wh).toBeCloseTo(150 / 3_600, 12);
  });
});

describe("windows host lifecycle", () => {
  it("stops idempotently and degrades when the native probes are unavailable", async () => {
    const logs: string[] = [];
    const stop = startHost(() => {}, (line) => logs.push(line));
    expect(typeof stop).toBe("function");
    await Bun.sleep(30);
    await stop();
    await stop();
    if (process.platform !== "win32") {
      expect(logs.some((line) => /Windows host metrics require Windows/.test(line))).toBe(true);
    }
  });
});
