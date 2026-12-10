import type { Host } from "../../types";
import { clamp, createHostPowerAccumulator, HOST_SAMPLE_INTERVAL_MS, round } from "../host-metrics";
import { openWindowsMetrics, type WindowsMetrics, type WindowsSample } from "./native";

export { HOST_SAMPLE_INTERVAL_MS };

export interface SystemTimes {
  idle: number;
  kernel: number;
  user: number;
}

/** Convert a byte count to whole MiB; negative or missing reads stay unknown. */
export function bytesToMiB(bytes: number | undefined): number | undefined {
  return bytes === undefined || !Number.isFinite(bytes) || bytes < 0 ? undefined : Math.round(bytes / 1_048_576);
}

/**
 * Busy percentage between two GetSystemTimes snapshots. Kernel time includes
 * idle time, so total = kernel + user and busy = total - idle.
 */
export function cpuPercentFromTimes(prev: SystemTimes | undefined, cur: SystemTimes | undefined): number | undefined {
  if (prev === undefined || cur === undefined) return undefined;
  const total = cur.kernel - prev.kernel + (cur.user - prev.user);
  const idle = cur.idle - prev.idle;
  if (!Number.isFinite(total) || !Number.isFinite(idle) || total <= 0) return undefined;
  return round(clamp(((total - idle) / total) * 100, 0, 100), 1);
}

/** The Windows counter reports milliwatts; expose watts like the Linux host. */
export function packageWatts(milliwatts: number | undefined): number | undefined {
  return milliwatts === undefined || !Number.isFinite(milliwatts) || milliwatts < 0
    ? undefined : milliwatts / 1000;
}

/**
 * Copy the UI power fields and their explicit state.host aliases onto the
 * sample. The accumulator returns only the values it has, so an unknown
 * reading stays absent rather than becoming zero.
 */
export function applyPower(host: Host, power: Pick<Host, "watts" | "wh">): Host {
  if (power.watts !== undefined) {
    host.watts = power.watts;
    host.cpuWatts = power.watts;
  }
  if (power.wh !== undefined) {
    host.wh = power.wh;
    host.cpuEnergyWh = power.wh;
  }
  return host;
}

/**
 * Map raw Windows counters to the shared Host shape. Windows has no load
 * average and no mlocked-memory equivalent, so those stay null (rendered —)
 * instead of being invented. Power and energy are added by the accumulator.
 */
export function hostFromSample(sample: WindowsSample, cpu: number | undefined): Host {
  const host: Host = { loadavg: null, lockedMiB: null, load: null };

  const totalMiB = bytesToMiB(sample.totalPhysBytes);
  if (totalMiB !== undefined) host.totalMiB = totalMiB;
  const availableMiB = bytesToMiB(sample.availPhysBytes);
  if (availableMiB !== undefined) {
    host.availableMiB = availableMiB;
    host.availMiB = availableMiB;
    if (totalMiB !== undefined) host.usedMiB = Math.max(0, totalMiB - availableMiB);
  }

  // Pagefile totals come straight from K32EnumPageFilesW, not from the
  // commit limit, so no percentage reconstruction is involved.
  const swapTotalMiB = bytesToMiB(sample.pagefileTotalBytes);
  if (swapTotalMiB !== undefined) host.swapTotalMiB = swapTotalMiB;
  const swapUsedMiB = bytesToMiB(sample.pagefileUsedBytes);
  if (swapUsedMiB !== undefined) host.swapUsedMiB = swapUsedMiB;

  if (cpu !== undefined && Number.isFinite(cpu)) {
    host.cpu = round(clamp(cpu, 0, 100), 1);
    host.cpuPct = host.cpu;
  }
  if (sample.actualMHz !== undefined && Number.isFinite(sample.actualMHz) && sample.actualMHz > 0) {
    host.mhz = Math.round(sample.actualMHz);
    host.cpuMHz = host.mhz;
  }
  return host;
}

/**
 * Start polling Windows host metrics through native APIs (PDH counters for
 * actual MHz, RAPL package power and pagefile usage). The returned stop
 * function is idempotent and releases the DLL/query handles.
 */
export function startHost(onSample: (host: Host) => void, log: (s: string) => void): () => Promise<void> {
  let stopped = false;
  let pending: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let metrics: WindowsMetrics | undefined;
  let prevTimes: SystemTimes | undefined;
  const updatePower = createHostPowerAccumulator();
  let lastError = "";

  const fail = (errorMessage: string) => {
    if (errorMessage !== lastError) {
      lastError = errorMessage;
      log(errorMessage);
    }
  };

  const tick = async () => {
    if (stopped || metrics === undefined) return;
    try {
      const at = performance.now();
      const sample = metrics.poll();
      if (stopped) return;

      const cpu = sample.processorUtility ?? cpuPercentFromTimes(prevTimes, sample.times);
      if (sample.times !== undefined) prevTimes = sample.times;

      const host = hostFromSample(sample, cpu);
      applyPower(host, updatePower(at, undefined, packageWatts(sample.packageMilliwatts)));

      lastError = "";
      onSample(host);
    } catch (error) {
      if (!stopped) fail(`Host metrics error: ${(error as Error).message}`);
    }
  };

  const init = (async () => {
    const opened = openWindowsMetrics(log);
    if (stopped) {
      opened?.close();
      return;
    }
    if (opened === undefined) return;
    metrics = opened;
    updatePower(performance.now());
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
    metrics?.close();
    metrics = undefined;
  };
}
