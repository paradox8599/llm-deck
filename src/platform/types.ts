import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import type { Host } from "../types";

export interface ProcessTree {
  launch(binary: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string): ChildProcess & { stdout: Readable; stderr: Readable };
  stop(): Promise<void>;
}

export interface Platform {
  startHost(onSample: (host: Host) => void, log: (message: string) => void): () => Promise<void>;
  createProcessTree(): ProcessTree;
  initConsole(): () => void;
  resolveBinary(directory: string, name: string): string;
}
