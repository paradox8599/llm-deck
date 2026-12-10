import type { ReadableSubprocess } from "bun";
import { win32 } from "node:path";
import { platform } from "../platform";
import type { Gpu, GpuProcess } from "../types";

/** nvidia-smi's own sampling loop cadence; one long-lived child, never re-spawned per frame. */
export const GPU_SAMPLE_INTERVAL_MS = 500;
/** The process leaderboard is heavier (nvidia-smi scans /proc), so query it less often. */
export const GPU_PROCESS_INTERVAL_MS = 5_000;

/**
 * Order of the columns passed to `nvidia-smi --query-gpu`. The parser depends on
 * this exact order, so keep command and parser in sync through this constant.
 */
export const GPU_QUERY_FIELDS = [
  "name",
  "utilization.gpu",
  "utilization.memory",
  "memory.used",
  "memory.total",
  "temperature.gpu",
  "fan.speed",
  "power.draw",
  "power.limit",
  "clocks.current.graphics",
  "clocks.current.memory",
  "pcie.link.gen.current",
  "pcie.link.width.current",
  "pcie.link.gen.max",
  "pcie.link.width.max",
  "clocks_throttle_reasons.active",
] as const;

/**
 * `clocks_throttle_reasons.active` is a bitmask. Bits that describe benign states
 * (idle / clocks set by the application or display) are not "throttling".
 */
export const THROTTLE_GPU_IDLE = 0x1;
export const THROTTLE_APPS_CLOCKS = 0x2;
export const THROTTLE_SYNC_BOOST = 0x10;
export const THROTTLE_DISPLAY_CLOCKS = 0x100;
export const THROTTLE_BOARD_LIMIT = 0x200;
export const THROTTLE_RELIABILITY = 0x400;
export const THROTTLE_KNOWN_MASK = 0x7ff;

/** Reasons that really clamp the GPU. `limitedPct` counts samples matching this mask. */
export const THROTTLE_LIMIT_MASK =
  0x4 | // sw_power_cap
  0x8 | // hw_slowdown
  0x20 | // sw_thermal_slowdown
  0x40 | // hw_thermal_slowdown
  0x80; // hw_power_brake_slowdown

export interface GpuOptions {
  /**
   * Executable to run; `nvidia-smi` unless overridden. An array is the executable
   * plus fixed leading arguments (e.g. `[runtime, script]`), which lets tests use
   * one portable fixture on every platform instead of a POSIX shell script.
   */
  command?: string | readonly string[];
  /** Cadence of the separate process leaderboard query. */
  processIntervalMs?: number;
}

const NOT_AVAILABLE = /^\[?(?:n\/?a|not\s+supported|unknown)\]?$/i;

/** Parse a `--format=csv,noheader,nounits` numeric cell; missing values stay unknown. */
export function parseNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === "" || NOT_AVAILABLE.test(value)) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** Parse the hexadecimal throttle bitmask, e.g. `0x0000000000000004`. */
export function parseThrottleMask(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!/^(?:0x)?[0-9a-f]+$/i.test(value)) return undefined;
  const n = Number.parseInt(value, 16);
  return Number.isSafeInteger(n) ? n : undefined;
}

function isLimited(mask: number | undefined): boolean | undefined {
  if (mask === undefined) return undefined;
  return (mask & THROTTLE_LIMIT_MASK) !== 0;
}

