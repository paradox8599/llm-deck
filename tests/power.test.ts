import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHardwarePower } from "../src/platform/power";
import { createPowerController, DEFAULT_POWER_PRESETS as presets } from "../src/power";

const gpuQuery = ["nvidia-smi", "-i", "0",
  "--query-gpu=power.default_limit,power.min_limit,power.max_limit", "--format=csv,noheader,nounits"];

function cpufreq(dir: string, min: number, max: number) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cpuinfo_min_freq"), `${min}\n`);
  writeFileSync(join(dir, "cpuinfo_max_freq"), `${max}\n`);
  const scaling = join(dir, "scaling_max_freq");
  writeFileSync(scaling, `${max}\n`);
  return scaling;
}

test("Linux clamps both devices, caches GPU limits and restores each policy using sudo -n", async () => {
  const cpuRoot = mkdtempSync(join(tmpdir(), "deck-cpufreq-"));
  const low = cpufreq(join(cpuRoot, "cpufreq", "policy0"), 800_000, 4_600_000);
  const high = cpufreq(join(cpuRoot, "cpufreq", "policy1"), 3_400_000, 5_800_000);
  const calls: { args: string[]; input?: string }[] = [];
  const power = createPowerController(presets, createHardwarePower({ os: "linux", uid: 1000, cpuRoot,
    async run(args, _, input) {
      calls.push({ args, input });
      return "450.00, 200.00, 310.00\n";
    },
  }));
  try {
    await power.select(2);
    await power.select(4);
    await power.restore();
    expect(calls.filter(call => call.input === undefined).map(call => call.args)).toEqual([
      gpuQuery,
      ["sudo", "-n", "nvidia-smi", "-i", "0", "-pl", "310"],
      ["sudo", "-n", "nvidia-smi", "-i", "0", "-pl", "200"],
      ["sudo", "-n", "nvidia-smi", "-i", "0", "-pl", "450"],
    ]);
    for (const [path, values] of [[low, ["4600000\n", "3200000\n", "4600000\n"]],
      [high, ["5400000\n", "3400000\n", "5800000\n"]]] as const) {
      expect(calls.filter(call => call.args.at(-1) === path)).toEqual(
        values.map(input => ({ args: ["sudo", "-n", "tee", "--", path], input })));
    }
  } finally { rmSync(cpuRoot, { recursive: true, force: true }); }
});

test("Linux root writes per-CPU cpufreq directly and validates frequencies before writing", async () => {
  const cpuRoot = mkdtempSync(join(tmpdir(), "deck-cpu-root-"));
  const path = cpufreq(join(cpuRoot, "cpu0", "cpufreq"), 700_000, 5_200_000);
  mkdirSync(join(cpuRoot, "cpu1")); // Offline CPU has no cpufreq.
  const commands: string[][] = [];
  const backend = createHardwarePower({ os: "linux", uid: 0, cpuRoot,
    async run(args) { commands.push(args); return "450, 150, 500"; },
  });
  const power = createPowerController(presets, backend);
  try {
    await power.select(3);
    expect(readFileSync(path, "utf8")).toBe("4200000\n");
    await expect(backend.cpu(3.5, new AbortController().signal, () => {}) as Promise<void>).rejects.toThrow("正整数");
    expect(readFileSync(path, "utf8")).toBe("4200000\n");
    await power.restore();
    expect(readFileSync(path, "utf8")).toBe("5200000\n");
    expect(commands).toEqual([gpuQuery,
      ["nvidia-smi", "-i", "0", "-pl", "250"], ["nvidia-smi", "-i", "0", "-pl", "450"]]);
  } finally { rmSync(cpuRoot, { recursive: true, force: true }); }
});

