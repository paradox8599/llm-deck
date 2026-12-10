import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RequestStore } from "../src/store/db";

// This fixture uses /bin/sh and POSIX kill(SIGINT). A Windows console Ctrl+C
// is a console event; killing a child by PID does not exercise that interaction.
const testPosix = process.platform === "win32" ? test.skip : test;

testPosix("--plain persists a request first reported during shutdown", async () => {
  const tmp = join(import.meta.dir, "../.local/tmp");
  mkdirSync(tmp, { recursive: true });
  const dir = mkdtempSync(join(tmp, "plain-"));
  let final = false;
  const firstActivity = Promise.withResolvers<void>();
  const api = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    switch (new URL(req.url).pathname) {
      case "/v1/models": return Response.json({ data: [{ id: "fixture" }] });
      case "/running": return Response.json({ running: [] });
      case "/api/metrics/activity":
        firstActivity.resolve();
        return Response.json({ page: 1, total_pages: 1, data: final ? [{
          id: 42, timestamp: new Date().toISOString(), model: "fixture", resp_status_code: 200,
          req_path: "/v1/completions", tokens: { input: 64, cache: 32, output: 16 },
        }] : [] });
      default: return new Response(null, { status: 404 });
    }
  } });
  const binary = join(dir, "fixture");
  // The test owns the HTTP socket; the managed child stands in for the service process.
  writeFileSync(binary, "#!/bin/sh\nexec sleep 60\n", { mode: 0o700 });
  const config = join(dir, "deck.toml");
  writeFileSync(config, `[server]
binary="${binary}"
listen="127.0.0.1:${api.port}"
[tunnel]
enabled=true
binary="${binary}"
args=["tunnel","run","test"]
[storage]
data_dir="db"
log_dir="logs"
`);
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "--plain", "--config", config], {
    stdout: "pipe", stderr: "pipe",
  });
  const output = new Response(proc.stdout).text(), err = new Response(proc.stderr).text();
  try {
    await Promise.race([firstActivity.promise, proc.exited.then(async () => { throw new Error(await err); }),
      Bun.sleep(4000).then(() => { throw new Error("collector did not reach the fixture"); })]);
    final = true;
    proc.kill("SIGINT");
    expect(await proc.exited).toBe(0);
    expect(await output).toMatch(/\/v1\/models 已就绪[\s\S]*启动 cloudflared/);
    expect(await err).toBe("");
    const db = new RequestStore(join(dir, "db", "requests.sqlite"), 0);
    try {
      expect(db.list("all")).toMatchObject([{ model: "fixture", status: "Done", input: 64, output: 16 }]);
    } finally { db.close(); }
  } finally {
    if (proc.exitCode === null) proc.kill("SIGTERM");
    await proc.exited;
    api.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 12_000);