function formatPcie(
  genCurrent: number | undefined,
  widthCurrent: number | undefined,
  genMax: number | undefined,
  widthMax: number | undefined,
): string | undefined {
  const current = genCurrent !== undefined && widthCurrent !== undefined
    ? `Gen${genCurrent} ×${widthCurrent}`
    : undefined;
  const max = genMax !== undefined && widthMax !== undefined
    ? `Gen${genMax} ×${widthMax}`
    : undefined;
  if (current !== undefined && max !== undefined) return `${current} / ${max}`;
  return current ?? max;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Parse one `nvidia-smi --query-gpu=... --format=csv,noheader,nounits` row.
 * Returns undefined when the row does not have the expected column count.
 */
export function parseGpuLine(line: string): Gpu | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(",").map((part) => part.trim());
  const expected = GPU_QUERY_FIELDS.length;
  if (parts.length < expected) return undefined;

  // The GPU name is the only free-form text cell; re-join it if a driver put a
  // comma in the name (uncommon but cheap to guard against).
  const nameEnd = parts.length - (expected - 1);
  const name = parts.slice(0, nameEnd).join(", ");
  const cell = (index: number): string | undefined => parts[nameEnd - 1 + index];

  const gpu: Gpu = { name };
  const util = parseNumber(cell(1));
  if (util !== undefined) gpu.util = util;
  const bandwidth = parseNumber(cell(2));
  if (bandwidth !== undefined) gpu.bandwidth = bandwidth;
  const usedMiB = parseNumber(cell(3));
  if (usedMiB !== undefined) gpu.usedMiB = usedMiB;
  const totalMiB = parseNumber(cell(4));
  if (totalMiB !== undefined) gpu.totalMiB = totalMiB;
  const temp = parseNumber(cell(5));
  if (temp !== undefined) gpu.temp = temp;
  const fan = parseNumber(cell(6));
  if (fan !== undefined) gpu.fan = fan;
  const watts = parseNumber(cell(7));
  if (watts !== undefined) gpu.watts = watts;
  const limitW = parseNumber(cell(8));
  if (limitW !== undefined) gpu.limitW = limitW;
  const coreMHz = parseNumber(cell(9));
  if (coreMHz !== undefined) gpu.coreMHz = coreMHz;
  const memMHz = parseNumber(cell(10));
  if (memMHz !== undefined) gpu.memMHz = memMHz;
  const pcie = formatPcie(
    parseNumber(cell(11)),
    parseNumber(cell(12)),
    parseNumber(cell(13)),
    parseNumber(cell(14)),
  );
  if (pcie !== undefined) gpu.pcie = pcie;
  const maskRaw = cell(15);
  if (maskRaw !== undefined && !NOT_AVAILABLE.test(maskRaw.trim())) gpu.throttleMask = maskRaw.trim();

  return gpu;
}

/**
 * Parse `nvidia-smi --query-compute-apps=pid,process_name,used_memory`.
 * Rows are sorted by memory, high to low: the process leaderboard.
 */
export function parseGpuProcesses(text: string): GpuProcess[] {
  const rows: GpuProcess[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(",").map((part) => part.trim());
    const pid = parseNumber(parts[0]);
    if (pid === undefined || !Number.isInteger(pid)) continue;
    // win32.basename recognizes both separators, including WDDM's absolute image paths.
    const path = parts.slice(1, -1).join(", ").trim().replace(/^"(.*)"$/, "$1");
    const name = path && !NOT_AVAILABLE.test(path) ? win32.basename(path) : `pid ${pid}`;
    const row: GpuProcess = { pid, name };
    const mib = parseNumber(parts[parts.length - 1]);
    if (mib !== undefined) row.mib = mib;
    rows.push(row);
  }
  rows.sort((a, b) => (b.mib ?? 0) - (a.mib ?? 0));
  return rows;
}

export interface LineSplitter {
  push(chunk: string): void;
  flush(): void;
}

/**
 * Incremental line reassembly for a byte stream: a frame may be cut at any point
 * across chunks (and use CRLF), so partial lines are buffered until a newline
 * arrives. Blank lines are dropped; `flush` emits a trailing partial line.
 */
export function createLineSplitter(onLine: (line: string) => void): LineSplitter {
  let buffer = "";
  const emit = (raw: string) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.trim() !== "") onLine(line);
  };
  return {
    push(chunk: string) {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        emit(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    },
    flush() {
      if (buffer !== "") {
        emit(buffer);
        buffer = "";
      }
    },
  };
}

export interface GpuAccumulator {
  /** Merge a raw sample into session-derived values (peak temperature, energy, limit share). */
  update(sample: Gpu, at: number): Gpu;
}

