import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Host } from "../types";

/** Host sampling interval. CPU and RAPL are rates, so a full second is a good window. */
export const HOST_SAMPLE_INTERVAL_MS = 1_000;

const PROC_MEMINFO = "/proc/meminfo";
const PROC_LOADAVG = "/proc/loadavg";
const PROC_STAT = "/proc/stat";
const PROC_CPUINFO = "/proc/cpuinfo";
const POWER_CAP = "/sys/class/powercap";
const HWMON = "/sys/class/hwmon";
const CPU_ROOT = "/sys/devices/system/cpu";

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function toMiB(kb: number | undefined): number | undefined {
  return kb === undefined || !Number.isFinite(kb) ? undefined : Math.round(kb / 1024);
}

/**
 * Parse `/proc/meminfo` (values are kB) into the Host memory fields. Only keys
 * that are present are set, so absent measurements stay unknown rather than 0.
 */
export function parseMeminfo(text: string): Partial<Host> {
  const values = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Za-z_()0-9]+):\s*(\d+)\s*kB\s*$/.exec(line.trim());
    if (match) values.set(match[1], Number(match[2]));
  }

  const host: Partial<Host> = {};
  const total = toMiB(values.get("MemTotal"));
  if (total !== undefined) host.totalMiB = total;
  const available = toMiB(values.get("MemAvailable"));
  if (available !== undefined) host.availableMiB = available;
  const swapTotal = toMiB(values.get("SwapTotal"));
  if (swapTotal !== undefined) host.swapTotalMiB = swapTotal;
  const swapFree = values.get("SwapFree");
  if (swapTotal !== undefined && swapFree !== undefined) {
    host.swapUsedMiB = Math.max(0, swapTotal - Math.round(swapFree / 1024));
  }
  const locked = toMiB(values.get("Mlocked"));
  if (locked !== undefined) host.lockedMiB = locked;

  return host;
}

/**
 * Parse the 1/5/15-minute averages from `/proc/loadavg`. The trailing run-queue
 * fields (`running/total`, last pid) are ignored; malformed input stays unknown.
 */
export function parseLoadavg(text: string): [number, number, number] | undefined {
  const nums = text.trim().split(/\s+/).slice(0, 3).map(Number);
  if (nums.length < 3 || nums.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  return [nums[0]!, nums[1]!, nums[2]!];
}

export interface CpuTimes {
  user: number;
  nice: number;
  system: number;
  idle: number;
  iowait: number;
  irq: number;
  softirq: number;
  steal: number;
}

/** Parse the aggregate `cpu` line of `/proc/stat` (jiffies). */
export function parseProcStat(text: string): CpuTimes | undefined {
  const line = /^cpu\s+(.+)$/m.exec(text);
  if (!line) return undefined;
  const nums = line[1].trim().split(/\s+/).map(Number);
  if (nums.length < 4 || nums.some((n) => !Number.isFinite(n))) return undefined;
  return {
    user: nums[0] ?? 0,
    nice: nums[1] ?? 0,
    system: nums[2] ?? 0,
    idle: nums[3] ?? 0,
    iowait: nums[4] ?? 0,
    irq: nums[5] ?? 0,
    softirq: nums[6] ?? 0,
    steal: nums[7] ?? 0,
  };
}

function cpuTotal(t: CpuTimes): number {
  return t.user + t.nice + t.system + t.idle + t.iowait + t.irq + t.softirq + t.steal;
}

/**
 * CPU utilization percent between two `/proc/stat` snapshots. `guest`/`guest_nice`
 * are intentionally excluded because the kernel already counts them in user/nice.
 */
export function cpuUtilization(prev: CpuTimes, cur: CpuTimes): number | undefined {
  const totalDelta = cpuTotal(cur) - cpuTotal(prev);
  if (totalDelta <= 0) return undefined;
  const idleDelta = cur.idle + cur.iowait - (prev.idle + prev.iowait);
  const busyDelta = totalDelta - idleDelta;
  return round(clamp((busyDelta / totalDelta) * 100, 0, 100), 1);
}

/** Average of the per-core `cpu MHz` lines in `/proc/cpuinfo`, rounded to MHz. */
export function parseCpuInfoMhz(text: string): number | undefined {
  const values: number[] = [];
  const re = /^\s*cpu\s+MHz\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*$/gm;
  for (const match of text.matchAll(re)) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > 0) values.push(value);
  }
  if (values.length === 0) return undefined;
  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

export interface RaplReading {
  /** Cumulative energy in microjoules. */
  energyUj: number;
  /** Counter width for wraparound, 0 when the kernel does not report it. */
  maxUj: number;
}

