import { afterEach, describe, expect, it } from "bun:test";
import { LlamaCollector } from "../src/collectors/llama";
import { Reconciler } from "../src/store/reconciler";
import { RequestStore } from "../src/store/db";
import type { Engine, EngineRecord, RequestRow } from "../src/types";

type Server = ReturnType<typeof Bun.serve>;

const servers: Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function serve(handler: (request: Request) => Response | Promise<Response>): string {
  const server = Bun.serve({ port: 0, fetch: handler });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for collector output");
    await sleep(10);
  }
}

function llamaActivity(): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let i = 1; i <= 30; i += 1) {
    rows.push({
      id: `a${i}`,
      timestamp: 1_763_500_000 + i,
      src: "127.0.0.1",
      model: "qwen",
      task: "chat",
      route: "/v1/chat/completions",
      peer_id: "peer-a",
      req_path: "/v1/chat/completions",
      resp_content_type: "application/json",
      resp_status_code: 200,
      tokens: {
        cache: 100,
        draft: 7,
        input: 120,
        output: 80,
        reasoning: 0,
        prompt_per_second: 2_000,
        tokens_per_second: 42,
      },
      duration_ms: 2_100,
      metadata: { finish_reason: "stop", accepted_drafts: 5 },
    });
  }
  rows[1] = { ...rows[1], resp_status_code: 500, error_msg: "boom" };
  rows[2] = { ...rows[2], metadata: { finish_reason: "length" } };
  return rows;
}

function strataSnapshot(): Record<string, unknown> {
  return {
    engine: { model: "strata-qwen", version: "0.3.1", max_context: 32_768 },
    live: {
      state: "generating",
      phase: "decode",
      queued: 0,
      prompt_tokens: 1_024,
      reused: 900,
      generated: 128,
      elapsed_s: 0.92,
      tok_s: 145,
      prefill_tok_s_mean: 3_850,
    },
    requests: [
      {
        id: "s1",
        time: 1_763_500_010,
        duration_s: 1.2,
        finish: "stop",
        prompt_tokens: 500,
        reused: 420,
        output_tokens: 80,
        prompt_ms: 38,
        decode_ms: 510,
        decode_tok_s: 156.9,
        drafts_offered: 69,
        drafts_accepted: 56,
      },
      {
        id: "s2",
        time: 1_763_500_015,
        duration_s: 0.022,
        finish: "length",
        prompt_tokens: 10,
        reused: 0,
        output_tokens: 5,
        prompt_ms: 2,
        decode_ms: 20,
        decode_tok_s: 250,
      },
      {
        id: "s3",
        time: 1_763_500_020,
        duration_s: 0.1,
        finish: "cancel",
        prompt_tokens: 30,
        reused: 0,
        output_tokens: 0,
        prompt_ms: 4,
        decode_ms: 0,
      },
    ],
    totals: {
      requests: 3,
      prompt_tokens: 540,
      reused: 420,
      output_tokens: 85,
      drafts_offered: 69,
      drafts_accepted: 56,
    },
    time: 1_763_500_021.5,
  };
}

function flyxSnapshot(): Record<string, unknown> {
  return {
    schema_version: 1,
    sampled_at: 1_763_500_000.12,
    server: {
      name: "flyx-server",
      version: "0.3.1",
      pid: 12_345,
      started_at: 1_763_499_900,
      uptime_s: 100.12,
    },
    model: { id: "Qwen3.8-27B", loaded: true, context: 262_144, drafter: "mtp" },
    state: {
      phase: "decode",
      queued: 0,
      running: 1,
      prompt_tokens: 1_024,
      reused_tokens: 900,
      prefilled: 1_024,
      generated: 128,
      drafted: 117,
      accepted: 85,
      decode_tok_s: 145,
      prefill_tok_s: 3_850,
      elapsed_s: 0.92,
    },
    rates: { decode_tok_s: 145, tokens_per_round: 3.2, acceptance: 0.73 },
    recent: [
      {
        finished_at: 1_763_499_990.5,
        label: "messages",
        status: "stop",
        id: "f1",
        prompt_tokens: 500,
        reused_tokens: 420,
        output_tokens: 80,
        queue_ms: 0.2,
        ttft_ms: 42.1,
        prefill_ms: 38,
        decode_ms: 510,
        decode_tok_s: 156.9,
        drafted: 69,
        accepted_drafts: 56,
      },
      {
        finished_at: 1_763_499_980.5,
        label: "messages",
        status: "length",
        id: "f2",
        prompt_tokens: 20,
        reused_tokens: 0,
        output_tokens: 5,
        queue_ms: 0,
        ttft_ms: 2,
        prefill_ms: 2,
        decode_ms: 20,
        decode_tok_s: 250,
        drafted: 10,
        accepted_drafts: 4,
      },
    ],
  };
}