/**
 * Session state behind the per-sample derived fields:
 * - `peakTemp` is the highest temperature seen so far;
 * - `wh` integrates instantaneous watts over the actual sample interval;
 * - `limitedPct` is the share of samples whose throttle mask names a real limit.
 */
export function createGpuAccumulator(): GpuAccumulator {
  let lastAt: number | undefined;
  let lastWatts: number | undefined;
  let peakTemp: number | undefined;
  let wh = 0;
  let haveEnergy = false;
  let knownMasks = 0;
  let limitedMasks = 0;

  return {
    update(sample: Gpu, at: number): Gpu {
      if (sample.temp !== undefined) {
        peakTemp = peakTemp === undefined ? sample.temp : Math.max(peakTemp, sample.temp);
      }

      if (sample.watts !== undefined) {
        if (lastAt !== undefined && lastWatts !== undefined) {
          const dt = at - lastAt;
          if (dt > 0) {
            // Trapezoidal integration over the interval; wattage is sampled at its edges.
            wh += ((sample.watts + lastWatts) / 2) * (dt / 3_600_000);
            haveEnergy = true;
          }
        }
        lastWatts = sample.watts;
      } else {
        // A gap without wattage must not be integrated across.
        lastWatts = undefined;
      }
      lastAt = at;

      const limited = isLimited(parseThrottleMask(sample.throttleMask));
      if (limited !== undefined) {
        knownMasks += 1;
        if (limited) limitedMasks += 1;
      }

      const out: Gpu = { ...sample };
      if (peakTemp !== undefined) out.peakTemp = peakTemp;
      if (haveEnergy) out.wh = round(wh, 3);
      if (knownMasks > 0) out.limitedPct = round((limitedMasks / knownMasks) * 100, 1);
      return out;
    },
  };
}

function isMissingDevice(message: string): boolean {
  return /no devices|not found|couldn't communicate|could not communicate|no nvidia/i.test(message);
}

/** Terminate a child and wait for it; escalate to SIGKILL if it ignores SIGTERM. */
async function terminate(proc: ReadableSubprocess): Promise<void> {
  try {
    proc.kill();
  } catch {
    // already gone
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), 1_500);
  });
  const exited = proc.exited.then(() => false).catch(() => false);
  const force = await Promise.race([exited, timedOut]);
  if (timer !== undefined) clearTimeout(timer);
  if (force) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // exited between the timeout and the signal
    }
    await proc.exited.catch(() => 0);
  }
}

/**
 * Start a single long-lived `nvidia-smi -lms 500` stream for the first GPU and a
 * separate low-frequency `--query-compute-apps` query for the process leaderboard.
 *
 * The returned stop function sets the stream down, kills both children and awaits
 * them (plus their reader tasks) before resolving, so no callback fires afterwards.
 * A missing executable or device is logged once and degrades without throwing.
 */
