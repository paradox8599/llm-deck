import { dlopen, JSCallback, read } from "bun:ffi";
import { join } from "node:path";

/**
 * Language-neutral counter paths. RAPL exposes one `_PKG` instance per CPU
 * package; PP0/PP1 (cores/uncore) and DRAM are sub-rails and would double
 * count, and any `_Total` rollup is excluded too. The Power counter reports
 * milliwatts. Packages are discovered with a wildcard so multi-socket hosts
 * sum every real package instead of only Package0.
 */
export const WINDOWS_HOST_COUNTERS = {
  utility: "\\Processor Information(_Total)\\% Processor Utility",
  frequency: "\\Processor Information(_Total)\\Actual Frequency",
  powerPattern: "\\Energy Meter(RAPL_Package*_PKG)\\Power",
} as const;

export type CounterKey = Exclude<keyof typeof WINDOWS_HOST_COUNTERS, "powerPattern">;

const COUNTER_FAILURE: Record<CounterKey, string> = {
  utility: "Processor Utility counter unavailable; CPU utilization falls back to system times",
  frequency: "CPU Actual Frequency counter unavailable; frequency disabled",
};

/** PDH_FMT_DOUBLE; the counter's own unit is preserved (mW for RAPL power). */
const PDH_FMT_DOUBLE = 0x00000200;
const PDH_CSTATUS_VALID_DATA = 0;
const PDH_CSTATUS_NEW_DATA = 1;
/** PDH_MORE_DATA: the first PdhGetFormattedCounterArrayW call reports the size. */
const PDH_MORE_DATA = 0x800007d2 | 0;
/** PDH_FMT_COUNTERVALUE_ITEM_W: LPWSTR name (8) + DWORD status + 8-byte union. */
const FMT_COUNTERVALUE_ITEM_BYTES = 24;

/**
 * Sum the package power values from a PDH_FMT_COUNTERVALUE_ITEM_W array.
 * The wildcard path already restricts the array to `_PKG` instances; a
 * partial sum is rejected so the total is either every package or unknown.
 */
export function sumPackagePower(buffer: Buffer, count: number): number | undefined {
  if (count <= 0) return undefined;
  let total = 0;
  for (let i = 0; i < count; i++) {
    const base = i * FMT_COUNTERVALUE_ITEM_BYTES;
    if (base + FMT_COUNTERVALUE_ITEM_BYTES > buffer.length) return undefined;
    const counterStatus = buffer.readUInt32LE(base + 8);
    if (counterStatus !== PDH_CSTATUS_VALID_DATA && counterStatus !== PDH_CSTATUS_NEW_DATA) return undefined;
    const milliwatts = buffer.readDoubleLE(base + 16);
    if (!Number.isFinite(milliwatts) || milliwatts < 0) return undefined;
    total += milliwatts;
  }
  return total;
}

/**
 * ENUM_PAGE_FILE_INFORMATION reports TotalSize/TotalInUse in pages; multiply
 * both by the system page size. Missing or nonsensical counts stay unknown.
 */
export function pagefileBytes(totalPages: number, usedPages: number, pageSize: number): { total: number; used: number } | undefined {
  if (!Number.isFinite(totalPages) || !Number.isFinite(usedPages) || !Number.isFinite(pageSize)
    || totalPages < 0 || usedPages < 0 || pageSize <= 0) return undefined;
  return { total: totalPages * pageSize, used: usedPages * pageSize };
}

export interface WindowsSample {
  /** `Processor Information(_Total)\% Processor Utility`, may exceed 100 on turbo. */
  processorUtility?: number;
  /** 100 ns system counters, used when the utility counter is unavailable. */
  times?: { idle: number; kernel: number; user: number };
  /** `Actual Frequency`, in MHz. */
  actualMHz?: number;
  /** Sum of every `RAPL_Package*_PKG\Power` instance, in milliwatts. */
  packageMilliwatts?: number;
  /** Bytes across all pagefiles, summed from ENUM_PAGE_FILE_INFORMATION. */
  pagefileTotalBytes?: number;
  pagefileUsedBytes?: number;
  totalPhysBytes?: number;
  availPhysBytes?: number;
}

export interface WindowsMetrics {
  poll(): WindowsSample;
  close(): void;
}

function loadKernel(system32: string) {
  return dlopen(join(system32, "kernel32.dll"), {
    GlobalMemoryStatusEx: { args: ["ptr"], returns: "i32" },
    GetSystemTimes: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
    GetSystemInfo: { args: ["ptr"], returns: "void" },
    K32EnumPageFilesW: { args: ["ptr", "ptr"], returns: "i32" },
  });
}
type Kernel32 = ReturnType<typeof loadKernel>;

