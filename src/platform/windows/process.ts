import { spawn } from "node:child_process";
import { dlopen } from "bun:ffi";
import { join } from "node:path";
import type { ProcessTree } from "../types";

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;

// Open lazily so importing this module on another platform never touches a DLL.
function kernel() {
  const dll = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "kernel32.dll");
  return dlopen(dll, {
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "u64" },
    SetInformationJobObject: { args: ["u64", "u32", "ptr", "u32"], returns: "i32" },
    AssignProcessToJobObject: { args: ["u64", "u64"], returns: "i32" },
    TerminateJobObject: { args: ["u64", "u32"], returns: "i32" },
    QueryInformationJobObject: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  }).symbols;
}
type Kernel = ReturnType<typeof kernel>;
type Handle = ReturnType<Kernel["CreateJobObjectW"]>;

let native: Kernel | undefined;
function api(): Kernel {
  return native ??= kernel();
}

export interface StartMessage { binary: string; args: string[]; env: NodeJS.ProcessEnv; cwd?: string }

/**
 * A Job Object kills every member when its last handle closes, which covers a
 * crash of this process. The process must already be a member before it runs
 * the service: a Bun launcher waits on stdin, is assigned while idle, and only
 * then starts the real executable (children inherit the job).
 */
export class WindowsProcessTree implements ProcessTree {
  private job?: Handle;
  private closed: Promise<void>[] = [];
  private stopping: Promise<void> | undefined;

  private ensureJob(): Handle {
    if (this.job !== undefined) return this.job;
    const k = api();
    const job = k.CreateJobObjectW(null, null);
    if (!job) throw new Error(`CreateJobObjectW 失败 (${k.GetLastError()})`);
    const size = process.arch === "x64" || process.arch === "arm64" ? 144 : 104;
    const info = new Uint8Array(size);
    new DataView(info.buffer).setUint32(16, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, true);
    if (!k.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, info, size)) {
      const code = k.GetLastError();
      k.CloseHandle(job);
      throw new Error(`SetInformationJobObject 失败 (${code})`);
    }
    this.job = job;
    return job;
  }

  private assign(pid: number) {
    const k = api();
    const job = this.ensureJob();
    const handle = k.OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA, 0, pid);
    if (!handle) throw new Error(`OpenProcess(${pid}) 失败 (${k.GetLastError()})`);
    try {
      if (!k.AssignProcessToJobObject(job, handle))
        throw new Error(`AssignProcessToJobObject(${pid}) 失败 (${k.GetLastError()})`);
    } finally {
      k.CloseHandle(handle);
    }
  }

  launch(binary: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
    if (this.stopping) throw new Error("进程树已关闭");
    // detached/no-console keeps the console's Ctrl+C away from the helper (and
    // the service it starts) so a final poll can finish; pipes stay connected.
    const helper = spawn(process.execPath, [join(import.meta.dir, "launcher.ts")], {
      env: process.env, stdio: ["pipe", "pipe", "pipe"], detached: true, windowsHide: true,
    });
    if (!helper.pid) {
      // spawn reports an async error through this child, just like the POSIX backend.
      return helper;
    }
    helper.stdin.on("error", () => { /* The helper may exit before the start message. */ });
    this.closed.push(new Promise(resolve => helper.once("close", () => resolve())));
    try {
      // Nothing has been started yet: the helper is blocked reading stdin.
      this.assign(helper.pid);
    } catch (error) {
      helper.kill();
      throw error;
    }
    const message: StartMessage = { binary, args, env, cwd };
    helper.stdin.end(JSON.stringify(message));
    return helper;
  }

  stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  private async shutdown() {
    if (this.job !== undefined) {
      const k = api();
      try {
        // Close-on-owner-death is the crash guarantee. On orderly shutdown keep
        // the handle long enough to verify that even orphaned members have exited.
        if (!k.TerminateJobObject(this.job, 0)) throw new Error(`TerminateJobObject 失败 (${k.GetLastError()})`);
        const accounting = Buffer.alloc(48); // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
        const until = performance.now() + 5000;
        for (;;) {
          if (!k.QueryInformationJobObject(this.job, 1, accounting, accounting.length, null))
            throw new Error(`QueryInformationJobObject 失败 (${k.GetLastError()})`);
          if (accounting.readUInt32LE(40) === 0) break; // ActiveProcesses
          if (performance.now() >= until) throw new Error("Job 内进程未在五秒内退出");
          await Bun.sleep(20);
        }
      } finally {
        if (!k.CloseHandle(this.job)) throw new Error(`CloseHandle(job) 失败 (${k.GetLastError()})`);
        this.job = undefined;
      }
    }
    await Promise.all(this.closed);
  }
}

export function createProcessTree(): ProcessTree {
  return new WindowsProcessTree();
}
