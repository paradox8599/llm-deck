import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import type { ProcessTree } from "../types";

interface Managed { child: ChildProcess; pid: number; closed: Promise<void> }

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
  const sessions = new Set(children.map(c => c.pid));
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

/** POSIX process groups: each managed service leads its own session. */
export class PosixProcessTree implements ProcessTree {
  private children: Managed[] = [];
  private stopping: Promise<void> | undefined;

  launch(binary: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
    if (this.stopping) throw new Error("进程树已关闭");
    const child = spawn(binary, args, { env, cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid) this.children.push({
      child, pid: child.pid, closed: new Promise(resolve => child.once("close", () => resolve())),
    });
    return child;
  }

  stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  private async shutdown() {
    const children = this.children;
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
      return alive;
    };
    const groups = managedGroups(children);
    // Let llama-swap stop its workers through its control pipe. Signalling the
    // whole tree first kills the engine while the worker is still using it.
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    }
    const grace = Date.now() + 5000;
    while (children.some(({ child }) => child.exitCode === null && child.signalCode === null)
        && Date.now() < grace) await Bun.sleep(50);
    for (const group of managedGroups(children)) groups.add(group);
    if (signalAll(groups, "SIGTERM")) {
      const deadline = Date.now() + 2200;
      while (Date.now() < deadline && signalAll(groups, 0)) await Bun.sleep(50);
      if (signalAll(groups, 0)) signalAll(groups, "SIGKILL");
    }
    // Drain both pipes before closing the run log.
    await Promise.all(children.map(proc => proc.closed));
  }
}

export function createProcessTree(): ProcessTree {
  return new PosixProcessTree();
}
