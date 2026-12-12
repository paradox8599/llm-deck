/** Times are Unix milliseconds. Missing measurements are unknown, never zero. */
export type Status = "Done" | "Error" | "Stopped" | "Trunc";
export type Period = "session" | "today" | "7d" | "all";
export interface RequestRow {
  id: string;
  model: string;
  ended: number;
  status: Status;
  durationMs?: number;
  input?: number;
  output?: number;
  cached?: number;
  prefill?: number;
  decode?: number;
  prefillMs?: number;
  decodeMs?: number;
  mtp?: number; // fraction, 0..1
  http?: number;
  path?: string;
  engineId?: string;
}
export interface EngineRecord extends Omit<RequestRow, "id" | "status"> {
  engineId: string;
  status?: Status;
}
export interface Gpu {
  name?: string; util?: number; bandwidth?: number;
  usedMiB?: number; totalMiB?: number; temp?: number; peakTemp?: number;
  fan?: number; watts?: number; limitW?: number; coreMHz?: number; memMHz?: number;
  pcie?: string; throttleMask?: string; limitedPct?: number; wh?: number;
}
export interface Host {
  cpu?: number; mhz?: number; watts?: number; totalMiB?: number;
  /** CPU package energy accumulated in this session, in Wh. */
  wh?: number;
  availableMiB?: number; swapUsedMiB?: number; swapTotalMiB?: number;
  /** Mlocked memory; null on platforms without it. */
  lockedMiB?: number | null;
  /** 1/5/15-minute run-queue averages from /proc/loadavg; null where unsupported. */
  loadavg?: [number, number, number] | null;
  /** Explicit state.host aliases; the UI keeps using the fields above. */
  cpuPct?: number;
  cpuMHz?: number;
  cpuWatts?: number;
  cpuEnergyWh?: number;
  availMiB?: number;
  usedMiB?: number;
  /** Run-queue averages under the state.host name; null where unsupported. */
  load?: [number, number, number] | null;
}
export interface GpuProcess { pid: number; name: string; mib?: number; gpu?: number }
export interface Engine {
  online: boolean; model?: string; phase?: string; prefill?: number; decode?: number;
  backend?: string;
  task?: {
    input?: number; cached?: number; output?: number; outputLimit?: number;
    prefilled?: number; elapsedMs?: number; accepted?: number; drafted?: number;
    slots?: number; slotsTotal?: number; queued?: number;
    context?: number; kvUsed?: number; kvTotal?: number;
    /** Configured VRAM positions per layer; not the number of occupied tokens. */
    kvResident?: number;
  };
  mtp?: number; cache: string[];
}
/**
 * Optional per-request detail that the durable schema does not store.
 *
 * Only a simulated session can provide it; a real collector leaves the field
 * absent, so the UI must render every missing count as unknown (`—`) instead of
 * deriving it from a percentage.
 */
export interface RequestDetail {
  /** Speculative tokens the engine actually accepted. */
  accepted?: number;
  /** Draft tokens generated for verification (the acceptance-rate denominator). */
  generated?: number;
  /** Number of saved checkpoints. */
  checkpoints?: number;
  /** Total size of those checkpoints in MiB. */
  checkpointMiB?: number;
}
export interface Snapshot {
  started: number; service: string; tunnel?: string; gpu: Gpu; host: Host; engine: Engine;
  /** Address the service is expected to listen on; absent in a simulated session. */
  listen?: string;
  /** How this session runs the service: managed, attached or simulated. */
  mode?: string;
  processes: GpuProcess[]; logs: string[];
  events?: string[];
  /** Simulated-only lookup keyed by request id; absent in a real session. */
  requestDetail?: (id: string) => RequestDetail | undefined;
}
export type Metric = "kvPct" | "mtp" | "gpu" | "bandwidth" | "coreMHz" | "watts" | "temp" | "fan"
  | "cpu" | "cpuWatts" | "ramGiB" | "swapGiB" | "decode" | "vramGiB";
export type Point = { at: number; requestCompletion?: true } & Partial<Record<Metric, number>>;
