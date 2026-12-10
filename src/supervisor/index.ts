import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Config } from "../config";
import { platform } from "../platform";
import type { ProcessTree } from "../platform/types";
import { assembleFragments } from "../fragments";

export { workerGroups } from "../platform/linux/process";

export class LogTail {
  private lines: string[] = [];
  private next = 0;
  push(line: string) {
    this.lines[this.next] = line;
    this.next = (this.next + 1) % 240;
  }
  snapshot(): string[] {
    return this.lines.slice(this.next).concat(this.lines.slice(0, this.next));
  }
}

export class RunLog {
  readonly tail = new LogTail();
  private readonly fd: number;
  constructor(directory: string, private plain: boolean) {
    mkdirSync(directory, { recursive: true });
    this.fd = openSync(join(directory, `${new Date().toISOString().replace(/:/g, "-")}-${process.pid}.log`), "ax");
  }
  write = (message: string) => {
    const line = `${new Date().toISOString()}  ${message.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 8192)}`;
    writeSync(this.fd, line + "\n");
    this.tail.push(line);
    if (this.plain) process.stdout.write(line + "\n");
  };
  close() { closeSync(this.fd); }
}

type TunnelState = "连接中" | "已连接" | "重连中" | "已退出";

/** Only emit known event names and numeric indices: startup/config logs may contain credentials. */
function tunnelEvent(line: string) {
  let message = line.trim();
  let index: unknown;
  if (message.startsWith("{")) {
    try {
      const json = JSON.parse(message);
      if (typeof json?.message !== "string") return;
      message = json.message;
      index = json.connIndex;
    } catch { return; }
  } else {
    index = /\bconnIndex=(\d+)\b/.exec(message)?.[1];
    message = message.replace(/^(?:\S+\s+)?(?:INF|WRN|ERR|DBG)\s+/, "");
  }
  const event = /^(Registered tunnel connection|Unregistered tunnel connection|Connection terminated|Retrying connection|Tunnel connection (?:failed|terminated))\b/i.exec(message)?.[1];
  if (!event) return;
  const id = /^\d+$/.test(String(index)) ? String(index) : undefined;
  return { event, id, registered: /^registered/i.test(event) };
}

/**
 * A spread environment is an ordinary object, so Windows' case-insensitive
 * names become case-sensitive. Never echo values: only remove the name.
 */
export function stripEnvironment(env: NodeJS.ProcessEnv, name: string, windows = process.platform === "win32") {
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (windows ? key.toUpperCase() === upper : key === name) delete env[key];
  }
}

export class Supervisor {
  private quitting = false;
  private readonly processes: ProcessTree = platform.createProcessTree();
  constructor(private config: Config, private log: (s: string) => void, private failed: (s: string) => void,
    private tunnelState: (state: TunnelState) => void = () => {}) {}

  private launch(label: string, binary: string, args: string[], env: NodeJS.ProcessEnv = { ...process.env }, cwd?: string) {
    const tunnel = label === "cloudflared";
    const quickTunnel = tunnel && args.includes("--url") && !args.includes("run");
    if (tunnel && args.some(arg => arg === "--token-file" || arg.startsWith("--token-file=")))
      stripEnvironment(env, "TUNNEL_TOKEN");
    const connected = new Set<string>();
    let ended = false;
    const tunnelExit = (reason: string) => {
      if (ended) return;
      ended = true;
      this.log(`cloudflared 已退出 (${reason})`);
      this.tunnelState("已退出");
    };
    if (tunnel) this.tunnelState("连接中");
    const child = this.processes.launch(binary, args, env, cwd);
    for (const pipe of [child.stdout, child.stderr])
      createInterface({ input: pipe }).on("line", line => {
        if (!tunnel) { this.log(`${label}  ${line}`); return; }
        // Quick tunnels announce a generated public hostname in a banner.
        const quickUrl = quickTunnel && /\bhttps:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i.exec(line)?.[0];
        if (quickUrl) this.log(`cloudflared  ${quickUrl}`);
        const entry = tunnelEvent(line);
        if (!entry || ended || this.quitting) return;
        this.log(`cloudflared  ${entry.event}${entry.id === undefined ? "" : ` connIndex=${entry.id}`}`);
        const id = entry.id ?? "unindexed";
        if (entry.registered) connected.add(id);
        else connected.delete(id);
        this.tunnelState(connected.size ? "已连接" : "重连中");
      });
    child.on("error", error => {
      if (this.quitting) return;
      if (tunnel) tunnelExit((error as NodeJS.ErrnoException).code ?? "启动失败");
      else this.failed(`${label}: ${error.message}`);
    });
    child.on("exit", (code, signal) => {
      if (this.quitting) return;
      if (tunnel) tunnelExit(String(signal ?? code));
      else this.failed(`${label} 已退出 (${signal ?? code})`);
    });
    this.log(`启动 ${label} · pid ${child.pid ?? "—"}`);
  }

  async start(tunnel: boolean, signal: AbortSignal) {
    const { binary, yaml, listen, api } = this.config;
    const configDir = assembleFragments(this.config);
    const args = ["-config", yaml, "-listen", listen];
    if (configDir) args.push("-config-dir", configDir);
    const env = { ...process.env };
    for (const [name, value] of Object.entries(this.config.env)) {
      if (process.platform === "win32") stripEnvironment(env, name);
      env[name] = value;
    }
    this.launch("llama-swap", binary, args, env, this.config.cwd);
    const until = Date.now() + 60_000;
    while (!signal.aborted && Date.now() < until) {
      try {
        const response = await fetch(`${api}/v1/models`, {
          redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(1200)]),
        });
        if (response.ok && Array.isArray((await response.json() as { data?: unknown }).data)) {
          if (signal.aborted) return;
          this.log("llama-swap /v1/models 已就绪");
          if (tunnel) {
            try { this.launch("cloudflared", this.config.tunnel.binary, this.config.tunnel.args); }
            catch {
              this.log("cloudflared 已退出 (启动失败)");
              this.tunnelState("已退出");
            }
          }
          return;
        }
        await response.body?.cancel();
      } catch { /* Startup connection refusals are expected until the listen socket opens. */ }
      if (!signal.aborted) await Bun.sleep(300);
    }
    if (!signal.aborted) throw new Error(`60s 内未就绪：${api}/v1/models`);
  }

  async stop(finalPoll: () => Promise<void>) {
    this.quitting = true;
    try {
      await finalPoll();
    } finally {
      await this.processes.stop();
    }
  }
}
