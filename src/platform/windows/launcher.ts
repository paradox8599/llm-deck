import { spawn } from "node:child_process";
import type { StartMessage } from "./process";

// EOF without a complete instruction means the owner died before assigning
// this helper to its Job. Never include the instruction (it contains env) in diagnostics.
let start: StartMessage;
try {
  start = JSON.parse(await Bun.stdin.text()) as StartMessage;
} catch {
  process.exit(127);
}
const service = spawn(start.binary, start.args, {
  env: start.env, cwd: start.cwd, stdio: ["ignore", "inherit", "inherit"], windowsHide: true,
});
service.on("error", (error: NodeJS.ErrnoException) => {
  console.error(`llm-deck launcher: ${error.code ?? "spawn failed"}`);
  process.exit(127);
});
service.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