export function startGpu(
  onSample: (gpu: Gpu) => void,
  onProcesses: (rows: GpuProcess[]) => void,
  log: (s: string) => void,
  options: GpuOptions = {},
): () => Promise<void> {
  const command = options.command ?? platform.resolveBinary(process.cwd(), "nvidia-smi");
  const base = typeof command === "string" ? [command] : [...command];
  const processIntervalMs = options.processIntervalMs ?? GPU_PROCESS_INTERVAL_MS;
  const sampleArgs = [
    ...base,
    "-i",
    "0",
    "-lms",
    String(GPU_SAMPLE_INTERVAL_MS),
    `--query-gpu=${GPU_QUERY_FIELDS.join(",")}`,
    "--format=csv,noheader,nounits",
  ];
  const processArgs = [
    ...base,
    "-i",
    "0",
    "--query-compute-apps=pid,process_name,used_memory",
    "--format=csv,noheader,nounits",
  ];

  const accumulator = createGpuAccumulator();
  let stopped = false;
  let disabled = false;
  let sampleProc: ReadableSubprocess | undefined;
  let sampleTask: Promise<void> | undefined;
  let processProc: ReadableSubprocess | undefined;
  let processTask: Promise<void> | undefined;
  let processPolling = false;
  let lastProcessAt = 0;
  let processTimer: ReturnType<typeof setInterval> | undefined;
  let lastError = "";

  const emit = (message: string) => {
    if (!stopped) log(message);
  };
  const note = (message: string) => {
    if (message === lastError) return;
    lastError = message;
    emit(message);
  };
  const stopProcessTimer = () => {
    if (processTimer !== undefined) {
      clearInterval(processTimer);
      processTimer = undefined;
    }
  };

  // A single persistent child: nvidia-smi re-emits one row every 500 ms itself.
  try {
    sampleProc = Bun.spawn(sampleArgs, { stdout: "pipe", stderr: "pipe" });
  } catch (error) {
    disabled = true;
    note(`GPU telemetry unavailable: ${(error as Error).message}`);
  }

  if (sampleProc !== undefined) {
    const proc = sampleProc;
    const stderrText = new Response(proc.stderr).text();
    sampleTask = (async () => {
      const decoder = new TextDecoder();
      const splitter = createLineSplitter((line) => {
        if (stopped || disabled) return;
        const parsed = parseGpuLine(line);
        if (!parsed) {
          note("Unexpected nvidia-smi output; skipping sample");
          return;
        }
        lastError = "";
        onSample(accumulator.update(parsed, Date.now()));
      });
      const reader = proc.stdout.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          splitter.push(decoder.decode(value, { stream: true }));
        }
        splitter.push(decoder.decode());
        splitter.flush();
      } catch (error) {
        if (!stopped && !disabled) note(`GPU stream error: ${(error as Error).message}`);
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // reader already released
        }
      }

      const [code, stderr] = await Promise.all([proc.exited, stderrText]);
      if (stopped || disabled) return;
      // The stream ended on its own: treat as lost telemetry, not a crash.
      disabled = true;
      stopProcessTimer();
      onSample({});
      onProcesses([]);
      const detail = stderr.trim();
      if (isMissingDevice(detail)) note("No NVIDIA GPU detected; GPU monitoring disabled");
      else note(`nvidia-smi exited (${code}); GPU monitoring disabled`);
    })();
  }

  const runProcessQuery = async () => {
    if (stopped || disabled || processPolling) return;
    const now = Date.now();
    if (now - lastProcessAt < processIntervalMs - 50) return;
    lastProcessAt = now;
    processPolling = true;
    let proc: ReadableSubprocess;
    try {
      proc = Bun.spawn(processArgs, { stdout: "pipe", stderr: "pipe" });
    } catch (error) {
      processPolling = false;
      note(`GPU process list unavailable: ${(error as Error).message}`);
      return;
    }
    processProc = proc;
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (stopped || disabled) return;
      if (code !== 0) {
        const detail = (stderr || stdout).trim();
        if (!isMissingDevice(detail)) note(`nvidia-smi process query failed: ${detail || `exit ${code}`}`);
        return;
      }
      onProcesses(parseGpuProcesses(stdout));
    } catch (error) {
      if (!stopped && !disabled) note(`GPU process query error: ${(error as Error).message}`);
    } finally {
      if (processProc === proc) processProc = undefined;
      processPolling = false;
    }
  };

  const kickProcessQuery = () => {
    if (stopped || disabled || processTask !== undefined) return;
    processTask = runProcessQuery().finally(() => {
      processTask = undefined;
    });
  };

  if (!disabled) {
    processTimer = setInterval(kickProcessQuery, processIntervalMs);
    kickProcessQuery();
  }

  return async () => {
    if (stopped) return;
    stopped = true;
    stopProcessTimer();
    const waits: Promise<unknown>[] = [];
    if (sampleProc !== undefined) waits.push(terminate(sampleProc));
    if (processProc !== undefined) waits.push(terminate(processProc));
    if (sampleTask !== undefined) waits.push(sampleTask.catch(() => undefined));
    if (processTask !== undefined) waits.push(processTask.catch(() => undefined));
    await Promise.all(waits);
  };
}
