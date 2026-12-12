import type { PowerBackend } from "../power";
import type { Engine, Point, RequestDetail, RequestRow, Snapshot, Status } from "../types";

const model = "Qwen4-35B-A3B";
const altModel = "Qwen4-8B";
const cycle = 14_000;
const gib = 1024;
const contextLimit = 131_072;
const slotTotal = 8;
const defaultGpuW = 450, defaultCpuMhz = 5800;
const round = Math.round;

interface MockTask {
  status: Status;
  input: number;
  cached: number;
  output: number;
  outputLimit: number;
  prefill: number;
  decode: number;
  drafted: number;
  accepted: number;
  prefillMs: number;
  decodeMs: number;
}

/**
 * One deterministic task per cycle, shared by the live Engine view and the
 * completed RequestRow. Tokens, speeds and timings therefore agree between the
 * in-flight progress and the finished record.
 */
function mockTask(n: number): MockTask {
  const index = Math.abs(n);
  const status = mockStatus(n);
  const input = 3_600 + (index * 217) % 2_800;
  const cached = round(input * (0.18 + (index % 7) * 0.1));
  const target = 510 + (index * 29) % 180;
  const outputLimit = status === "Trunc" ? target : 1_024 + (index % 5) * 128;
  const output = status === "Error" ? 0 : status === "Stopped" ? round(target * 0.3) : target;
  const prefill = 1_720 + (index * 13) % 240;
  const decode = 69 + (index * 3) % 20;
  const fresh = Math.max(0, input - cached);
  const prefillMs = Math.max(1, round((fresh / prefill) * 1_000));
  const decodeMs = round((output / decode) * 1_000);
  const drafted = round(output * 1.12);
  const accepted = round(drafted * (0.68 + (index % 9) / 100));
  return { status, input, cached, output, outputLimit, prefill, decode, drafted, accepted, prefillMs, decodeMs };
}

/**
 * Simulated counts that the durable schema does not carry: accepted/generated
 * tokens and checkpoints. Derived from the same deterministic task as the
 * request, never from the MTP percentage.
 */
function mockDetail(n: number): RequestDetail {
  const index = Math.abs(n);
  const task = mockTask(n);
  const checkpoints = task.status === "Error" ? 0 : 1 + index % 4;
  const checkpointMiB = checkpoints * (180 + (index * 37) % 140);
  return { accepted: task.accepted, generated: task.drafted, checkpoints, checkpointMiB };
}

/** Keep at most this many completed mock details; drop the oldest when full. */
const detailLimit = 512;

const anomalySpan = 40;
const anomalyPositions = [9, 21, 33] as const;

/**
 * Overwhelmingly Done (~92.5% long-run), with three occasional real failure
 * shapes spaced far enough apart to never cluster. Seeded history stays above
 * 90% Done as well.
 */
function mockStatus(n: number): Status {
  const position = Math.abs(n) % anomalySpan;
  const slot = anomalyPositions.indexOf(position as (typeof anomalyPositions)[number]);
  if (slot < 0) return "Done";
  return slot === 0 ? "Error" : slot === 1 ? "Stopped" : "Trunc";
}

// Integrate a small speed variation over a stage. At completion the integral
// is exactly one, so token progress and the recorded mean speed agree.
function stageProgress(fraction: number) {
  const angle = 2 * Math.PI * fraction;
  return { fraction: fraction + 0.1 * (1 - Math.cos(angle)) / (2 * Math.PI),
    speed: 1 + 0.1 * Math.sin(angle) };
}