/**
 * Energy delta in microjoules, correcting a counter wraparound with the reported
 * range. Returns undefined when the counter went backwards and no range lets us
 * recover it: the caller degrades to "watts unknown" instead of a huge spike.
 */
export function raplDelta(prev: RaplReading, cur: RaplReading): number | undefined {
  if (!Number.isFinite(prev.energyUj) || !Number.isFinite(cur.energyUj)) return undefined;
  let delta = cur.energyUj - prev.energyUj;
  if (delta < 0) {
    const max = Math.max(prev.maxUj || 0, cur.maxUj || 0);
    if (max > 0) delta += max;
  }
  return delta >= 0 ? delta : undefined;
}

function packageEnergyUj(prev: RaplReading[], cur: RaplReading[]): number | undefined {
  if (prev.length === 0 || prev.length !== cur.length) return undefined;
  let totalUj = 0;
  for (let i = 0; i < cur.length; i += 1) {
    const delta = raplDelta(prev[i], cur[i]);
    if (delta === undefined) return undefined;
    totalUj += delta;
  }
  return totalUj;
}

/** Package power in watts across one or more RAPL packages over `dtMs`. */
export function raplWatts(prev: RaplReading[], cur: RaplReading[], dtMs: number): number | undefined {
  const uj = packageEnergyUj(prev, cur);
  return uj === undefined || !(dtMs > 0) ? undefined : uj / (dtMs * 1000);
}

