import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { LogTail, Supervisor, workerGroups } from "../src/supervisor";

// These cases write `#!/bin/sh` fixtures and drive the POSIX process-group /
// SIGTERM path. Windows process-tree behaviour is covered by its own suite.
const testPosix = process.platform === "win32" ? test.skip : test;

async function waitForFixture(ready: () => boolean | Promise<boolean>) {
  // Shell fixtures can take over a second to start on macOS in the full suite.
  const deadline = performance.now() + 3_000;
  while (!await ready() && performance.now() < deadline) await Bun.sleep(10);
}

testPosix("tunnel state follows individual connections; tunnel failure leaves the server managed", async () => {
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ data: [] }) });
  const root = join(import.meta.dir, "../.local/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "tunnel-"));
  // An explicit, empty config keeps this test off the deployment machine's real
  // ./config.toml (which may carry fragments/cwd/env) and its defaults.
  const configFile = join(dir, "deck.toml");
  writeFileSync(configFile, "");
  const config = loadConfig(configFile, `127.0.0.1:${api.port}`);
  config.binary = join(dir, "server");
  writeFileSync(config.binary, "#!/bin/sh\nexec sleep 90\n", { mode: 0o700 });
  config.tunnel = { enabled: true, binary: join(dir, "connector"), args: ["run", "--token-file", "/unused"] };
  writeFileSync(config.tunnel.binary, `#!/bin/sh
test -z "\${TUNNEL_TOKEN+x}" || exit 9
echo "arbitrary private diagnostic"
echo "2026-12-09T01:02:03Z INF Registered tunnel connection connIndex=0"
echo '{"message":"Registered tunnel connection","connIndex":1}'
echo "ERR Connection terminated connIndex=0"
echo '{"message":"Retrying connection in up to 1s","connIndex":1}'
echo "INF Registered tunnel connection connIndex=1"
exit 23
`, { mode: 0o700 });
  const logs: string[] = [], states: string[] = [], failures: string[] = [];
  const supervisor = new Supervisor(config, line => logs.push(line), msg => failures.push(msg),
    state => states.push(state));
  const previous = process.env.TUNNEL_TOKEN;
  process.env.TUNNEL_TOKEN = ""; // Presence alone would make the fixture exit 9.
  try {
    await supervisor.start(true, new AbortController().signal);
    await waitForFixture(() => states.at(-1) === "已退出");
    expect(states).toEqual(["连接中", "已连接", "已连接", "已连接", "重连中", "已连接", "已退出"]);
    expect(logs).toContain("cloudflared 已退出 (23)");
    expect(logs.join("\n")).not.toContain("arbitrary private diagnostic");
    expect(failures).toEqual([]);
    const pid = Number(logs.find(line => line.startsWith("启动 llama-swap"))?.split(" ").at(-1));
    expect(process.kill(pid, 0)).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.TUNNEL_TOKEN;
    else process.env.TUNNEL_TOKEN = previous;
    await supervisor.stop(async () => {});
    api.stop(true);
    rmSync(dir, { force: true, recursive: true });
  }
});

// Pure parser: exercises the Linux stat format on every platform, no signals.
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

testPosix("managed children receive argv; final poll precedes process-group cleanup", async () => {
  const root = join(import.meta.dir, "../.local/tmp");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "supervisor-"));
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch: req => new URL(req.url).pathname === "/v1/models" ? Response.json({ data: [] }) : new Response(null, { status: 404 }) });
  const executable = join(dir, "fixture");
  const workerFile = join(dir, "worker.pid");
  // A real llama-swap needs its engine alive while its own TERM handler runs.
  writeFileSync(executable, `#!/bin/sh
echo "ARGV=$*"
sleep 90 &
worker=$!
trap 'sleep 0.1; if kill -0 "$worker" 2>/dev/null; then echo GRACEFUL; fi; kill "$worker" 2>/dev/null; wait; exit 0' TERM
echo "$worker" > "${workerFile}"
wait
`, { mode: 0o700 });
  const configFile = join(dir, "config.toml");
  writeFileSync(configFile, `[server]\nbinary="${executable}"\nconfig="swap.yaml"\nconfig_dir="models.d"\nlisten="127.0.0.1:${api.port}"\n`);
  const config = loadConfig(configFile);
  const logs: string[] = [];
  let failure: string | undefined, pid: number | undefined;
  const supervisor = new Supervisor(config, s => logs.push(s), s => { failure = s; });
  let finalPolls = 0;
  try {
    await supervisor.start(false, new AbortController().signal);
    await waitForFixture(() => Bun.file(workerFile).exists());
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
  expect(logs.join("\n")).toContain("GRACEFUL");
  expect(logs.join("\n")).toContain(`ARGV=-config ${config.yaml} -listen ${config.listen} -config-dir ${config.configDir}`);
  expect(() => process.kill(pid!, 0)).toThrow();
});
