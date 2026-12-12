#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { version } from "../package.json";
import { platform } from "./platform";
import { createHardwarePower } from "./platform/power";
import { loadConfig } from "./config";
import { createPowerController, type PowerController } from "./power";
import { RequestStore } from "./store/db";
import { busyState } from "./store/history";
import { pointFromSnapshot, TimeSeries } from "./store/timeseries";
import { monitorEvents } from "./store/events";
import { LogTail, RunLog, Supervisor } from "./supervisor";
import { startGpu } from "./collectors/gpu";
import { startHost } from "./collectors/host";
import type { LlamaCollector } from "./collectors/llama";
import { startMock } from "./collectors/mock";
import type { Snapshot } from "./types";

const help = `LLM Deck ${version} · 本地推理控制台

用法: bun src/cli.ts [选项]
  (默认)           托管 llama-swap，进入全屏终端
  --plain          托管服务并输出文本日志
  --attach         仅监控；API 离线时继续采集硬件
  --monitor        --attach 的别名
  --mock           本地模拟 RTX 4090 / Strata，不启动服务
  --config <path>  TOML 配置文件（默认 ./config.toml）
  --listen <addr>  覆盖 llama-swap 监听地址 / 附着地址
  --tunnel         托管模式下启动 cloudflared（默认关闭）
  --help           显示帮助
  --version        显示版本

全屏: Tab/Shift+Tab 或 F1–F4 切页，1-4 功耗档位，Enter 详情，Esc 返回，q 或 Ctrl-C 退出。`;

async function main() {
  const restore = platform.initConsole();
  try { await run(); } finally { restore(); }
}

