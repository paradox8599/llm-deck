import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface Config {
  listen: string;
  api: string;
  binary: string;
  yaml: string;
  configDir?: string;
  workers: string[];
  tunnel: { enabled: boolean; binary: string; args: string[] };
  dataDir: string;
  logDir: string;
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

export function loadConfig(file?: string, listenOverride?: string): Config {
  const path = resolve(file ?? "config.toml");
  const root = file || existsSync(path) ? table(Bun.TOML.parse(readFileSync(path, "utf8")), path) : {};
  const dir = dirname(path);
  const server = table(root.server, "server");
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
  const binary = (name: string) => name.includes("/") ? resolve(dir, name) : name;
  const configDir = server.config_dir === undefined ? undefined : resolve(dir, text(server, "config_dir", ""));
  return {
    listen, api: addr.origin,
    binary: binary(text(server, "binary", "llama-swap")),
    yaml: resolve(dir, text(server, "config", "llama-swap.yaml")), configDir,
    workers: strings(server.workers ?? [], "workers"),
    tunnel: {
      enabled: tunnel.enabled === true, binary: binary(text(tunnel, "binary", "cloudflared")),
      args: strings(tunnel.args ?? ["tunnel", "--url", addr.origin], "tunnel.args"),
    },
    dataDir: resolve(dir, text(storage, "data_dir", "var/data")),
    logDir: resolve(dir, text(storage, "log_dir", "var/log")),
  };
}