function sample(elapsed: number) {
  const t = elapsed / 1000;
  const within = ((elapsed % cycle) + cycle) % cycle;
  const step = within / 1000;
  const n = Math.floor(elapsed / cycle);
  const task = mockTask(n);
  const duration = task.prefillMs + task.decodeMs;
  const phase = within < task.prefillMs ? "Prefill" : within < duration ? "Decode" : "Idle";
  const wave = Math.sin(t * 1.7) + Math.sin(t * 0.37);
  const idle = phase === "Idle", pre = phase === "Prefill", decoding = phase === "Decode";
  // prefilled is progress over the total input (cached + fresh), so the UI
  // progress fraction is prefilled / input.
  const progress = stageProgress(pre ? within / task.prefillMs : decoding ? (within - task.prefillMs) / task.decodeMs : 1);
  const prefilled = pre ? task.cached + round((task.input - task.cached) * progress.fraction) : task.input;
  const generated = decoding ? round(task.output * progress.fraction) : idle ? task.output : 0;
  const ratio = task.output > 0 ? generated / task.output : 0;
  const drafted = round(task.drafted * ratio);
  const accepted = round(task.accepted * (ratio + 0.045 * Math.sin(2 * Math.PI * ratio)));
  const temp = 63 + 3 * Math.sin(t / 7) + wave;
  const cpu = (idle ? 5 : pre ? 31 : 19) + wave * 2;
  const prefixKv = round(36_500 + 600 * Math.sin(n * 0.6));
  const kvUsed = prefixKv + (idle ? 0 : prefilled - task.cached + generated);
  return {
    phase,
    gpu: (idle ? 11 : pre ? 96 : 79) + wave * 2,
    bandwidth: (idle ? 7 : pre ? 68 : 91) + wave * 3,
    coreMHz: round((idle ? 780 : pre ? 2580 : 2670) + wave * 45),
    watts: (idle ? 70 : pre ? 372 : 304) + 13 * wave,
    temp,
    fan: round(46 + (temp - 60) * 1.4),
    decode: decoding ? task.decode * progress.speed : 0,
    prefill: pre ? task.prefill * progress.speed : 0,
    mtp: decoding && drafted > 0 ? accepted / drafted : undefined,
    vramGiB: 21.26 + step / 28,
    ramGiB: 29.5 + 1.3 * Math.sin(t / 44),
    swapGiB: 0.38 + 0.16 * Math.sin(t / 29),
    cpu,
    cpuWatts: 25 + cpu * 1.35 + 2 * Math.sin(t * 0.7),
    task: {
      ...(!idle ? {
        input: task.input, cached: task.cached, output: generated,
        outputLimit: task.outputLimit, prefilled, elapsedMs: within,
        accepted, drafted,
      } : {}),
      slots: idle ? 0 : 1,
      slotsTotal: slotTotal,
      queued: !idle && Math.abs(n) % 5 === 0 ? 1 : 0,
      context: contextLimit,
      kvUsed,
      kvTotal: contextLimit,
    },
  };
}

function request(n: number, ended: number): RequestRow {
  const index = Math.abs(n);
  const task = mockTask(n);
  const { status, output, decodeMs } = task;
  const generated = output > 0;
  return {
    id: `mock:${ended}`, model: n < 0 && index % 8 === 0 ? altModel : model, ended, status,
    durationMs: task.prefillMs + decodeMs,
    input: task.input, cached: task.cached, output,
    prefill: task.prefill, decode: generated ? task.decode : undefined,
    prefillMs: task.prefillMs, decodeMs: generated ? decodeMs : undefined,
    mtp: generated ? task.accepted / task.drafted : undefined,
    http: status === "Error" ? 500 : status === "Stopped" ? 499 : 200,
    path: "/v1/chat/completions", engineId: `strata:${ended}`,
  };
}

