import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { platform } from "./platform";
import { DEFAULT_POWER_PRESETS, type PowerKey, type PowerPresets } from "./power";

export interface Config {
  listen: string;
  api: string;
  binary: string;
  yaml: string;
  configDir?: string;
  fragments: Record<string, string>;
  cwd?: string;
  env: Record<string, string>;
  workers: string[];
  tunnel: { enabled: boolean; binary: string; args: string[] };
  dataDir: string;
  logDir: string;
  powerPresets: PowerPresets;
  /** Shared by the service log and its fragment snapshot, when assembling fragments. */
  runDir?: string;
}

function table(value: unknown, name: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${name} 必须是 TOML 表`);
  return value as Record<string, unknown>;
}
function text(section: Record<string, unknown>, key: string, fallback: string): string {
  const value = section[key] ?? fallback;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} 必须是非空字符串`);
  return value;
}
function strings(value: unknown, key: string): string[] {
  if (!Array.isArray(value) || !value.every(s => typeof s === "string"))
    throw new Error(`${key} 必须是字符串数组`);
  return value;
}

function powerPresets(root: unknown): PowerPresets {
  const presets: Record<PowerKey, PowerPresets[PowerKey]> = { ...DEFAULT_POWER_PRESETS };
  for (const [key, value] of Object.entries(table(root, "power_presets"))) {
    if (!/^[1-4]$/.test(key)) throw new Error(`无效的功耗档位: ${key}`);
    const index = Number(key) as PowerKey;
    const path = `power_presets.${key}`;
    const section = table(value, path);
    const fallback = DEFAULT_POWER_PRESETS[index];
    function limit(field: string, defaultValue: number | null) {
      const value = section[field];
      if (value === undefined) return defaultValue;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0
        || (field === "cpu_max_mhz" && (!Number.isSafeInteger(value) || !Number.isSafeInteger(value * 1000))))
        throw new Error(`${path}.${field} 必须是有效上限（0 表示不限制）`);
      if (index === 1 && value !== 0) throw new Error(`${path}.${field} 必须为 0（1 档恢复默认上限）`);
      return value === 0 ? null : value;
    }
    presets[index] = { name: text(section, "name", fallback.name),
      gpuPowerW: limit("gpu_power_w", fallback.gpuPowerW), cpuMaxMhz: limit("cpu_max_mhz", fallback.cpuMaxMhz) };
  }
  return presets;
}

export function loadConfig(file?: string, listenOverride?: string): Config {
  const path = resolve(file ?? "config.toml");
  const root = file || existsSync(path) ? table(Bun.TOML.parse(readFileSync(path, "utf8")), path) : {};
  const dir = dirname(path);
  const server = { ...table(root.server, "server"), ...table(root.llama_swap, "llama_swap") };
  const workers = table(root.workers, "workers");
  const tunnel = table(root.tunnel, "tunnel");
  const storage = table(root.storage, "storage");
  const listen = listenOverride ?? text(server, "listen", "127.0.0.1:8080");
  if (!/^(?:\[[\da-f:]+\]|[\w.-]*):\d+$/i.test(listen))
    throw new Error("listen 格式应为 host:port 或 [IPv6]:port");
  const addr = new URL(`http://${listen.startsWith(":") ? "127.0.0.1" + listen : listen}`);
  if (Number(listen.slice(listen.lastIndexOf(":") + 1)) < 1) throw new Error("listen 端口无效");
  if (addr.hostname === "0.0.0.0") addr.hostname = "127.0.0.1";
  if (addr.hostname === "[::]") addr.hostname = "[::1]";
  if (tunnel.enabled !== undefined && typeof tunnel.enabled !== "boolean")
    throw new Error("tunnel.enabled 必须是布尔值");
  const binary = (name: string) => platform.resolveBinary(dir, name);
  const configDir = server.config_dir === undefined ? undefined : resolve(dir, text(server, "config_dir", ""));
  const fragments: Record<string, string> = {};
  for (const [dest, source] of Object.entries(table(server.fragments, "llama_swap.fragments"))) {
    // A portable filename, never a path, wildcard, stream, or DOS device name.
    if (!/^[\w-][\w.-]*\.ya?ml$/i.test(dest) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(dest))
      throw new Error(`无效的片段目标文件名: ${dest}`);
    if (typeof source !== "string" || !source.trim()) throw new Error(`片段 ${dest} 缺少源文件`);
    fragments[dest] = resolve(dir, source);
  }
  const names = Object.keys(fragments);
  if (new Set(names.map(n => n.toLowerCase())).size !== names.length) throw new Error("片段文件名重复");
  if (configDir && names.length) throw new Error("config_dir 与 fragments 不能同时配置");
  const env: Record<string, string> = Object.create(null);
  for (const section of [server.env, workers.env]) {
    for (const [key, value] of Object.entries(table(section, "env"))) {
      if (!key || /[=\0]/.test(key) || typeof value !== "string" || value.includes("\0"))
        throw new Error("env 必须包含有效环境变量名和字符串值");
      env[key] = value;
    }
  }
  return {
    listen, api: addr.origin,
    binary: binary(text(server, "binary", "llama-swap")),
    yaml: resolve(dir, text(server, "config", "llama-swap.yaml")), configDir,
    fragments, env, cwd: server.cwd === undefined ? undefined : resolve(dir, text(server, "cwd", "")),
    workers: strings(workers.urls ?? server.workers ?? [], "workers"),
    tunnel: {
      enabled: tunnel.enabled === true, binary: binary(text(tunnel, "binary", "cloudflared")),
      args: strings(tunnel.args ?? ["tunnel", "--url", addr.origin], "tunnel.args"),
    },
    dataDir: resolve(dir, text(storage, "data_dir", "var/data")),
    logDir: resolve(dir, text(storage, "log_dir", "var/log")),
    powerPresets: powerPresets(root.power_presets),
  };
}