interface Capture {
  rows: RequestRow[];
  engines: EngineRecord[];
}

interface Collected {
  rows: RequestRow[];
  engines: Engine[];
  batches: Capture[];
  logs: string[];
}

async function collectAll(baseUrl: string, workers: string[]): Promise<Collected> {
  const rows: RequestRow[] = [];
  const engines: Engine[] = [];
  const batches: Capture[] = [];
  const logs: string[] = [];
  const collector = new LlamaCollector(
    baseUrl,
    workers,
    (engine) => engines.push(engine),
    (batchRows, batchEngines) => {
      rows.push(...batchRows);
      batches.push({ rows: batchRows, engines: batchEngines });
    },
    (message) => logs.push(message),
  );
  try {
    await collector.finalPoll();
  } finally {
    await collector.stop();
  }
  return { rows, engines, batches, logs };
}

function lastRecords(result: Collected): EngineRecord[] {
  return result.batches.at(-1)?.engines ?? [];
}

describe("LlamaCollector", () => {
  it("ingests v279 activity and Strata 0.1.75 history across proxy restarts", async () => {
    let time = 1_796_795_087;
    let state = "starting";
    let probes = 0;
    const worker = serve(() => { probes++; return json({
      engine: { model: "file", context: 786432, kv: "int8", kv_resident: 32768 },
      live: { state: "reading", phase: "reading the prompt", max_tokens: 32, prompt_read: 30 },
      requests: [{ time: time - 10, duration_s: 10, prompt_tokens: 31, output_tokens: 32, finish: "length" }],
    }); });
    const base = serve(request => {
      const url = new URL(request.url);
      if (url.pathname === "/running") return json({ running: [{ model: "alias", state, proxy: worker }] });
      if (url.pathname !== "/api/metrics/activity") return json({ data: [] });
      if (url.searchParams.get("sort") === "timestamp") return json({ error: "invalid sort column" }, 400);
      return json({ data: [{ id: 1, model: "alias", timestamp: new Date(time * 1000).toISOString(),
        tokens: { cache_tokens: 0, draft_tokens: 24, draft_acc_tokens: 18, input_tokens: 31, output_tokens: 32 },
      }], total_pages: 1 });
    });
    const store = new RequestStore(":memory:", 0);
    const reconciler = new Reconciler(store);
    const engines: Engine[] = [];
    const collector = new LlamaCollector(base, [], e => engines.push(e), (h, e) => reconciler.ingest(h, e), () => {});
    try {
      await collector.finalPoll();
      expect(probes).toBe(0);
      state = "ready";
      await collector.finalPoll();
      time += 60; // v279's default in-memory activity store starts again at ID 1.
      await collector.finalPoll();
      await collector.finalPoll();
      const rows = store.list("all");
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row).toMatchObject({ model: "alias", status: "Trunc", input: 31,
        output: 32, cached: 0, mtp: 0.75, engineId: `strata@${new URL(worker).host}` });
      expect(engines.at(-1)?.task).toMatchObject({ kvResident: 32768, prefilled: 30, outputLimit: 32 });
      expect(engines.at(-1)?.task?.kvUsed).toBeUndefined();
    } finally { await collector.stop(); store.close(); }
  });
  it("maps HTTP activity separately from Strata/Flyx engine records", async () => {
    const activity = llamaActivity();
    const llama = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/models") {
        return json({ object: "list", data: [{ id: "qwen" }, { id: "llama-alt" }] });
      }
      if (url.pathname === "/running") {
        return json({ running: [{ model: "qwen", state: "ready", proxy: "http://127.0.0.1:1" }] });
      }
      if (url.pathname === "/api/metrics/activity") {
        // Real llama-swap may clamp the requested limit (default 25); pagination
        // must still return everything that arrived between two polls.
        const requested = Number(url.searchParams.get("limit") ?? 25);
        const limit = Math.min(Number.isFinite(requested) ? requested : 25, 25);
        const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
        const totalPages = Math.ceil(activity.length / limit);
        return json({
          data: activity.slice((page - 1) * limit, page * limit),
          page,
          limit,
          total: activity.length,
          total_pages: totalPages,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const nested = strataSnapshot();
    nested.requests = [
      {
        id: "sn1",
        time: 1_763_500_030,
        duration_s: 0.25,
        finish: "stop",
        prompt_tokens: 50,
        reused: 0,
        output_tokens: 12,
        prompt_ms: 5,
        decode_ms: 30,
      },
    ];
    const strata = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/metrics") return json(strataSnapshot());
      if (url.pathname === "/nested/metrics") return json({ metrics: nested });
      return new Response("not found", { status: 404 });
    });
    const flyx = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/telemetry") return json(flyxSnapshot());
      return new Response("not found", { status: 404 });
    });

    const result = await collectAll(llama, [
      `strata@${strata}`,
      `strata@${strata}/nested`,
      `flyx@${flyx}`,
    ]);
    const byId = new Map(result.rows.map((row) => [row.id, row]));
    const id = (suffix: string) => `${llama}:${suffix}`;

    // HTTP side: 30 rows fit through two 25-row pages.
    expect(result.rows).toHaveLength(30);
    expect(result.rows.every((row) => row.model === "qwen")).toBe(true);
    expect(byId.get(id("a30"))?.model).toBe("qwen");

    const a1 = byId.get(id("a1"));
    expect(a1).toBeDefined();
    expect(a1?.status).toBe("Done");
    expect(a1?.ended).toBe(1_763_500_001_000);
    expect(a1?.durationMs).toBe(2_100);
    expect(a1?.input).toBe(120);
    expect(a1?.output).toBe(80);
    expect(a1?.cached).toBe(100);
    expect(a1?.prefill).toBe(2_000);
    expect(a1?.decode).toBe(42);
    expect(a1?.http).toBe(200);
    expect(a1?.path).toBe("/v1/chat/completions");
    expect(a1?.engineId).toBeUndefined();
    expect(a1?.mtp).toBeCloseTo(5 / 7);
    expect(byId.get(id("a2"))?.status).toBe("Error");
    expect(byId.get(id("a2"))?.decode).toBeUndefined();
    expect(byId.get(id("a2"))?.prefill).toBeUndefined();
    expect(byId.get(id("a3"))?.status).toBe("Trunc");

    // Engine side: only completed Strata/Flyx requests, namespaced by source.
    const records = lastRecords(result);
    expect(records).toHaveLength(6);
    const s1 = records.find((record) => record.ended === 1_763_500_011_200);
    expect(s1).toBeDefined();
    expect(s1?.engineId.startsWith("strata@")).toBe(true);
    expect(s1?.model).toBe("strata-qwen");
    expect(s1?.durationMs).toBe(1_200);
    expect(s1?.status).toBe("Done");
    expect(s1?.input).toBe(500);
    expect(s1?.cached).toBe(420);
    expect(s1?.output).toBe(80);
    expect(s1?.prefill).toBeCloseTo((80 * 1_000) / 38);
    expect(s1?.prefillMs).toBe(38);
    expect(s1?.decodeMs).toBe(510);
    expect(s1?.decode).toBe(156.9);
    expect(s1?.mtp).toBeCloseTo(56 / 69);
    expect(records.find((record) => record.ended === 1_763_500_015_022)?.status).toBe("Trunc");
    expect(records.find((record) => record.ended === 1_763_500_020_100)?.status).toBe("Stopped");
    expect(records.find((record) => record.ended === 1_763_500_030_250)?.status).toBe("Done");

    const f1 = records.find((record) => record.ended === 1_763_499_990_500);
    expect(f1).toBeDefined();
    expect(f1?.engineId.startsWith("flyx@")).toBe(true);
    expect(f1?.model).toBe("Qwen3.8-27B");
    expect(f1?.status).toBe("Done");
    expect(f1?.input).toBe(500);
    expect(f1?.cached).toBe(420);
    expect(f1?.output).toBe(80);
    expect(f1?.prefill).toBeCloseTo((80 * 1_000) / 38);
    expect(f1?.prefillMs).toBe(38);
    expect(f1?.decodeMs).toBe(510);
    expect(f1?.decode).toBe(156.9);
    expect(f1?.durationMs).toBeCloseTo(552.1);
    expect(f1?.mtp).toBeCloseTo(56 / 69);
    expect(records.find((record) => record.ended === 1_763_499_980_500)?.status).toBe("Trunc");

    // No worker request leaked into the HTTP stream.
    expect(result.rows.some((row) => row.model !== "qwen")).toBe(false);
    expect(records.some((record) => record.engineId === "peer-a")).toBe(false);

    const engine = result.engines.at(-1);
    expect(engine?.online).toBe(true);
    expect(engine?.model).toBe("qwen");
    expect(engine?.phase).toBe("ready");
    expect(engine?.cache).toContain("llama-swap · loaded: qwen");
    expect(engine?.cache).toContain("Strata · context 32768 tok");
    expect(engine?.cache).toContain("Flyx · context 262144 tok");
    // HTTP activity does not fabricate live engine state.
    expect(engine?.prefill).toBeUndefined();
    expect(engine?.decode).toBeUndefined();
  });

  it("keeps numeric activity ids distinct and never invents a completion time", async () => {
    const base = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/metrics/activity") {
        return json({
          data: [
            {
              id: 7,
              timestamp: 1_763_500_100,
              model: "m",
              req_path: "/v1/chat/completions",
              resp_status_code: 200,
              tokens: { input: 1, output: 1 },
            },
            {
              id: 8,
              timestamp: 1_763_500_100,
              model: "m",
              req_path: "/v1/chat/completions",
              resp_status_code: 200,
              tokens: { input: 2, output: 2 },
            },
            {
              id: 9,
              model: "m",
              req_path: "/v1/chat/completions",
              resp_status_code: 200,
              tokens: { input: 3, output: 3 },
            },
          ],
          total_pages: 1,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const result = await collectAll(base, []);
    expect(result.rows.map((row) => row.id)).toEqual([`${base}:7`, `${base}:8`]);
    expect(result.rows.every((row) => row.ended === 1_763_500_100_000)).toBe(true);
  });

  it("backfills pages skipped by an oldest-first activity endpoint", async () => {
    const row = (i: number): Record<string, unknown> => ({
      id: `p${i}`,
      timestamp: 1_763_501_000 + i,
      model: "m",
      req_path: "/v1/chat/completions",
      resp_status_code: 200,
      tokens: { input: i + 1, output: i + 1 },
    });
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 8; i += 1) rows.push(row(i));
    const base = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/metrics/activity") {
        const limit = 2;
        const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
        return json({
          data: rows.slice((page - 1) * limit, page * limit),
          page,
          limit,
          total: rows.length,
          total_pages: Math.ceil(rows.length / limit),
        });
      }
      return new Response("not found", { status: 404 });
    });

    const batches: RequestRow[][] = [];
    const collector = new LlamaCollector(
      base,
      [],
      () => undefined,
      (batch) => batches.push(batch),
      () => undefined,
    );
    try {
      await collector.finalPoll();
      expect(batches.flat()).toHaveLength(8);

      for (let i = 8; i < 11; i += 1) rows.push(row(i));
      await collector.finalPoll();
      const second = batches.at(-1) ?? [];
      expect(second.map((row) => row.id).sort()).toEqual([
        `${base}:p10`,
        `${base}:p8`,
        `${base}:p9`,
      ]);
      expect(batches.flat()).toHaveLength(11);
    } finally {
      await collector.stop();
    }
  });

  it("pauses the poll timer, runs a serial final poll, and stops cleanly", async () => {
    const activity = llamaActivity();
    let activityCalls = 0;
    const llama = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/models") return json({ data: [{ id: "qwen" }] });
      if (url.pathname === "/running") return json({ running: [{ model: "qwen", state: "ready" }] });
      if (url.pathname === "/api/metrics/activity") {
        activityCalls += 1;
        return json({ data: activity, page: 1, limit: 200, total_pages: 1 });
      }
      return new Response("not found", { status: 404 });
    });

    const rows: RequestRow[] = [];
    const collector = new LlamaCollector(
      llama,
      [],
      () => undefined,
      (batch) => rows.push(...batch),
      () => undefined,
    );
    try {
      collector.start();
      await waitFor(() => rows.length > 0);
      const beforeFinal = activityCalls;
      await collector.finalPoll();
      expect(activityCalls).toBeGreaterThan(beforeFinal);
      const afterFinal = activityCalls;
      await sleep(60);
      expect(activityCalls).toBe(afterFinal);
    } finally {
      await collector.stop();
    }
  });

  it("follows loopback redirects for worker telemetry", async () => {
    const target = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/metrics") return json(strataSnapshot());
      return new Response("not found", { status: 404 });
    });
    const redirector = serve(() => {
      return new Response(null, {
        status: 302,
        headers: { location: `${target}/metrics?requests=all` },
      });
    });

    const result = await collectAll(redirector, [`strata@${redirector}`]);
    expect(result.rows).toHaveLength(0);
    const records = lastRecords(result);
    expect(records.some((record) => record.model === "strata-qwen")).toBe(true);
    expect(result.engines.at(-1)?.online).toBe(true);
  });

  it("refuses a worker redirect that leaves loopback", async () => {
    const base = serve(() => new Response("not found", { status: 404 }));
    const redirector = serve(() => {
      return new Response(null, {
        status: 302,
        headers: { location: "http://worker.invalid/steal" },
      });
    });

    const result = await collectAll(base, [`strata@${redirector}`]);
    expect(result.rows).toHaveLength(0);
    expect(lastRecords(result)).toHaveLength(0);
    expect(result.logs.some((message) => message.includes("non-loopback"))).toBe(true);
  });

  it("follows a same-origin base redirect", async () => {
    const base = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/models") {
        return new Response(null, { status: 302, headers: { location: "/real/models" } });
      }
      if (url.pathname === "/real/models") return json({ data: [{ id: "m" }] });
      if (url.pathname === "/running") return json({ running: [] });
      return new Response("not found", { status: 404 });
    });

    const result = await collectAll(base, []);
    expect(result.engines.at(-1)?.online).toBe(true);
    // /v1/models also lists configured but unloaded models; with /running empty
    // the collector must not call the first configured model active.
    expect(result.engines.at(-1)?.model).toBeUndefined();
  });

  it("refuses a base redirect that changes origin", async () => {
    const other = serve(() => json({ data: [{ id: "m" }] }));
    const base = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/models") {
        return new Response(null, {
          status: 302,
          headers: { location: `${other}/v1/models` },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const result = await collectAll(base, []);
    expect(result.engines.at(-1)?.online).toBe(false);
    expect(result.logs.some((message) => message.includes("cross-origin"))).toBe(true);
  });

  it("merges loaded models with worker KV details, aliases, and active phase", async () => {
    const t = 1_700_100_000;
    const worker = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/metrics") {
        return json({
          engine: { model: "file-name", max_context: 32_768 },
          live: {
            state: "generating",
            phase: "decode",
            tok_s: 123,
            prefill_tok_s_mean: 456,
            drafts_accepted: 15,
            drafts_offered: 20,
          },
          totals: { drafts_accepted: 40, drafts_offered: 100 },
          worker: {
            cache: { entries: 120, capacity: 256 },
            kv_cache: { used_tokens: 4_096, total_tokens: 8_192 },
            prefix_cache: { hits: 30, lookups: 40 },
            slots: { active: 2, total: 4 },
          },
          requests: [
            {
              id: "w1",
              time: t,
              finish: "stop",
              prompt_tokens: 10,
              output_tokens: 2,
            },
          ],
          time: t + 1,
        });
      }
      return new Response("not found", { status: 404 });
    });
    const base = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/models") return json({ data: [{ id: "configured-only" }] });
      if (url.pathname === "/running") {
        return json({ running: [{ model: "alias", state: "ready", proxy: worker }] });
      }
      if (url.pathname === "/api/metrics/activity") {
        return json({
          data: [
            {
              id: "h1",
              timestamp: t,
              model: "alias",
              req_path: "/v1/chat/completions",
              resp_status_code: 200,
              tokens: { input: 10, output: 2 },
              metadata: { finish_reason: "stop" },
            },
          ],
          total_pages: 1,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const result = await collectAll(base, []);
    const records = lastRecords(result);
    expect(records).toHaveLength(1);
    expect(records[0]?.model).toBe("alias");
    expect(records[0]?.engineId.startsWith("strata@")).toBe(true);

    const engine = result.engines.at(-1);
    expect(engine?.model).toBe("alias");
    expect(engine?.model).not.toBe("configured-only");
    expect(engine?.phase).toBe("decode");
    expect(engine?.prefill).toBe(456);
    expect(engine?.decode).toBe(123);
    expect(engine?.mtp).toBe(0.75); // the current task, not the worker lifetime
    expect(engine?.cache).toContain("llama-swap · loaded: alias");
    expect(engine?.cache).toContain("Strata · context 32768 tok");
    expect(engine?.cache).toContain("Strata · KV 4096 / 8192 tok");
    expect(engine?.cache).toContain("Strata · cache 120 / 256 entries");
    expect(engine?.cache).toContain("Strata · prefix hit 75% (30/40)");
    expect(engine?.cache).toContain("Strata · slots 2 / 4");
    expect(engine?.backend).toBe("strata");
    // Live task comes from the worker payload; fields it omits stay undefined.
    expect(engine?.task?.slots).toBe(2);
    expect(engine?.task?.slotsTotal).toBe(4);
    expect(engine?.task?.context).toBe(32_768);
    expect(engine?.task?.kvUsed).toBe(4_096);
    expect(engine?.task?.kvTotal).toBe(8_192);
    expect(engine?.task?.input).toBeUndefined();
    expect(engine?.task?.output).toBeUndefined();
  });

  it("reads Strata solo and batch slots without mistaking completed draft counts for live MTP", async () => {
    let state = "idle", slotsAvailable = true, batch = false;
    const worker = serve(request => {
      switch (new URL(request.url).pathname) {
        case "/metrics": return json({
          engine: { model: "qwen", kv_resident: 32768 },
          live: { state, phase: state === "generating" ? "thinking" : null,
            ...(batch && { parallel: 3, slots: [{ state: "idle" }, { state: "reading" }, { state: "decoding" }] }) },
          totals: { drafts_accepted: 5, drafts_offered: 6 },
        });
        case "/slots": return slotsAvailable ? json([{ id: 0, n_ctx: 786432,
          n_prompt_tokens: 120, is_processing: state !== "idle" }]) : json({}, 404);
        case "/props": return json({ total_slots: 1 });
        default: return json({}, 404);
      }
    });
    const base = serve(() => json({ data: [] }));
    const latest = async () => (await collectAll(base, [`strata@${worker}`])).engines.at(-1)!;
    expect((await latest()).task).toMatchObject({ slots: 0, slotsTotal: 1 });
    state = "generating";
    const active = await latest();
    expect(active.task).toMatchObject({ slots: 1, slotsTotal: 1, kvResident: 32768 });
    expect(active.task?.kvUsed).toBeUndefined();
    expect(active.mtp).toBeUndefined();
    slotsAvailable = false;
    expect((await latest()).task).toMatchObject({ slots: 1, slotsTotal: 1 });
    batch = true;
    expect((await latest()).task).toMatchObject({ slots: 2, slotsTotal: 3 });
  });

  it("exposes the live Strata task and backend without fabricating missing fields", async () => {
    const worker = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/metrics") {
        return json({
          engine: { model: "file-name", max_context: 65_536 },
          live: {
            state: "generating",
            phase: "decode",
            prompt_tokens: 1_200,
            reused: 900,
            generated: 64,
            elapsed_s: 1.5,
            queued: 2,
            tok_s: 88,
            prefill_tok_s_mean: 2_400,
          },
          requests: [],
          time: 1_700_300_000,
        });
      }
      return new Response("not found", { status: 404 });
    });
    const base = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/models") return json({ data: [{ id: "alias" }] });
      if (url.pathname === "/running") {
        return json({ running: [{ model: "alias", state: "ready", proxy: worker }] });
      }
      if (url.pathname === "/api/metrics/activity") return json({ data: [], total_pages: 1 });
      return new Response("not found", { status: 404 });
    });

    const result = await collectAll(base, []);
    const engine = result.engines.at(-1);
    expect(engine?.backend).toBe("strata");
    expect(engine?.task?.input).toBe(1_200);
    expect(engine?.task?.cached).toBe(900);
    expect(engine?.task?.output).toBe(64);
    expect(engine?.task?.elapsedMs).toBe(1_500);
    expect(engine?.task?.queued).toBe(2);
    expect(engine?.task?.context).toBe(65_536);
    // These fields are absent from the payload, so they must stay unknown.
    expect(engine?.task?.slots).toBeUndefined();
    expect(engine?.task?.slotsTotal).toBeUndefined();
    expect(engine?.task?.kvUsed).toBeUndefined();
    expect(engine?.task?.outputLimit).toBeUndefined();
    expect(engine?.task?.accepted).toBeUndefined();
  });

  it("exposes the live Flyx task and backend", async () => {
    const flyx = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/telemetry") return json(flyxSnapshot());
      return new Response("not found", { status: 404 });
    });
    const base = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/models") return json({ data: [{ id: "flyx-alias" }] });
      if (url.pathname === "/running") {
        return json({ running: [{ model: "flyx-alias", state: "ready", proxy: flyx }] });
      }
      if (url.pathname === "/api/metrics/activity") return json({ data: [], total_pages: 1 });
      return new Response("not found", { status: 404 });
    });

    const result = await collectAll(base, []);
    const engine = result.engines.at(-1);
    expect(engine?.backend).toBe("flyx");
    expect(engine?.task?.input).toBe(1_024);
    expect(engine?.task?.cached).toBe(900);
    expect(engine?.task?.output).toBe(128);
    expect(engine?.task?.prefilled).toBe(1_024);
    expect(engine?.task?.elapsedMs).toBe(920);
    expect(engine?.task?.accepted).toBe(85);
    expect(engine?.task?.drafted).toBe(117);
    expect(engine?.task?.queued).toBe(0);
    expect(engine?.task?.context).toBe(262_144);
  });

  it("does not attach a lone worker's task to an unrelated /running model", async () => {
    const worker = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/metrics") {
        return json({
          engine: { model: "file-name", max_context: 32_768 },
          live: { state: "generating", phase: "decode", prompt_tokens: 500, generated: 20, tok_s: 90 },
          requests: [
            { id: "w1", time: 1_700_400_000, finish: "stop", prompt_tokens: 10, output_tokens: 2 },
          ],
          time: 1_700_400_001,
        });
      }
      return new Response("not found", { status: 404 });
    });
    const base = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/models") return json({ data: [{ id: "proxy-model" }] });
      if (url.pathname === "/running") {
        // A different origin than the configured worker, so no alias is made.
        return json({ running: [{ model: "proxy-model", state: "ready", proxy: "http://127.0.0.1:1" }] });
      }
      if (url.pathname === "/api/metrics/activity") return json({ data: [], total_pages: 1 });
      return new Response("not found", { status: 404 });
    });

    const result = await collectAll(base, [`strata@${worker}`]);
    const engine = result.engines.at(-1);
    expect(engine?.model).toBe("proxy-model");
    expect(engine?.backend).toBeUndefined();
    expect(engine?.task).toBeUndefined();
    const records = lastRecords(result);
    expect(records).toHaveLength(1);
    expect(records[0]?.model).toBe("file-name");
  });

  it("retries an unconfirmed batch and rejects finalPoll when persistence fails", async () => {
    const t = 1_700_200_000;
    const base = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/metrics/activity") {
        return json({
          data: [
            {
              id: "retry",
              timestamp: t,
              model: "m",
              req_path: "/v1/chat/completions",
              resp_status_code: 200,
              tokens: { input: 1, output: 1 },
            },
          ],
          total_pages: 1,
        });
      }
      return new Response("not found", { status: 404 });
    });
    const worker = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/metrics") {
        return json({
          engine: { model: "m" },
          live: { state: "idle" },
          requests: [
            {
              id: "w",
              time: t,
              finish: "stop",
              prompt_tokens: 1,
              output_tokens: 1,
            },
          ],
          time: t + 1,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const calls: Capture[] = [];
    let attempts = 0;
    const collector = new LlamaCollector(
      base,
      [`strata@${worker}`],
      () => undefined,
      (rows, engines) => {
        attempts += 1;
        if (attempts === 1) throw new Error("database is locked");
        calls.push({ rows, engines });
      },
      () => undefined,
    );

    try {
      await expect(collector.finalPoll()).rejects.toThrow("database is locked");
      expect(attempts).toBe(1);

      await collector.finalPoll();
      expect(attempts).toBe(2);
      expect(calls[0]?.rows.map((row) => row.id)).toEqual([`${base}:retry`]);
      expect(calls[0]?.engines).toHaveLength(1);
    } finally {
      await collector.stop();
    }
  });

  it("reconciles one enriched HTTP row while keeping every request", async () => {
    const t = 1_700_000_000;
    const activity = [
      {
        id: 1,
        timestamp: t,
        model: "m",
        req_path: "/v1/chat/completions",
        resp_status_code: 200,
        tokens: { input: 100, output: 50 },
        metadata: { finish_reason: "stop" },
      },
      {
        id: 2,
        timestamp: t + 10,
        model: "m",
        req_path: "/v1/chat/completions",
        resp_status_code: 500,
        error_msg: "boom",
        tokens: { input: 1, output: 1 },
      },
      {
        id: 3,
        timestamp: t + 20,
        model: "m",
        req_path: "/v1/chat/completions",
        resp_status_code: 200,
        tokens: { input: 2, output: 2 },
        metadata: { finish_reason: "length" },
      },
    ];

    const worker = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/metrics") {
        return json({
          engine: { model: "file-m" },
          live: { state: "idle" },
          requests: [
            {
              id: "w1",
              time: t,
              duration_s: 1.2,
              finish: "stop",
              prompt_tokens: 100,
              reused: 0,
              output_tokens: 50,
              prompt_ms: 10,
              decode_ms: 100,
              decode_tok_s: 500,
              drafts_offered: 10,
              drafts_accepted: 7,
            },
            {
              id: "w2",
              time: t + 10,
              duration_s: 0.5,
              finish: "stop",
              prompt_tokens: 999,
              reused: 0,
              output_tokens: 999,
            },
          ],
          time: t + 30,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const base = serve((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/models") return json({ data: [{ id: "m" }] });
      if (url.pathname === "/running") {
        return json({ running: [{ model: "m", state: "ready", proxy: worker }] });
      }
      if (url.pathname === "/api/metrics/activity") {
        return json({ data: activity, total_pages: 1 });
      }
      return new Response("not found", { status: 404 });
    });

    const store = new RequestStore(":memory:", t * 1_000);
    const reconciler = new Reconciler(store);
    let httpCount = 0;
    let engineCount = 0;
    const collector = new LlamaCollector(
      base,
      [],
      () => undefined,
      (rows, engines) => {
        httpCount += rows.length;
        engineCount += engines.length;
        reconciler.ingest(rows, engines);
      },
      () => undefined,
    );

    try {
      await collector.finalPoll();
      expect(httpCount).toBe(3);
      expect(engineCount).toBe(2);

      const stored = store
        .connection()
        .query(
          "SELECT id, model, status, matched, engineId, durationMs, decode FROM requests ORDER BY ended",
        )
        .all() as Array<{
        id: string;
        model: string;
        status: string;
        matched: number;
        engineId: string | null;
        durationMs: number | null;
        decode: number | null;
      }>;

      expect(stored).toHaveLength(3);
      const matched = stored.filter((row) => row.matched === 1);
      expect(matched).toHaveLength(1);
      expect(matched[0]?.id).toBe(`${base}:1`);
      expect(matched[0]?.engineId).toBe(`strata@127.0.0.1:${new URL(worker).port}`);
      expect(matched[0]?.durationMs).toBe(1_200);
      expect(matched[0]?.decode).toBe(500);

      expect(stored.find((row) => row.id === `${base}:2`)?.status).toBe("Error");
      expect(stored.find((row) => row.id === `${base}:3`)?.status).toBe("Trunc");
      expect(stored.find((row) => row.id === `${base}:2`)?.matched).toBe(0);
      expect(stored.find((row) => row.id === `${base}:3`)?.matched).toBe(0);

      const engineRows = store
        .connection()
        .query("SELECT engineId, model, claimed FROM engine_records ORDER BY ended")
        .all() as Array<{ engineId: string; model: string; claimed: number }>;
      expect(engineRows).toHaveLength(2);
      expect(engineRows.filter((row) => row.claimed === 1)).toHaveLength(1);
      expect(engineRows.every((row) => row.engineId.startsWith("strata@"))).toBe(true);
      expect(engineRows.every((row) => row.model === "m")).toBe(true);
    } finally {
      await collector.stop();
      store.close();
    }
  });
});