test("Windows resets GPU to the maximum if the default is absent and reactivates the CPU plan", async () => {
  const commands: string[][] = [];
  let activations = 0;
  const power = createPowerController(presets, createHardwarePower({ os: "win32",
    async run(args) {
      commands.push(args);
      if (args.at(-2) === "--query-gpu=power.default_limit,power.min_limit,power.max_limit")
        return "[N/A], 175, 425";
      if (args[0] === "nvidia-smi") throw new Error("GPU 不支持设置功耗");
      if (args[1] === "/setactive" && ++activations === 1) throw new Error("激活需要管理员权限");
      return "";
    },
  }));
  await power.select(3);
  expect(power.status.failure).toEqual({ key: 3, partial: true,
    message: "GPU: GPU 不支持设置功耗；CPU: 激活需要管理员权限" });
  // The plan value was written before activation failed, so exit must restore it.
  await expect(power.restore()).rejects.toThrow("GPU");
  expect(commands.filter(args => args[0] === "nvidia-smi")).toEqual([gpuQuery,
    ["nvidia-smi", "-i", "0", "-pl", "250"], ["nvidia-smi", "-i", "0", "-pl", "425"]]);
  expect(commands.filter(args => args[0] === "powercfg")).toEqual([
    ["powercfg", "/setacvalueindex", "SCHEME_CURRENT", "SUB_PROCESSOR", "PROCFREQMAX", "4200"],
    ["powercfg", "/setactive", "SCHEME_CURRENT"],
    ["powercfg", "/setacvalueindex", "SCHEME_CURRENT", "SUB_PROCESSOR", "PROCFREQMAX", "0"],
    ["powercfg", "/setactive", "SCHEME_CURRENT"],
  ]);
});

test("exit skips writes after read-only monitoring or a wholly failed switch", async () => {
  const attempted: (number | null)[] = [];
  const backend = { gpu: (value: number | null) => { attempted.push(value); throw new Error("无权限"); },
    cpu: () => { throw new Error("无权限"); } };
  const idle = createPowerController(presets, backend);
  await idle.restore();
  expect(attempted).toEqual([]);
  const failed = createPowerController(presets, backend);
  await failed.select(4);
  expect(failed.status).toMatchObject({ active: 1, failure: { key: 4, partial: false } });
  await failed.restore();
  expect(attempted).toEqual([180]);
});

test("latest preset wins without overlap, and exit after a partial write restores exactly once", async () => {
  const writes: (number | null)[] = [];
  const first = Promise.withResolvers<void>();
  const power = createPowerController(presets, {
    async gpu(value, _, changed) {
      writes.push(value);
      if (value === 360) await first.promise;
      changed();
    },
    cpu(value) { if (value !== null) throw new Error("无权限"); },
  });
  const running = power.select(2);
  void power.select(3);
  void power.select(1);
  expect(writes).toEqual([360]);
  expect(power.status.pending).toBe(1);
  first.resolve();
  await running;
  expect(power.status).toEqual({ active: 1, pending: undefined, failure: undefined });
  expect(writes).toEqual([360, null]);
  const exit = power.restore();
  expect(power.restore()).toBe(exit);
  await exit;
  expect(writes).toEqual([360, null, null]);
});

test("exit cancels an in-flight limit, discards queued switches and waits to restore", async () => {
  const events: string[] = [];
  const power = createPowerController(presets, {
    async gpu(value, signal) {
      if (value === null) { events.push("restore"); return; }
      events.push("switch");
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      events.push("switch stopped");
    },
    cpu() {},
  });
  void power.select(4);
  void power.select(3);
  await power.restore();
  expect(events).toEqual(["switch", "switch stopped", "restore"]);
});

test("exit bounds the restore wait and aborts the hardware command", async () => {
  let signal: AbortSignal | undefined;
  const power = createPowerController(presets, {
    gpu(value, abort, changed) {
      if (value !== null) { changed(); return; }
      signal = abort;
      return new Promise<void>(resolve => abort.addEventListener("abort", () => resolve(), { once: true }));
    },
    cpu() {},
  }, 25);
  await power.select(4);
  await expect(power.restore()).rejects.toThrow("恢复功耗档位超时");
  expect(signal?.aborted).toBe(true);
});
