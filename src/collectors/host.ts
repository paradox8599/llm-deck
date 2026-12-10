import type { Host } from "../types";
import { platform } from "../platform";

// The Linux parsers stay exported because they are platform-neutral pure
// functions (and the host parser tests exercise them directly).
export { createHostPowerAccumulator, cpuUtilization, parseCpuInfoMhz, parseLoadavg,
  parseMeminfo, parseProcStat, raplDelta, raplWatts, HOST_SAMPLE_INTERVAL_MS } from "../platform/linux/host";
export type { CpuTimes, RaplReading } from "../platform/linux/host";

/** Host sampling entry point; the platform backend decides how to read it. */
export function startHost(onSample: (host: Host) => void, log: (s: string) => void): () => Promise<void> {
  return platform.startHost(onSample, log);
}
