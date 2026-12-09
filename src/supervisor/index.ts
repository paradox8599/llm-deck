import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Config } from "../config";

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

interface Managed { child: ChildProcess; pid: number; group: boolean; closed: Promise<void> }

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

// detached:true makes the child a session leader on Linux. Collect other groups
// in that session (including orphaned members), and follow parent links to
// workers that created nested sessions of their own.
export function workerGroups(sessions: Set<number>, stats: Iterable<string>) {
  const groups = new Set(sessions);
  const family = new Map<number, { pid: number; group: number }[]>();
  const owned = new Set(sessions);
  for (const stat of stats) {
    const pid = parseInt(stat, 10);
    const [, parent, pgid, sid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const group = Number(pgid);
    if (!(group > 1)) continue;
    if (sessions.has(Number(sid))) { groups.add(group); owned.add(pid); }
    const siblings = family.get(Number(parent)) ?? [];
    siblings.push({ pid, group });
    family.set(Number(parent), siblings);
  }
  for (const parent of owned) {
    for (const child of family.get(parent) ?? []) {
      groups.add(child.group);
      owned.add(child.pid);
    }
  }
  return groups;
}

function managedGroups(children: Managed[]) {
  const sessions = new Set(children.filter(c => c.group).map(c => c.pid));
  if (process.platform !== "linux" || !sessions.size) return sessions;
  const stats: string[] = [];
  let pids: string[];
  try { pids = readdirSync("/proc"); } catch { return sessions; }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    try { stats.push(readFileSync(`/proc/${pid}/stat`, "utf8")); }
    catch { /* A process can exit between readdir and read. */ }
  }
  return workerGroups(sessions, stats);
}
export class Supervisor {
  private children: Managed[] = [];
  private quitting = false;
  constructor(private config: Config, private log: (s: string) => void, private failed: (s: string) => void,
    private tunnelState: (state: TunnelState) => void = () => {}) {}

  private launch(label: string, binary: string, args: string[]) {
    const group = process.platform !== "win32";
    const tunnel = label === "cloudflared";
    const quickTunnel = tunnel && args.includes("--url") && !args.includes("run");
    const env = { ...process.env };
    if (tunnel && args.some(arg => arg === "--token-file" || arg.startsWith("--token-file="))) delete env.TUNNEL_TOKEN;
    const connected = new Set<string>();
    let ended = false;
    const tunnelExit = (reason: string) => {
      if (ended) return;
      ended = true;
      this.log(`cloudflared 已退出 (${reason})`);
      this.tunnelState("已退出");
    };
    if (tunnel) this.tunnelState("连接中");
    const child = spawn(binary, args, { env, detached: group, stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid) this.children.push({
      child, pid: child.pid, group, closed: new Promise(resolve => child.once("close", () => resolve())),
    });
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
    const { binary, yaml, configDir, listen, api } = this.config;
    const args = ["-config", yaml, "-listen", listen];
    if (configDir) args.push("-config-dir", configDir);
    this.launch("llama-swap", binary, args);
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
    const signalAll = (groups: Set<number>, signal: NodeJS.Signals | 0) => {
      let alive = false;
      for (const pgid of groups) {
        try {
          process.kill(-pgid, signal);
          alive = true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          // A Darwin group in the middle of being reaped can temporarily have
          // no signalable members. Retry the probe; never swallow a failed kill.
          if (signal === 0 && code === "EPERM") { alive = true; continue; }
          if (code !== "ESRCH") throw error;
          groups.delete(pgid);
        }
      }
      for (const { child, group } of this.children) {
        if (!group && child.exitCode === null && child.signalCode === null) alive = child.kill(signal) || alive;
      }
      return alive;
    };
    try {
      await finalPoll();
    } finally {
      const groups = managedGroups(this.children);
      // Let llama-swap stop Strata through its control pipe. Signalling the
      // whole tree first kills the engine while the worker is still using it.
      for (const { child } of this.children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      }
      const grace = Date.now() + 5000;
      while (this.children.some(({ child }) => child.exitCode === null && child.signalCode === null)
          && Date.now() < grace) await Bun.sleep(50);
      for (const group of managedGroups(this.children)) groups.add(group);
      if (signalAll(groups, "SIGTERM")) {
        const deadline = Date.now() + 2200;
        while (Date.now() < deadline && signalAll(groups, 0)) await Bun.sleep(50);
        if (signalAll(groups, 0)) signalAll(groups, "SIGKILL");
      }
      // Drain both pipes before closing the run log.
      await Promise.all(this.children.map(proc => proc.closed));
    }
  }
}
