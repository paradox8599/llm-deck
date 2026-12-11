import { readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PowerBackend } from "../power";
import { clamp } from "./host-metrics";

type RunCommand = (args: string[], signal: AbortSignal, input?: string) => Promise<string>;

interface PowerOptions {
  os?: NodeJS.Platform;
  uid?: number;
  run?: RunCommand;
  cpuRoot?: string;
}

const gpuQuery = ["nvidia-smi", "-i", "0",
  "--query-gpu=power.default_limit,power.min_limit,power.max_limit", "--format=csv,noheader,nounits"];

async function runCommand(args: string[], signal: AbortSignal, input?: string) {
  let child;
  try {
    child = Bun.spawn(args, { stdin: input === undefined ? "ignore" : Buffer.from(input),
      stdout: "pipe", stderr: "pipe", signal, killSignal: args[0] === "sudo" ? "SIGTERM" : "SIGKILL" });
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`${args[0]} 不可用`);
    throw error;
  }
  // Still await exit before another write; a stuck helper cannot hold the CLI past shutdown.
  child.unref();
  const [code, output, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]).finally(() => child.exited);
  signal.throwIfAborted();
  if (code !== 0) {
    const detail = (stderr.trim() || output.trim()).split(/\r?\n/, 1)[0];
    if (args[0] === "sudo" && /password|sudoers|not allowed|authentication|密码|不允许/i.test(detail))
      throw new Error("sudo -n 授权失败");
    if (/permission|access (is )?denied|elevation|administrator|拒绝访问|管理员权限/i.test(detail))
      throw new Error(args[0] === "sudo" ? "权限不足，请检查 sudo 授权" : "权限不足");
    throw new Error(detail || `${args[0]} 退出码 ${code}`);
  }
  return output;
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function cpuDirectories(root: string) {
  const policies = join(root, "cpufreq");
  const names = await readdir(policies).catch(error => { if (!isMissing(error)) throw error; return []; });
  const dirs = names.filter(name => /^policy\d+$/.test(name)).map(name => join(policies, name));
  if (dirs.length) return dirs;
  const cpus = (await readdir(root)).filter(name => /^cpu\d+$/.test(name));
  for (const cpu of cpus) {
    try {
      // Per-CPU symlinks may point to the same policy; write it only once.
      const dir = await realpath(join(root, cpu, "cpufreq"));
      if (!dirs.includes(dir)) dirs.push(dir);
    } catch (error) { if (!isMissing(error)) throw error; }
  }
  return dirs;
}

function frequency(value: string) {
  const khz = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(khz) || khz <= 0)
    throw new Error("cpufreq 频率无效");
  return khz;
}

export function createHardwarePower({ os = process.platform, uid = process.getuid?.(), run = runCommand,
  cpuRoot = "/sys/devices/system/cpu" }: PowerOptions = {}): PowerBackend {
  const needsSudo = os === "linux" && uid !== 0;
  const privileged = (args: string[], signal: AbortSignal, input?: string) =>
    run(needsSudo ? ["sudo", "-n", ...args] : args, signal, input);
  let gpuLimits: { defaultW?: number; minW?: number; maxW?: number } | undefined;

  return {
    async gpu(watts, signal, changed) {
      if (os !== "linux" && os !== "win32") throw new Error("当前平台不支持 GPU 功耗控制");
      if (!gpuLimits) {
        const output = await run(gpuQuery, signal);
        const [defaultW, minW, maxW] = output.trim().split(/\r?\n/, 1)[0].split(",").map(cell => {
          const value = Number(cell.trim());
          return Number.isFinite(value) && value > 0 ? value : undefined;
        });
        gpuLimits = { defaultW, minW, maxW };
      }
      const { defaultW, minW, maxW } = gpuLimits;
      if (watts !== null && (!Number.isFinite(watts) || watts <= 0)) throw new Error("GPU 功耗上限无效");
      const target = watts === null ? defaultW ?? maxW
        : minW !== undefined && maxW !== undefined && minW <= maxW ? clamp(watts, minW, maxW) : watts;
      if (target === undefined) throw new Error("无法读取 GPU 默认或最大功耗");
      signal.throwIfAborted();
      try { await privileged(["nvidia-smi", "-i", "0", "-pl", String(target)], signal); }
      catch (error) {
        // A killed command may have committed its write before reporting success.
        if (signal.aborted) changed();
        throw error;
      }
      changed();
    },
    async cpu(mhz, signal, changed) {
      const khz = mhz === null ? null : mhz * 1000;
      if (mhz !== null && (!Number.isSafeInteger(mhz) || mhz <= 0 || !Number.isSafeInteger(khz)))
        throw new Error("CPU 频率上限须为正整数");
      if (os === "win32") {
        signal.throwIfAborted();
        try {
          await run(["powercfg", "/setacvalueindex", "SCHEME_CURRENT", "SUB_PROCESSOR", "PROCFREQMAX",
            String(mhz ?? 0)], signal);
        } catch (error) {
          if (signal.aborted) changed();
          throw error;
        }
        changed(); // The plan has already been edited even if activation fails.
        signal.throwIfAborted();
        await run(["powercfg", "/setactive", "SCHEME_CURRENT"], signal);
        return;
      }
      if (os !== "linux") throw new Error("当前平台不支持 CPU 频率控制");
      let wrote = false;
      let failure: Error | undefined;
      for (const dir of await cpuDirectories(cpuRoot)) {
        signal.throwIfAborted();
        let min: number, max: number;
        try {
          min = frequency(await readFile(join(dir, "cpuinfo_min_freq"), { encoding: "utf8", signal }));
          max = frequency(await readFile(join(dir, "cpuinfo_max_freq"), { encoding: "utf8", signal }));
          if (min > max) throw new Error("cpufreq 频率范围无效");
        } catch (error) {
          failure ??= error as Error;
          continue;
        }
        const path = join(dir, "scaling_max_freq");
        const value = `${khz === null ? max : clamp(khz, min, max)}\n`;
        signal.throwIfAborted();
        try {
          if (needsSudo) await privileged(["tee", "--", path], signal, value);
          else await writeFile(path, value, { signal });
          wrote = true;
          changed();
        } catch (error) {
          if (signal.aborted) changed();
          const code = (error as NodeJS.ErrnoException).code;
          failure ??= code === "EACCES" || code === "EPERM" ? new Error("cpufreq 写入权限不足") : error as Error;
        }
      }
      if (failure) throw failure;
      if (!wrote) throw new Error("没有可用的 cpufreq 频率上限");
    },
  };
}