async function run() {
  const { values: args } = parseArgs({ args: Bun.argv.slice(2), options: {
    help: { type: "boolean", short: "h" }, version: { type: "boolean" },
    mock: { type: "boolean" }, plain: { type: "boolean" }, attach: { type: "boolean" },
    monitor: { type: "boolean" }, config: { type: "string" }, listen: { type: "string" },
    tunnel: { type: "boolean" },
  } });
  if (args.help) { console.log(help); return; }
  if (args.version) { console.log(version); return; }
  const attach = args.attach || args.monitor;
  if (Number(!!attach) + Number(!!args.mock) + Number(!!args.plain) > 1)
    throw new Error("--plain、--attach 和 --mock 是互斥模式");
  if (args.tunnel && (attach || args.mock)) throw new Error("--tunnel 仅用于托管模式");
  if (!args.plain && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error("全屏模式需要 TTY；文本托管使用 --plain");
  const config = loadConfig(args.config, args.listen);
  // Simulated sessions never open the live database or write simulated service logs.
  const started = Date.now() - (args.mock ? 6 * 60_000 : 0);
  if (!args.mock) mkdirSync(config.dataDir, { recursive: true });
  const db = new RequestStore(args.mock ? ":memory:" : join(config.dataDir, "requests.sqlite"), started);
  const tunnelEnabled = !attach && !args.mock && (!!args.tunnel || config.tunnel.enabled);
  let runLog: RunLog | undefined;
  let stopMock: (() => void) | undefined, stopUI: (() => Promise<void>) | undefined;
  let stopGpu: (() => Promise<void>) | undefined, stopHost: (() => Promise<void>) | undefined;
  let collector: LlamaCollector | undefined, supervisor: Supervisor | undefined;
  let power: PowerController | undefined;
  let sampler: ReturnType<typeof setInterval> | undefined, startup: Promise<void> | undefined;
  const controller = new AbortController();
  const stopped = Promise.withResolvers<void>();
  let failure: unknown;
  const exit = (error?: unknown) => {
    if (error && !failure) failure = error;
    controller.abort();
    stopped.resolve();
  };
  const quit = () => exit();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, quit);
  try {
    if (!args.mock) {
      if (!attach && Object.keys(config.fragments).length) {
        mkdirSync(config.logDir, { recursive: true });
        config.runDir = mkdtempSync(join(config.logDir, "run-"));
      }
      runLog = new RunLog(config.runDir ?? config.logDir, !!args.plain);
    }
    const tail = runLog?.tail ?? new LogTail();
    const state: Snapshot = { started, service: attach ? "附着监控" : "启动中", gpu: {}, host: {},
      listen: args.mock ? undefined : config.listen,
      mode: args.mock ? "本地模拟" : attach ? "附着监控" : "托管服务",
      tunnel: args.mock || attach ? "未托管" : tunnelEnabled ? "待启动" : "未启用",
      engine: { online: false, cache: [] }, processes: [], get logs() { return tail.snapshot(); } };
    const events = monitorEvents(state);
    const log = (line: string) => {
      if (/失败|异常|不可用|断开|\b(error|failed|unavailable)\b/i.test(line)) events.add(line);
      if (runLog) runLog.write(line);
      else tail.push(`${new Date().toISOString()}  ${line}`);
    };
    const series = new TimeSeries();
    if (args.mock) {
      const mock = startMock(state, (p, busy) => {
        series.add(p);
        db.history.sample(p, busy);
      }, r => db.put(r), log);
      stopMock = mock.stop;
      power = createPowerController(config.powerPresets, mock.power);
    } else {
      if (!args.plain) power = createPowerController(config.powerPresets, createHardwarePower());
      const [{ Reconciler }, { LlamaCollector }] = await Promise.all([
        import("./store/reconciler"), import("./collectors/llama"),
      ]);
      const reconciler = new Reconciler(db, {
        onCompletedMtp: row => series.addCompletedMtp(row.ended, row.mtp),
      });
      collector = new LlamaCollector(config.api, config.workers, e => { state.engine = e; },
        (rows, metrics) => reconciler.ingest(rows, metrics), log);
      stopGpu = startGpu(g => { state.gpu = g; }, rows => { state.processes = rows; }, log);
      stopHost = startHost(h => { state.host = h; }, log);
      if (attach) collector.start();
      else supervisor = new Supervisor(config, log, message => exit(new Error(message)),
        status => { state.tunnel = status; });
    }
    function record() {
      const point = pointFromSnapshot(state, Date.now());
      series.add(point);
      events.sample(power);
      try { db.history.sample(point, busyState(state.engine)); }
      catch (error) { log(`硬件历史写入失败：${error}`); }
    }
    record();
    sampler = setInterval(record, 500);
    if (!args.plain) {
      const { startUI } = await import("./ui/app");
      if (!controller.signal.aborted) stopUI = await startUI({ state, db, series, power, exportCsv(content) {
        const dir = join(config.dataDir, "exports");
        mkdirSync(dir, { recursive: true });
        const path = join(dir, `${args.mock ? "mock-" : ""}requests-${Date.now()}.csv`);
        writeFileSync(path, content, { flag: "wx" });
        return path;
      } }, exit);
    }
    if (supervisor && !controller.signal.aborted) {
      startup = supervisor.start(tunnelEnabled, controller.signal).then(() => {
        if (!controller.signal.aborted) {
          state.service = "服务就绪";
          collector!.start();
        }
      }).catch(exit);
    }
    await stopped.promise;
  } finally {
    controller.abort();
    clearInterval(sampler);
    const cleanup = async (op: () => unknown) => {
      try { await op(); } catch (error) { failure ??= error; }
    };
    await Promise.all([cleanup(() => power?.restore()), cleanup(() => stopUI?.())]);
    stopMock?.();
    await cleanup(() => startup);
    const finalPoll = async () => { await collector?.finalPoll(); };
    await cleanup(() => supervisor ? supervisor.stop(finalPoll) : finalPoll());
    await cleanup(() => collector?.stop());
    await cleanup(() => stopGpu?.());
    await cleanup(() => stopHost?.());
    await cleanup(() => runLog?.close());
    await cleanup(() => db.close());
    for (const signal of signals) process.off(signal, quit);
  }
  if (failure) throw failure;
}
main().catch(error => { console.error(`llm-deck: ${error instanceof Error ? error.message : error}`); process.exitCode = 1; });