/**
 * PDH handles (PDH_HQUERY/PDH_HCOUNTER) are 64-bit values. Bun's `u64`
 * argument type carries them as number|bigint, so the handle stores below are
 * bigint without a `ptr`/bigint double assertion.
 */
function loadPdh(system32: string) {
  return dlopen(join(system32, "pdh.dll"), {
    PdhOpenQueryW: { args: ["ptr", "u64", "ptr"], returns: "i32" },
    PdhAddEnglishCounterW: { args: ["u64", "ptr", "u64", "ptr"], returns: "i32" },
    PdhCollectQueryData: { args: ["u64"], returns: "i32" },
    PdhGetFormattedCounterValue: { args: ["u64", "u32", "ptr", "ptr"], returns: "i32" },
    PdhGetFormattedCounterArrayW: { args: ["u64", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
    PdhCloseQuery: { args: ["u64"], returns: "i32" },
  });
}
type Pdh = ReturnType<typeof loadPdh>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusHex(status: number): string {
  return `0x${(status >>> 0).toString(16)}`;
}

// MEMORYSTATUSEX is fixed width: DWORD dwLength/dwMemoryLoad, then DWORDLONGs.
const MEMORYSTATUSEX_BYTES = 64;
// PDH_FMT_COUNTERVALUE: DWORD CStatus, then an 8-byte aligned union.
const FMT_COUNTERVALUE_BYTES = 16;

function readMemory(kernel: Kernel32): Pick<WindowsSample, "totalPhysBytes" | "availPhysBytes"> | undefined {
  const buffer = new ArrayBuffer(MEMORYSTATUSEX_BYTES);
  const view = new DataView(buffer);
  view.setUint32(0, MEMORYSTATUSEX_BYTES, true);
  if (!kernel.symbols.GlobalMemoryStatusEx(new Uint8Array(buffer))) return undefined;
  return {
    totalPhysBytes: Number(view.getBigUint64(8, true)),
    availPhysBytes: Number(view.getBigUint64(16, true)),
  };
}

function readTimes(kernel: Kernel32): WindowsSample["times"] | undefined {
  const idle = new BigUint64Array(1);
  const kernelTime = new BigUint64Array(1);
  const user = new BigUint64Array(1);
  if (!kernel.symbols.GetSystemTimes(idle, kernelTime, user)) return undefined;
  return { idle: Number(idle[0]), kernel: Number(kernelTime[0]), user: Number(user[0]) };
}

/**
 * Open the native Windows host probes. Returns undefined (after logging once)
 * when kernel32 cannot be loaded, the only failure that disables all metrics.
 * A missing PDH or counter leaves the other probes working.
 */
export function openWindowsMetrics(log: (message: string) => void): WindowsMetrics | undefined {
  if (process.platform !== "win32") {
    log("Windows host metrics require Windows; host monitoring disabled");
    return undefined;
  }
  const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  let kernel: Kernel32;
  try {
    kernel = loadKernel(system32);
  } catch (error) {
    log(`Host metrics unavailable (kernel32: ${message(error)})`);
    return undefined;
  }

  // GetSystemInfo only needs the fixed-size SYSTEM_INFO; dwPageSize is at +4.
  const sysInfo = Buffer.alloc(48);
  kernel.symbols.GetSystemInfo(sysInfo);
  const pageSize = sysInfo.readUInt32LE(4);
  let pagefileFiles = 0;
  let pagefileTotalPages = 0;
  let pagefileUsedPages = 0;
  let pagefileCallback: JSCallback | undefined;
  if (pageSize > 0) {
    try {
      pagefileCallback = new JSCallback((_context, info) => {
        pagefileFiles += 1;
        pagefileTotalPages += Number(read.u64(info, 8));
        pagefileUsedPages += Number(read.u64(info, 16));
        return 1;
      }, { args: ["ptr", "ptr", "ptr"], returns: "i32" });
    } catch (error) {
      log(`Pagefile enumeration unavailable (${message(error)}); swap metrics disabled`);
    }
  } else {
    log("Pagefile enumeration unavailable (page size 0); swap metrics disabled");
  }

  let pdh: Pdh | undefined;
  try {
    pdh = loadPdh(system32);
  } catch (error) {
    log(`CPU counters unavailable (pdh: ${message(error)}); sampling memory and CPU time only`);
  }

  let query: bigint | undefined;
  let powerCounter: bigint | undefined;
  const counters: Partial<Record<CounterKey, bigint>> = {};
  if (pdh) {
    const out = new BigUint64Array(1);
    const status = pdh.symbols.PdhOpenQueryW(null, 0n, out);
    if (status !== 0) {
      log(`CPU counters unavailable (PdhOpenQuery ${statusHex(status)})`);
    } else {
      query = out[0];
      for (const key of Object.keys(COUNTER_FAILURE) as CounterKey[]) {
        const path = Buffer.from(`${WINDOWS_HOST_COUNTERS[key]}\0`, "utf16le");
        const counter = new BigUint64Array(1);
        const added = pdh.symbols.PdhAddEnglishCounterW(query, path, 0n, counter);
        if (added !== 0) {
          log(`${COUNTER_FAILURE[key]} (PdhAddEnglishCounter ${statusHex(added)})`);
          continue;
        }
        counters[key] = counter[0];
      }
      // One wildcard counter; the formatted array returns every package.
      const power = new BigUint64Array(1);
      const added = pdh.symbols.PdhAddEnglishCounterW(
        query, Buffer.from(`${WINDOWS_HOST_COUNTERS.powerPattern}\0`, "utf16le"), 0n, power,
      );
      if (added !== 0) {
        log(`RAPL package power counter unavailable; package power disabled (PdhAddEnglishCounter ${statusHex(added)})`);
      } else {
        powerCounter = power[0];
      }
      // Prime rate counters so the first tick already has a valid interval.
      pdh.symbols.PdhCollectQueryData(query);
    }
  }

  const value = new Uint8Array(FMT_COUNTERVALUE_BYTES);
  const view = new DataView(value.buffer);
  const readCounter = (handle: bigint | undefined): number | undefined => {
    const api = pdh;
    if (!api || query === undefined || handle === undefined) return undefined;
    view.setUint32(0, 0xffffffff, true);
    view.setFloat64(8, Number.NaN, true);
    const status = api.symbols.PdhGetFormattedCounterValue(handle, PDH_FMT_DOUBLE, null, value);
    if (status !== 0) return undefined;
    const counterStatus = view.getUint32(0, true);
    if (counterStatus !== PDH_CSTATUS_VALID_DATA && counterStatus !== PDH_CSTATUS_NEW_DATA) return undefined;
    const reading = view.getFloat64(8, true);
    return Number.isFinite(reading) ? reading : undefined;
  };
  const readPower = (): number | undefined => {
    const api = pdh;
    if (!api || query === undefined || powerCounter === undefined) return undefined;
    // The instance count can change between the sizing and data calls; retry.
    for (let attempt = 0; attempt < 2; attempt++) {
      const size = new Uint32Array(1);
      const count = new Uint32Array(1);
      const sized = api.symbols.PdhGetFormattedCounterArrayW(powerCounter, PDH_FMT_DOUBLE, size, count, null);
      if (sized !== PDH_MORE_DATA && sized !== 0) return undefined;
      if (size[0] === 0 || count[0] === 0) return undefined;
      const buffer = Buffer.alloc(size[0]);
      const readStatus = api.symbols.PdhGetFormattedCounterArrayW(powerCounter, PDH_FMT_DOUBLE, size, count, buffer);
      if (readStatus === 0) return sumPackagePower(buffer, count[0]);
      if (readStatus !== PDH_MORE_DATA) return undefined;
    }
    return undefined;
  };

  let closed = false;
  return {
    poll() {
      const sample: WindowsSample = {};
      Object.assign(sample, readMemory(kernel) ?? {});
      const times = readTimes(kernel);
      if (times !== undefined) sample.times = times;
      if (pagefileCallback !== undefined && pageSize > 0) {
        pagefileFiles = 0;
        pagefileTotalPages = 0;
        pagefileUsedPages = 0;
        if (kernel.symbols.K32EnumPageFilesW(pagefileCallback.ptr, null)) {
          const bytes = pagefileBytes(pagefileTotalPages, pagefileUsedPages, pageSize);
          if (pagefileFiles > 0 && bytes !== undefined) {
            sample.pagefileTotalBytes = bytes.total;
            sample.pagefileUsedBytes = bytes.used;
          }
        }
      }
      if (pdh && query !== undefined && pdh.symbols.PdhCollectQueryData(query) === 0) {
        const utility = readCounter(counters.utility);
        if (utility !== undefined) sample.processorUtility = utility;
        const frequency = readCounter(counters.frequency);
        if (frequency !== undefined) sample.actualMHz = frequency;
        const power = readPower();
        if (power !== undefined) sample.packageMilliwatts = power;
      }
      return sample;
    },
    close() {
      if (closed) return;
      closed = true;
      pagefileCallback?.close();
      if (pdh && query !== undefined) {
        try {
          pdh.symbols.PdhCloseQuery(query);
        } catch {
          // Closing is best effort; the process is exiting or the host stopped.
        }
      }
      query = undefined;
      pdh?.close();
      kernel.close();
    },
  };
}