export function startMock(state: Snapshot, addPoint: (p: Point, busy: boolean) => void, save: (r: RequestRow) => void, log: (s: string) => void) {
  const now = Date.now();
  const origin = now - 3500;
  const details = new Map<string, RequestDetail>();
  // Only simulated sessions get per-request detail; real sessions keep the
  // field absent so the modal renders honest unknown values.
  state.requestDetail = (id) => details.get(id);
  function remember(row: RequestRow, n: number) {
    details.set(row.id, mockDetail(n));
    if (details.size > detailLimit) {
      const oldest = details.keys().next().value;
      if (oldest !== undefined) details.delete(oldest);
    }
    save(row);
  }
  let gpuWh = 0, cpuWh = 0;
  // Seed long windows at coarse resolution; retain native 500 ms detail for short windows.
  for (let at = now - 86_400_000; at < now;) {
    const step = now - at > 900_000 ? 30_000 : 500;
    const { phase, task, mtp, prefill, ...metrics } = sample(at - origin);
    if (at >= state.started) {
      gpuWh += metrics.watts * step / 3_600_000;
      cpuWh += metrics.cpuWatts * step / 3_600_000;
    }
    addPoint({ at, ...metrics, kvPct: task.kvUsed / task.kvTotal * 100, mtp: mtp == null ? undefined : mtp * 100 }, phase !== "Idle");
    at += step;
  }
  for (const daysAgo of [9, 3, 1]) {
    for (let i = -8; i < 0; i++) remember(request(i, origin - daysAgo * 86_400_000 + i * cycle), i);
  }
  for (let h = 23; h > 0; h--) {
    for (let i = 0; i < 3 + (h * 7) % 12; i++) {
      remember(request(-h * 20 - i, origin - h * 3_600_000 + i * cycle), -h * 20 - i);
    }
  }
  for (let i = -35; i < 0; i++) remember(request(i, origin + i * cycle), i);
  log("llama-swap  /v1/models 200 · 2 个模型");
  log("strata  分配 KV 缓存 · Q8_0 · 131072 token context");
  log("strata  已载入 Qwen4-35B-A3B · RTX 4090 · 8 路 KV slots");
  let nextCompletion = 0, lastPhase = "", lastAt = now;
  let gpuLimit = defaultGpuW, cpuLimit = defaultCpuMhz;
  const initial = sample(now - origin);
  let previousWatts = initial.watts, previousCpuWatts = initial.cpuWatts;
  let maxTemp = 0;
  state.service = "本地模拟";
  // A simulated session has no managed service and no tunnel; keep the honest
  // unmanaged state even when startMock is used without the CLI.
  state.mode = "本地模拟";
  state.tunnel = "未托管";
  function tick() {
    const at = Date.now(), s = sample(at - origin);
    const watts = Math.min(gpuLimit, s.watts * gpuLimit / defaultGpuW);
    state.processes = [
      { pid: 18426, name: "strata-worker", mib: round(s.vramGiB * gib - 36), gpu: round(s.gpu) },
      { pid: 2210, name: "nvidia-persistenced", mib: 36, gpu: 0 },
    ];
    const hours = Math.max(0, at - lastAt) / 3_600_000;
    gpuWh += (watts + previousWatts) / 2 * hours;
    cpuWh += (s.cpuWatts + previousCpuWatts) / 2 * hours;
    lastAt = at; previousWatts = watts; previousCpuWatts = s.cpuWatts;
    maxTemp = Math.max(maxTemp, s.temp);
    state.gpu = {
      name: "NVIDIA GeForce RTX 4090", util: s.gpu, bandwidth: s.bandwidth,
      usedMiB: s.vramGiB * gib, totalMiB: 24 * gib, temp: s.temp, peakTemp: maxTemp,
      fan: s.fan, watts, limitW: gpuLimit, coreMHz: s.coreMHz,
      memMHz: 10501, pcie: "Gen4 ×16 / Gen4 ×16", throttleMask: "0x0000", limitedPct: 0, wh: gpuWh,
    };
    state.host = { cpu: s.cpu, mhz: (4200 + 240 * Math.sin(at / 5000)) * cpuLimit / defaultCpuMhz, watts: s.cpuWatts, wh: cpuWh,
      totalMiB: 62 * gib, availableMiB: (62 - s.ramGiB) * gib, swapTotalMiB: 8192, swapUsedMiB: s.swapGiB * gib, lockedMiB: 288,
      loadavg: [round((0.18 + s.cpu / 32) * 100) / 100, round((0.16 + s.cpu / 36) * 100) / 100,
        round((0.14 + s.cpu / 40) * 100) / 100] };
    const engine: Engine = { online: true, model, phase: s.phase, prefill: s.prefill, decode: s.decode, mtp: s.mtp,
      backend: "strata", task: s.task,
      cache: [`Strata · KV slots   ${s.task.slots} / ${s.task.slotsTotal}   ·   context ${s.task.context} tok`,
        `KV 使用    ${s.task.kvUsed} tok   ·   Q8_0   ·   ${s.vramGiB.toFixed(1)} GiB 总显存`,
        "llama-swap · hot: Qwen4-35B-A3B   ·   standby: Qwen4-8B"] };
    state.engine = engine;
    if (s.phase !== lastPhase) { log(`strata  ${model}  ${s.phase}`); lastPhase = s.phase; }
    while (nextCompletion <= Math.floor((at - origin) / cycle)) {
      const n = nextCompletion;
      const task = mockTask(n);
      const ended = origin + n * cycle + task.prefillMs + task.decodeMs;
      if (ended > at) break;
      const row = request(n, ended);
      nextCompletion++;
      remember(row, n);
      log(`llama-swap  ${row.http} ${row.path}  ${row.output} output tok  ${row.status}`);
    }
  }
  tick();
  const timer = setInterval(tick, 500);
  const power: PowerBackend = {
    gpu(watts, _, changed) { gpuLimit = watts ?? defaultGpuW; changed(); tick(); },
    cpu(mhz, _, changed) { cpuLimit = mhz ?? defaultCpuMhz; changed(); tick(); },
  };
  return { stop: () => clearInterval(timer), power };
}
