export type PowerKey = 1 | 2 | 3 | 4;

export interface PowerPreset {
  name: string;
  gpuPowerW: number | null;
  cpuMaxMhz: number | null;
}

export type PowerPresets = Readonly<Record<PowerKey, PowerPreset>>;

export const DEFAULT_POWER_PRESETS = {
  1: { name: "无限制", gpuPowerW: null, cpuMaxMhz: null },
  2: { name: "均衡", gpuPowerW: 360, cpuMaxMhz: 5400 },
  3: { name: "低能耗", gpuPowerW: 250, cpuMaxMhz: 4200 },
  4: { name: "静音", gpuPowerW: 180, cpuMaxMhz: 3200 },
} as const satisfies PowerPresets;

// Report each successful write, including ones made before a later write fails.
type SetLimit = (value: number | null, signal: AbortSignal, changed: () => void) => void | Promise<void>;
export interface PowerBackend {
  gpu: SetLimit;
  cpu: SetLimit;
}

interface PowerFailure { key: PowerKey; message: string; partial: boolean }
interface PowerStatus { active?: PowerKey; pending?: PowerKey; failure?: PowerFailure }

export function createPowerController(presets: PowerPresets, backend: PowerBackend, restoreTimeoutMs = 4500) {
  let status: PowerStatus = { active: 1 };
  let pending: PowerKey | undefined;
  let running: Promise<void> | undefined;
  let current: { abort: AbortController; limited: boolean } | undefined;
  let applied = false;
  let closing = false;
  let restoration: Promise<void> | undefined;

  async function apply(preset: PowerPreset, signal: AbortSignal) {
    let changed = false;
    async function set(device: "GPU" | "CPU", value: number | null, limit: SetLimit) {
      try {
        signal.throwIfAborted();
        await limit(value, signal, () => {
          changed = true;
          if (value !== null) applied = true;
        });
      } catch (error) {
        return `${device}: ${error instanceof Error ? error.message : error}`;
      }
    }
    const results = await Promise.all([
      set("GPU", preset.gpuPowerW, backend.gpu),
      set("CPU", preset.cpuMaxMhz, backend.cpu),
    ]);
    return { changed, errors: results.filter(error => error !== undefined) };
  }

  async function drain() {
    try {
      while (pending !== undefined && !closing) {
        const key = pending, preset = presets[key];
        pending = undefined;
        const abort = new AbortController();
        current = { abort, limited: preset.gpuPowerW !== null || preset.cpuMaxMhz !== null };
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]);
        const { changed, errors } = await apply(preset, signal);
        const active = !errors.length ? key : changed ? undefined : status.active;
        status = { active, pending, failure: errors.length && pending === undefined
          ? { key, message: errors.join("；"), partial: changed } : undefined };
      }
    } finally {
      current = undefined;
      running = undefined;
    }
  }

  async function restoreAfter(inFlight: Promise<void> | undefined, shouldRestore: boolean) {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error("恢复功耗档位超时");
        abort.abort(error);
        reject(error);
      }, restoreTimeoutMs);
    });
    try {
      await Promise.race([timeout, (async () => {
        await inFlight;
        abort.signal.throwIfAborted();
        if (!shouldRestore) return;
        const { errors } = await apply(DEFAULT_POWER_PRESETS[1], abort.signal);
        if (errors.length) throw new Error(`恢复功耗档位失败：${errors.join("；")}`);
      })()]);
    } finally { clearTimeout(timer); }
  }

  return {
    presets,
    get status() { return status; },
    select(key: PowerKey) {
      if (closing) return Promise.resolve();
      pending = key;
      status = { active: status.active, pending };
      return running ??= drain();
    },
    restore() {
      if (restoration) return restoration;
      closing = true;
      pending = undefined;
      const shouldRestore = applied || current?.limited === true;
      const inFlight = running;
      current?.abort.abort(new Error("正在退出"));
      return restoration = shouldRestore || inFlight ? restoreAfter(inFlight, shouldRestore) : Promise.resolve();
    },
  };
}

export type PowerController = ReturnType<typeof createPowerController>;