/** Prefer exact counter deltas; account for each interval at most once. */
export function createHostPowerAccumulator() {
  let previous: { at: number; rapl?: RaplReading[] } | undefined;
  let wh: number | undefined;
  return (at: number, rapl?: RaplReading[], fallbackWatts?: number): Pick<Host, "watts" | "wh"> => {
    const dt = previous === undefined ? 0 : at - previous.at;
    const uj = dt > 0 && previous?.rapl && rapl ? packageEnergyUj(previous.rapl, rapl) : undefined;
    const watts = uj === undefined ? fallbackWatts : uj / (dt * 1000);
    if (watts !== undefined && dt > 0) {
      const delta = uj === undefined ? watts * dt / 3_600_000 : uj / 3_600_000_000;
      wh = (wh ?? 0) + delta;
    }
    previous = { at, rapl };
    return { watts: watts === undefined ? undefined : round(watts, 1), wh };
  };
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

async function discoverRaplPackages(): Promise<string[]> {
  try {
    const entries = await readdir(POWER_CAP);
    // Prefer the MSR view; the MMIO mirror of the same packages would double count.
    const msr = entries.filter((entry) => /^intel-rapl:\d+$/.test(entry));
    const mmio = entries.filter((entry) => /^intel-rapl-mmio:\d+$/.test(entry));
    for (const zones of [msr, mmio]) {
      const paths = zones.map((entry) => join(POWER_CAP, entry));
      const names = await Promise.all(paths.map((path) => readText(join(path, "name"))));
      const packages = paths.filter((_, i) => names[i] === undefined || names[i]?.trim().startsWith("package-"));
      if (packages.length > 0) return packages;
    }
    if (entries.includes("amd_energy")) return [join(POWER_CAP, "amd_energy")];
    return [];
  } catch {
    return [];
  }
}

async function discoverCpuPowerMonitors(): Promise<string[]> {
  const entries = await readdir(HWMON).catch(() => []);
  const dirs = entries.map((entry) => join(HWMON, entry));
  const names = await Promise.all(dirs.map((dir) => readText(join(dir, "name"))));
  // Only use a CPU package sensor; other hwmon power inputs can be GPUs or board rails.
  return dirs.filter((_, i) => names[i]?.trim() === "fam15h_power");
}

async function readCpuWatts(packages: string[], monitors: string[]): Promise<number | undefined> {
  const inputs = packages.length > 0
    ? await Promise.all(packages.map((dir) => readText(join(dir, "power_uw")))) : [];
  const sum = (values: (string | undefined)[]) => {
    const readings = values.map((value) => Number(value?.trim() || NaN));
    return readings.length && readings.every((value) => Number.isFinite(value) && value >= 0)
      ? readings.reduce((total, value) => total + value, 0) / 1e6 : undefined;
  };
  return sum(inputs) ?? sum(await Promise.all(monitors.map(async (dir) =>
    await readText(join(dir, "power1_input")) ?? await readText(join(dir, "power1_average")))));
}

async function readRapl(paths: string[]): Promise<RaplReading[] | undefined> {
  if (paths.length === 0) return undefined;
  const readings: RaplReading[] = [];
  for (const dir of paths) {
    const energyText = await readText(join(dir, "energy_uj"));
    if (energyText === undefined || !energyText.trim()) return []; // Never pair different packages across a gap.
    const energyUj = Number(energyText.trim());
    if (!Number.isFinite(energyUj)) return [];
    const maxText = await readText(join(dir, "max_energy_range_uj"));
    const maxUj = maxText === undefined ? 0 : Number(maxText.trim());
    readings.push({ energyUj, maxUj: Number.isFinite(maxUj) ? maxUj : 0 });
  }
  return readings;
}

async function readCpuMhz(): Promise<number | undefined> {
  const cpuinfo = await readText(PROC_CPUINFO);
  if (cpuinfo !== undefined) {
    const mhz = parseCpuInfoMhz(cpuinfo);
    if (mhz !== undefined) return mhz;
  }
  // ARM and some x86 kernels omit "cpu MHz" from /proc/cpuinfo; fall back to cpufreq.
  try {
    const entries = await readdir(CPU_ROOT);
    let sum = 0;
    let count = 0;
    for (const entry of entries) {
      if (!/^cpu\d+$/.test(entry)) continue;
      const text = await readText(join(CPU_ROOT, entry, "cpufreq", "scaling_cur_freq"));
      if (text === undefined) continue;
      const khz = Number(text.trim());
      if (Number.isFinite(khz) && khz > 0) {
        sum += khz;
        count += 1;
      }
    }
    return count > 0 ? Math.round(sum / count / 1000) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Start polling host metrics (memory, CPU utilization/frequency and RAPL power).
 * Returns an idempotent async stop function. A missing `/proc` (non-Linux) logs
 * once and disables host monitoring instead of throwing.
 */
export function startHost(onSample: (host: Host) => void, log: (s: string) => void): () => Promise<void> {
  let stopped = false;
  let pending: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let prevCpu: CpuTimes | undefined;
  const updatePower = createHostPowerAccumulator();
  let raplPaths: string[] = [];
  let powerMonitors: string[] = [];
  let raplWarned = false;
  let lastError = "";

  const fail = (message: string) => {
    if (message !== lastError) {
      lastError = message;
      log(message);
    }
  };

  const tick = async () => {
    if (stopped) return;
    try {
      const at = performance.now();
      const [memText, loadText, statText, mhz, rapl, fallbackWatts] = await Promise.all([
        readText(PROC_MEMINFO),
        readText(PROC_LOADAVG),
        readText(PROC_STAT),
        readCpuMhz(),
        readRapl(raplPaths),
        readCpuWatts(raplPaths, powerMonitors),
      ]);
      if (stopped) return;

      const host: Host = {};
      if (memText !== undefined) Object.assign(host, parseMeminfo(memText));
      if (loadText !== undefined) {
        const loadavg = parseLoadavg(loadText);
        if (loadavg !== undefined) host.loadavg = loadavg;
      }

      if (statText !== undefined) {
        const cur = parseProcStat(statText);
        if (cur !== undefined) {
          if (prevCpu !== undefined) {
            const cpu = cpuUtilization(prevCpu, cur);
            if (cpu !== undefined) host.cpu = cpu;
          }
          prevCpu = cur;
        }
      }

      if (mhz !== undefined) host.mhz = mhz;

      if (raplPaths.length > 0 && rapl !== undefined && rapl.length === 0 && !raplWarned) {
        raplWarned = true;
        log("RAPL energy counters unreadable; using CPU power sensor if available");
      }
      Object.assign(host, updatePower(at, rapl, fallbackWatts));

      lastError = "";
      onSample(host);
    } catch (error) {
      if (!stopped) fail(`Host metrics error: ${(error as Error).message}`);
    }
  };

  const init = (async () => {
    const stat = await readText(PROC_STAT);
    if (stopped) return;
    if (stat === undefined) {
      log("Host metrics unavailable (/proc/stat missing); host monitoring disabled");
      return;
    }
    prevCpu = parseProcStat(stat);
    [raplPaths, powerMonitors] = await Promise.all([discoverRaplPackages(), discoverCpuPowerMonitors()]);
    if (stopped) return;
    if (raplPaths.length === 0 && powerMonitors.length === 0) {
      log("RAPL energy counters unavailable; CPU power disabled");
    }
    const at = performance.now();
    updatePower(at, await readRapl(raplPaths));

    if (stopped) return;
    timer = setInterval(() => {
      pending ??= tick().finally(() => { pending = undefined; });
    }, HOST_SAMPLE_INTERVAL_MS);
  })();

  return async () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    await init;
    await pending;
  };
}
