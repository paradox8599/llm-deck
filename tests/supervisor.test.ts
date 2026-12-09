import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { LogTail, Supervisor, workerGroups } from "../src/supervisor";

test("Linux shutdown includes nested worker groups and excludes other sessions", () => {
  const groups = workerGroups(new Set([100]), [
    "305 (nested (worker)) S 300 305 300", "300 (new session) S 200 300 300",
    "200 (strata) S 100 200 100", "100 (swap) S 77 100 100",
    "400 (orphan) S 1 400 100", "600 (unrelated) S 1 600 600",
  ]);
  expect([...groups].sort()).toEqual([100, 200, 300, 305, 400]);
});

test("log snapshots stay chronological when the ring wraps", () => {
  const log = new LogTail();
  for (let n = 0; n < 240; n++) log.push(String(n));
  const paused = log.snapshot();
  log.push("240");
  expect(paused[0]).toBe("0");
  expect(log.snapshot()).toEqual([...paused.slice(1), "240"]);
});

test("managed children receive argv; final poll precedes process-group cleanup", async () => {
  const root = join(import.meta.dir, "../.local/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "supervisor-"));
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch: req => new URL(req.url).pathname === "/v1/models" ? Response.json({ data: [] }) : new Response(null, { status: 404 }) });
  const executable = join(dir, "fixture");
  const workerFile = join(dir, "worker.pid");
  writeFileSync(executable, `#!/bin/sh\necho "ARGV=$*"\nsleep 90 &\necho "$!" > "${workerFile}"\nwait\n`, { mode: 0o700 });
  const configFile = join(dir, "config.toml");
  writeFileSync(configFile, `[server]\nbinary="${executable}"\nconfig="swap.yaml"\nconfig_dir="models.d"\nlisten="127.0.0.1:${api.port}"\n`);
  const config = loadConfig(configFile);
  const logs: string[] = [];
  let failure: string | undefined, pid: number | undefined;
  const supervisor = new Supervisor(config, s => logs.push(s), s => { failure = s; });
  let finalPolls = 0;
  try {
    await supervisor.start(false, new AbortController().signal);
    for (let i = 0; i < 100 && !await Bun.file(workerFile).exists(); i++) await Bun.sleep(10);
    pid = Number(await Bun.file(workerFile).text());
    expect(pid).toBeGreaterThan(1);
  } finally {
    try {
      await supervisor.stop(async () => {
        if (pid) process.kill(pid, 0);
        finalPolls++;
      });
    } finally {
      api.stop(true);
      rmSync(dir, { force: true, recursive: true });
    }
  }
  expect(finalPolls).toBe(1);
  expect(failure).toBeUndefined();
  expect(logs.join("\n")).toContain(`ARGV=-config ${config.yaml} -listen ${config.listen} -config-dir ${config.configDir}`);
  expect(() => process.kill(pid!, 0)).toThrow();
});
