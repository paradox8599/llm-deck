import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createProcessTree } from "../src/platform/windows/process";

// Windows-only: the Job Object backend needs kernel32. These tests never send a
// console Ctrl+C (that would broadcast to every process on the console); they
// only signal the PIDs this test started. Unrelated processes are checked by
// keeping a sentinel outside the tree alive across stop().
const win32 = process.platform === "win32";

const fixture = String.raw`
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const [pidFile, mode] = process.argv.slice(2);
const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
  stdio: "ignore", detached: true, windowsHide: true,
});
grandchild.unref();
writeFileSync(pidFile, JSON.stringify({ self: process.pid, grandchild: grandchild.pid }));
if (mode === "hold") setTimeout(() => process.exit(0), 30000);
else setTimeout(() => process.exit(mode === "crash" ? 3 : 0), 250);
`;

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(check: () => boolean, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!check() && Date.now() < deadline) await Bun.sleep(50);
  return check();
}

function readPids(file: string) {
  return JSON.parse(readFileSync(file, "utf8")) as { self: number; grandchild: number };
}

function prepare() {
  const dir = mkdtempSync(join(tmpdir(), "deck-win-tree-"));
  const script = join(dir, "fixture.mjs");
  const pidFile = join(dir, "pids.json");
  writeFileSync(script, fixture);
  return { dir, script, pidFile };
}

async function removeFixture(dir: string) {
  // Windows can keep the child's working directory locked briefly after its PID exits.
  for (let tries = 0; ; tries++) {
    try { await rm(dir, { recursive: true, force: true }); return; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" || tries >= 10) throw error;
      await Bun.sleep(50);
    }
  }
}

for (const mode of ["normal", "crash"]) {
  test.skipIf(!win32)(`stop reclaims an orphan after ${mode} service exit`, async () => {
    const { dir, script, pidFile } = prepare();
    const tree = createProcessTree();
    try {
      const child = tree.launch(process.execPath, [script, pidFile, mode], process.env, dir);
      const closed = new Promise<number | null>(resolve => child.once("close", code => resolve(code)));
      expect(await until(() => existsSync(pidFile))).toBe(true);
      const pids = readPids(pidFile);
      expect(await closed).toBe(mode === "normal" ? 0 : 3);
      expect(alive(pids.grandchild)).toBe(true);
      await tree.stop();
      expect(await until(() => !alive(pids.grandchild))).toBe(true);
    } finally {
      await tree.stop();
      await removeFixture(dir);
    }
  });
}

test.skipIf(!win32)("a crashed launcher cannot let the service escape the job", async () => {
  const { dir, script, pidFile } = prepare();
  const tree = createProcessTree();
  try {
    const child = tree.launch(process.execPath, [script, pidFile, "hold"], process.env, dir);
    expect(await until(() => existsSync(pidFile))).toBe(true);
    const pids = readPids(pidFile);
    expect(alive(pids.self) && alive(pids.grandchild)).toBe(true);
    child.kill();
    expect(await until(() => child.exitCode !== null || child.signalCode !== null)).toBe(true);
    // Windows runtimes may already reap their immediate child on exit.
    // Any descendants still alive must be reclaimed even without the launcher.
    await tree.stop();
    expect(await until(() => !alive(pids.self) && !alive(pids.grandchild))).toBe(true);
  } finally {
    await tree.stop();
    await removeFixture(dir);
  }
});

test.skipIf(!win32)("stop reaches only the job and leaves unrelated processes alone", async () => {
  const { dir, script, pidFile } = prepare();
  const sentinel = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    stdio: "ignore", windowsHide: true,
  });
  const tree = createProcessTree();
  try {
    tree.launch(process.execPath, [script, pidFile, "hold"], process.env, dir);
    expect(await until(() => existsSync(pidFile))).toBe(true);
    const pids = readPids(pidFile);
    await tree.stop();
    expect(await until(() => !alive(pids.self) && !alive(pids.grandchild))).toBe(true);
    expect(sentinel.pid).toBeGreaterThan(1);
    expect(alive(sentinel.pid!)).toBe(true);
  } finally {
    await tree.stop();
    sentinel.kill();
    await removeFixture(dir);
  }
});

test.skipIf(!win32)("the kernel reclaims descendants when the Job owner dies without calling stop", async () => {
  const { dir, script, pidFile } = prepare();
  const backend = pathToFileURL(join(import.meta.dir, "../src/platform/windows/process.ts")).href;
  const owner = Bun.spawn([process.execPath, "-e", `
    import { createProcessTree } from ${JSON.stringify(backend)};
    const tree = createProcessTree();
    tree.launch(process.execPath, ${JSON.stringify([script, pidFile, "hold"])}, process.env);
    setTimeout(() => process.exit(0), 30000);
  `], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  try {
    expect(await until(() => existsSync(pidFile))).toBe(true);
    const pids = readPids(pidFile);
    expect(alive(pids.self) && alive(pids.grandchild)).toBe(true);
    owner.kill("SIGKILL");
    await owner.exited;
    expect(await until(() => !alive(pids.self) && !alive(pids.grandchild))).toBe(true);
  } finally {
    if (owner.exitCode === null) owner.kill();
    await owner.exited;
    await removeFixture(dir);
  }
}, 15_000);
