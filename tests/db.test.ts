import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { RequestStore, stageTime } from "../src/store/db";
import { localDay } from "../src/store/history";
import type { RequestRow } from "../src/types";

const TMP_ROOT = join(import.meta.dir, "../.local/tmp");
mkdirSync(TMP_ROOT, { recursive: true });

const openStores: RequestStore[] = [];
const dirs: string[] = [];

afterEach(() => {
  while (openStores.length > 0) openStores.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function newStore(sessionStart = 0): { store: RequestStore; path: string } {
  const dir = mkdtempSync(join(TMP_ROOT, "db-"));
  dirs.push(dir);
  const path = join(dir, "deck.sqlite");
  const store = new RequestStore(path, sessionStart);
  openStores.push(store);
  return { store, path };
}

function row(partial: Partial<RequestRow> & Pick<RequestRow, "id" | "model" | "ended" | "status">): RequestRow {
  return { ...partial };
}

describe("RequestStore", () => {
  test("minute history splits at local midnight, survives restart and leaves outages blank", () => {
    const midnight = new Date(2026, 6, 3).getTime();
    const { store, path } = newStore(midnight - 10_000);
    store.history.sample({ at: midnight - 10_000, watts: 360, gpu: 80 }, true);
    store.history.sample({ at: midnight + 10_000, watts: 180, cpuWatts: 36, gpu: 20 }, false);
    store.history.sample({ at: midnight + 20_000, watts: 180, gpu: 10 });
    store.close();

    const now = midnight + 30_000;
    const next = new RequestStore(path, now);
    openStores.push(next);
    expect(next.report(now).periods[1]).toMatchObject({ monitored: 20_000, busy: 10_000, gpuWh: 1.5 });
    expect(next.history.day(localDay(midnight, -1))).toMatchObject({ gpuWh: 1, cpuWh: null, monitored: 10_000 });
    next.history.sample({ at: now, watts: 360, gpu: 50 });
    next.history.sample({ at: now + 10_000, watts: 360 });
    next.history.sample({ at: now + 180_000, watts: 180, gpu: 10 }, false);
    next.history.sample({ at: now + 190_000, watts: 180 });
    const report = next.report(now + 190_000);
    expect(report.periods[0]).toMatchObject({ monitored: 20_000, observed: 10_000, busy: 0, gpuWh: 1.5 });
    expect(report.periods[1]).toMatchObject({ monitored: 40_000, observed: 30_000, busy: 10_000, gpuWh: 3 });
    expect(report.periods[3]).toMatchObject({ monitored: 50_000, busy: 20_000, gpuWh: 4 });
    expect(next.history.points(midnight, now + 190_000)).toEqual([
      { at: midnight, gpu: 50, watts: 300, cpuWatts: 36 }, { at: midnight + 60_000 },
      { at: midnight + 180_000, gpu: 10, watts: 180 },
    ]);
  });

  test("dashboard groups recent requests hourly and includes late measurements without counting them twice", () => {
    const now = new Date(2026, 6, 3, 12, 20, 44).getTime();
    const { store } = newStore(now - 6000);
    store.put({ id: "a", model: "model", status: "Done", ended: now - 5000, input: 200, cached: 100, output: 10, decodeMs: 500 });
    store.put({ id: "b", model: "model", status: "Error", ended: now - 86_400_001, decode: 800, output: 10 });
    const before = store.report(now);
    expect(before.periods.map(v => v.count)).toEqual([1, 1, 2, 2]);
    expect(before.hours.reduce((n, h) => n + h.count, 0)).toBe(1);
    expect(before.periods[3].decode).toBe(20);
    store.put({ id: "c", model: "model", status: "Done", ended: now, input: 50, cached: 50, output: 10 });
    const after = store.report(now);
    expect(after.hours.at(-1)).toMatchObject({ count: 2, input: 250, output: 20 });
    expect(after.periods[0].cacheRate).toBeCloseTo(0.6);
    expect(after.periods[0].busy).toBe(0);
    expect(after.periods[0].gpuWh).toBeNull();
  });

  test("opens in WAL mode with synchronous NORMAL", () => {
    const { store } = newStore();
    const db = store.connection();
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
  });

  test("close releases the database file so it can be deleted immediately", () => {
    const dir = mkdtempSync(join(TMP_ROOT, "db-close-"));
    const path = join(dir, "deck.sqlite");
    const store = new RequestStore(path, 0);
    try {
      // Exercise the cached insert statement before closing.
      store.put(row({ id: "r1", model: "m", ended: 10, status: "Done" }));
      store.close();
      store.close(); // idempotent
      // No `force`: a statement still holding the file must surface as EBUSY
      // (Windows) instead of being hidden by a retry.
      rmSync(dir, { recursive: true });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("put deduplicates by request id and keeps the first row", () => {
    const { store } = newStore();
    store.put(row({ id: "r1", model: "m", ended: 10, status: "Done", input: 7 }));
    store.put(row({ id: "r1", model: "m", ended: 10, status: "Error", input: 99 }));

    const rows = store.list("all");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("Done");
    expect(rows[0]!.input).toBe(7);
  });

  test("list filters the session window using the constructor start", () => {
    const { store } = newStore(1000);
    store.put(row({ id: "before", model: "m", ended: 999, status: "Done" }));
    store.put(row({ id: "start", model: "m", ended: 1000, status: "Done" }));
    store.put(row({ id: "later", model: "m", ended: 5000, status: "Done" }));

    const ids = store.list("session").map((r) => r.id);
    expect(ids).toEqual(["later", "start"]);
  });

  test("list handles today, 7d and all", () => {
    const { store } = newStore();
    const now = Date.now();
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const todayStart = midnight.getTime();

    store.put(row({ id: "today", model: "m", ended: todayStart, status: "Done" }));
    store.put(row({ id: "yesterday", model: "m", ended: todayStart - 1, status: "Done" }));
    store.put(row({ id: "recent", model: "m", ended: now - 3 * 24 * 60 * 60 * 1000, status: "Done" }));
    store.put(row({ id: "old", model: "m", ended: now - 8 * 24 * 60 * 60 * 1000, status: "Done" }));

    expect(store.list("today").map((r) => r.id).sort()).toEqual(["today"]);
    expect(store.list("7d").map((r) => r.id).sort()).toEqual(["recent", "today", "yesterday"]);
    expect(store.list("all")).toHaveLength(4);
  });

  test("list filters by model and paginates deterministically", () => {
    const { store } = newStore();
    for (const [i, model] of ["a", "a", "b", "b", "b"].entries()) {
      store.put(row({ id: `r${i}`, model, ended: (i + 1) * 100, status: "Done" }));
    }

    expect(store.list("all", "a").map((r) => r.id)).toEqual(["r1", "r0"]);
    // Newest first overall: ends are 500,400,300,200,100.
    expect(store.list("all", undefined, 2).map((r) => r.id)).toEqual(["r4", "r3"]);
    expect(store.list("all", undefined, 2, 1).map((r) => r.id)).toEqual(["r3", "r2"]);
    expect(store.list("all", undefined, undefined, 3).map((r) => r.id)).toEqual(["r1", "r0"]);
  });

  test("omits unknown measurements instead of reporting zero", () => {
    const { store } = newStore();
    store.put(row({ id: "r1", model: "m", ended: 10, status: "Done" }));
    const only = store.list("all")[0]!;
    expect(only.input).toBeUndefined();
    expect(only.mtp).toBeUndefined();
  });

  test("stats aggregates statuses, weighted cache rate, percentiles and means", () => {
    const { store } = newStore();
    store.put(row({ id: "r1", model: "m1", ended: 10, status: "Done", input: 100, cached: 40, prefill: 10, decode: 100, mtp: 0.25 }));
    store.put(row({ id: "r2", model: "m1", ended: 20, status: "Error", input: 200, cached: 100, prefill: 20, decode: 200, mtp: 0.5 }));
    store.put(row({ id: "r3", model: "m1", ended: 30, status: "Stopped", input: 50, prefill: 30, decode: 300, mtp: 0.75 }));
    store.put(row({ id: "r4", model: "m1", ended: 40, status: "Trunc", input: 150, cached: 60, prefill: 40, decode: 400, mtp: 1 }));
    store.put(row({ id: "r5", model: "m2", ended: 50, status: "Done" }));

    const stats = store.stats("all");
    expect(stats.map((s) => s.model)).toEqual(["m1", "m2"]);

    const m1 = stats[0]!;
    expect(m1.count).toBe(4);
    expect(m1.done).toBe(1);
    expect(m1.error).toBe(1);
    expect(m1.stopped).toBe(1);
    expect(m1.trunc).toBe(1);
    // Only rows carrying both input and cached count: 100+200+150=450, 40+100+60=200.
    expect(m1.cacheRate).toBeCloseTo(200 / 450, 10);
    expect(m1.prefillP50).toBe(30);
    expect(m1.prefillP95).toBeCloseTo(39);
    expect(m1.decodeMean).toBeNull(); // no output token counts
    expect(m1.decodeP50).toBeNull();
    expect(m1.mtpMean).toBeCloseTo(0.625, 10);
    // Cumulative tokens: only rows carrying the value count; output is absent.
    expect(m1.input).toBe(500);
    expect(m1.output).toBeNull();
    // r1 and r4: 6000 and 2250 ms. Exclude the failure and the missing cache count.
    expect(m1.prefillMsP50).toBeCloseTo(4125);
    expect(m1.prefillMsP95).toBeCloseTo(5812.5);

    const m2 = stats[1]!;
    expect(m2.count).toBe(1);
    expect(m2.done).toBe(1);
    expect(m2.cacheRate).toBeNull();
    expect(m2.prefillP50).toBeNull();
    expect(m2.prefillP95).toBeNull();
    expect(m2.prefillMsP50).toBeNull();
    expect(m2.prefillMsP95).toBeNull();
    expect(m2.decodeMean).toBeNull();
    expect(m2.decodeP50).toBeNull();
    expect(m2.mtpMean).toBeNull();
    expect(m2.input).toBeNull();
    expect(m2.output).toBeNull();
  });

  test("stats reports measured prefill wall-time percentiles and token sums", () => {
    const { store } = newStore();
    store.put(row({ id: "a", model: "m", ended: 10, status: "Done", input: 100, output: 20, prefillMs: 800 }));
    store.put(row({ id: "b", model: "m", ended: 20, status: "Done", input: 300, output: 40, prefillMs: 400 }));
    store.put(row({ id: "c", model: "m", ended: 30, status: "Done", input: 50, output: 10, prefillMs: 1200 }));

    const m = store.stats("all")[0]!;
    expect(m.input).toBe(450);
    expect(m.output).toBe(70);
    // Measured wall times [400, 800, 1200]: P50 = 800, P95 = 800 + 0.9 * 400.
    expect(m.prefillMsP50).toBeCloseTo(800, 10);
    expect(m.prefillMsP95).toBeCloseTo(1160, 10);
  });

  test("stats can be scoped to one model", () => {
    const { store } = newStore();
    store.put(row({ id: "r1", model: "m1", ended: 10, status: "Done" }));
    store.put(row({ id: "r2", model: "m2", ended: 20, status: "Error" }));

    expect(store.stats("all", "m2")).toEqual([
      expect.objectContaining({ model: "m2", count: 1, error: 1 }),
    ]);
  });

  test("csv writes a header and escapes special characters", () => {
    const { store } = newStore();
    store.put(row({
      id: "r1",
      model: "m",
      ended: 10,
      status: "Done",
      durationMs: 123,
      input: 10,
      path: 'a,"b"',
      engineId: "e1",
    }));

    const lines = store.csv("all").trimEnd().split("\n");
    expect(lines[0]).toBe(
      "id,model,ended,status,durationMs,input,output,cached,prefill,decode,prefillMs,decodeMs,mtp,http,path,engineId",
    );
    expect(lines[1]).toContain('"a,""b"""');
    expect(lines[1]).toContain("r1,m,10,Done,123,10");
    expect(store.csv("all").endsWith("\n")).toBe(true);
  });

  test("stats cache is invalidated by real changes and isolates its result", () => {
    const { store } = newStore();
    store.put(row({ id: "r1", model: "m", ended: 10, status: "Done" }));
    expect(store.stats("all")[0]!.count).toBe(1);

    // A duplicate id changes nothing and must keep the cached aggregate valid.
    store.put(row({ id: "r1", model: "m", ended: 10, status: "Error" }));
    expect(store.stats("all")[0]!.count).toBe(1);
    expect(store.stats("all")[0]!.done).toBe(1);

    // Mutating a returned entry must not poison the cache.
    store.stats("all")[0]!.count = 999;
    expect(store.stats("all")[0]!.count).toBe(1);

    // A genuinely new row invalidates the cache.
    store.put(row({ id: "r2", model: "m", ended: 20, status: "Done" }));
    expect(store.stats("all")[0]!.count).toBe(2);
  });

  test("stats cache notices commits from another connection", () => {
    const { store: reader, path } = newStore();
    const writer = new RequestStore(path, 0);
    openStores.push(writer);

    expect(reader.stats("all")).toEqual([]);

    writer.put(row({ id: "r1", model: "m", ended: 10, status: "Done" }));
    expect(reader.stats("all")[0]!.count).toBe(1);

    writer.put(row({ id: "r2", model: "m", ended: 20, status: "Done" }));
    expect(reader.stats("all")[0]!.count).toBe(2);
  });

  test("rows and settings survive close and reopen", () => {    const { store, path } = newStore();
    store.put(row({ id: "r1", model: "m", ended: 10, status: "Done", input: 5 }));
    store.close();
    openStores.splice(openStores.indexOf(store), 1);

    const reopened = new RequestStore(path, 0);
    openStores.push(reopened);
    expect(reopened.list("all")).toEqual([
      expect.objectContaining({ id: "r1", model: "m", status: "Done", input: 5 }),
    ]);
    expect(reopened.connection().query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(reopened.stats("all")[0]!.count).toBe(1);
  });

  test("measured stage durations round-trip through list, csv and reopen", () => {
    const { store, path } = newStore();
    store.put(row({
      id: "r1",
      model: "m",
      ended: 10,
      status: "Done",
      input: 100,
      cached: 40,
      output: 20,
      prefill: 10,
      decode: 50,
      prefillMs: 1234.5,
      decodeMs: 400,
    }));

    const only = store.list("all")[0]!;
    expect(only.prefillMs).toBe(1234.5);
    expect(only.decodeMs).toBe(400);

    const lines = store.csv("all").trimEnd().split("\n");
    expect(lines[1]).toBe("r1,m,10,Done,,100,20,40,10,50,1234.5,400,,,,");
    expect(lines[1]!.split(",").slice(9, 12)).toEqual(["50", "1234.5", "400"]);

    store.close();
    openStores.splice(openStores.indexOf(store), 1);
    const reopened = new RequestStore(path, 0);
    openStores.push(reopened);
    const persisted = reopened.list("all")[0]!;
    expect(persisted.prefillMs).toBe(1234.5);
    expect(persisted.decodeMs).toBe(400);
  });

  test("stageTime prefers measured durations and estimates from tokens and throughput", () => {
    expect(stageTime(row({
      id: "r", model: "m", ended: 1, status: "Done",
      input: 100, cached: 40, prefill: 10, output: 50, decode: 25,
      prefillMs: 700, decodeMs: 2000,
    }), "prefill")).toBe(700);
    expect(stageTime(row({
      id: "r", model: "m", ended: 1, status: "Done",
      input: 100, cached: 40, prefill: 10, output: 50, decode: 25,
      prefillMs: 700, decodeMs: 2000,
    }), "decode")).toBe(2000);

    // (100 - 40) * 1000 / 10 = 6000 ms; 50 * 1000 / 25 = 2000 ms.
    const estimated = row({
      id: "r", model: "m", ended: 1, status: "Done",
      input: 100, cached: 40, prefill: 10, output: 50, decode: 25,
    });
    expect(stageTime(estimated, "prefill")).toBeCloseTo(6000, 10);
    expect(stageTime(estimated, "decode")).toBeCloseTo(2000, 10);

    // Prefill estimation needs `cached`; without it the estimate is unknown.
    expect(stageTime(row({
      id: "r", model: "m", ended: 1, status: "Done", input: 100, prefill: 10,
    }), "prefill")).toBeUndefined();

    // Missing or invalid throughput/tokens yield no estimate, never zero.
    expect(stageTime(row({ id: "r", model: "m", ended: 1, status: "Done", input: 100, cached: 40 }), "prefill")).toBeUndefined();
    expect(stageTime(row({ id: "r", model: "m", ended: 1, status: "Done", input: 100, cached: 40, prefill: 0 }), "prefill")).toBeUndefined();
    expect(stageTime(row({ id: "r", model: "m", ended: 1, status: "Done", output: 50 }), "decode")).toBeUndefined();
    expect(stageTime(row({ id: "r", model: "m", ended: 1, status: "Done", output: 50, decode: 0 }), "decode")).toBeUndefined();
  });

  test("sessionStats aggregates every model as one population", () => {
    const { store } = newStore();
    store.put(row({
      id: "r1", model: "m1", ended: 10, status: "Done",
      input: 100, cached: 40, output: 50, prefill: 10, decode: 100,
      prefillMs: 700, decodeMs: 2000, mtp: 0.25,
    }));
    store.put(row({
      id: "r2", model: "m1", ended: 20, status: "Done",
      input: 200, cached: 100, output: 200, prefill: 20, decode: 200, mtp: 0.5,
    }));
    store.put(row({
      id: "r3", model: "m2", ended: 30, status: "Error",
      input: 50, output: 10, prefill: 30, decode: 300,
    }));
    store.put(row({ id: "r4", model: "m2", ended: 40, status: "Stopped" }));
    // No reported tok/s: derive 400 * 1000 / 2000 = 200 tok/s from measured ms.
    store.put(row({
      id: "r5", model: "m2", ended: 50, status: "Done",
      output: 400, decodeMs: 2000,
    }));

    const stats = store.sessionStats();
    expect(stats.count).toBe(5);
    expect(stats.done).toBe(3);
    expect(stats.error).toBe(1);
    expect(stats.stopped).toBe(1);
    expect(stats.trunc).toBe(0);
    expect(stats.cacheRate).toBeCloseTo(140 / 300, 10);

    // prefills: measured 700 and estimated (200-100)*1000/20 = 5000 ms.
    expect(stats.prefillMsP50).toBeCloseTo(2850, 10);
    expect(stats.prefillMsP95).toBeCloseTo(4785, 10);

    // Decode is tokens/second, never the 2000 ms duration: r1's explicit 100
    // wins over its derived 25, and r5's 200 comes from output/decodeMs.
    expect(stats.decodeMean).toBeCloseTo((100 + 200 + 200) / 3, 10);
    expect(stats.decodeP50).toBeCloseTo(200, 10);

    expect(stats.mtpMean).toBeCloseTo(0.375, 10);
    expect(stats.input).toBe(350);
    expect(stats.output).toBe(660);
  });

  test("sessionStats reports null when no row carries a measurement", () => {
    const { store } = newStore();
    store.put(row({ id: "r1", model: "m", ended: 10, status: "Done" }));

    const stats = store.sessionStats();
    expect(stats.count).toBe(1);
    expect(stats.cacheRate).toBeNull();
    expect(stats.prefillMsP50).toBeNull();
    expect(stats.prefillMsP95).toBeNull();
    expect(stats.decodeMean).toBeNull();
    expect(stats.decodeP50).toBeNull();
    expect(stats.mtpMean).toBeNull();
    expect(stats.input).toBeNull();
    expect(stats.output).toBeNull();

    expect(store.sessionStats()).toEqual(stats);
  });

  test("legacy zero/error rates do not affect either set of statistics", () => {
    const { store } = newStore();
    store.connection().run(`INSERT INTO requests (id, model, ended, status, input, output, prefill, decode, decodeMs) VALUES
      ('done','m',1,'Done',10,10,123,42,100),
      ('failed','m',2,'Error',0,0,0,0,100),
      ('partial','m',3,'Error',10,10,123,96,100),
      ('empty','m',4,'Done',0,0,123,96,100)`);
    expect(store.sessionStats()).toMatchObject({ count: 4, error: 2, decodeMean: 42, decodeP50: 42 });
    expect(store.stats("all")[0]).toMatchObject({ prefillP50: 123, prefillP95: 123, decodeMean: 42, decodeP50: 42 });
    expect(store.list("all")[0]?.decode).toBeUndefined();
  });

  test("sessionStats cache is shared, isolated and invalidated like stats", () => {
    const { store: reader, path } = newStore();
    const writer = new RequestStore(path, 0);
    openStores.push(writer);

    expect(reader.sessionStats().count).toBe(0);

    writer.put(row({ id: "r1", model: "m", ended: 10, status: "Done" }));
    expect(reader.sessionStats().count).toBe(1);

    // Mutating a returned object must not poison the cache.
    reader.sessionStats().count = 999;
    expect(reader.sessionStats().count).toBe(1);

    // A duplicate write changes nothing.
    writer.put(row({ id: "r1", model: "m", ended: 10, status: "Error" }));
    expect(reader.sessionStats().done).toBe(1);

    // A real row from another connection invalidates the cache.
    writer.put(row({ id: "r2", model: "m", ended: 20, status: "Done" }));
    expect(reader.sessionStats().count).toBe(2);
  });

  test("opens a database created before stage-duration columns existed", () => {
    const dir = mkdtempSync(join(TMP_ROOT, "db-old-"));
    dirs.push(dir);
    const path = join(dir, "deck.sqlite");

    const legacy = new Database(path, { create: true });
    legacy.run(`CREATE TABLE requests (
      id TEXT PRIMARY KEY, model TEXT NOT NULL, ended INTEGER NOT NULL,
      status TEXT NOT NULL, durationMs REAL, input REAL, output REAL,
      cached REAL, prefill REAL, decode REAL, mtp REAL, http INTEGER,
      path TEXT, engineId TEXT, matched INTEGER NOT NULL DEFAULT 0
    )`);
    legacy.run(`CREATE TABLE engine_records (
      rid INTEGER PRIMARY KEY AUTOINCREMENT, identity TEXT NOT NULL UNIQUE,
      engineId TEXT NOT NULL, model TEXT NOT NULL, ended INTEGER NOT NULL,
      status TEXT, durationMs REAL, input REAL, output REAL, cached REAL,
      prefill REAL, decode REAL, mtp REAL, http INTEGER, path TEXT,
      claimed INTEGER NOT NULL DEFAULT 0, claimedBy TEXT
    )`);
    legacy.run(
      `INSERT INTO requests (id, model, ended, status, input, prefill, decode)
       VALUES ('legacy', 'm', 10, 'Done', 100, 10, 20)`,
    );
    legacy.close();

    const store = new RequestStore(path, 0);
    openStores.push(store);

    const columns = (table: string) =>
      (store.connection().query(`PRAGMA table_info(${table})`).all() as { name: string }[])
        .map((c) => c.name);
    for (const table of ["requests", "engine_records"]) {
      expect(columns(table)).toContain("prefillMs");
      expect(columns(table)).toContain("decodeMs");
    }

    // The pre-existing row keeps its values and gains null stage durations.
    const legacyRow = store.list("all").find((r) => r.id === "legacy")!;
    expect(legacyRow.input).toBe(100);
    expect(legacyRow.prefillMs).toBeUndefined();

    // New rows can populate the added columns.
    store.put(row({ id: "new", model: "m", ended: 20, status: "Done", prefillMs: 5, decodeMs: 6 }));
    const fresh = store.list("all").find((r) => r.id === "new")!;
    expect(fresh.prefillMs).toBe(5);
    expect(fresh.decodeMs).toBe(6);

    // Opening another connection against the already-upgraded file is safe.
    const second = new RequestStore(path, 0);
    openStores.push(second);
    expect(second.list("all")).toHaveLength(2);
  });

  test("adds only the stage columns a partially migrated database is missing", () => {
    const dir = mkdtempSync(join(TMP_ROOT, "db-partial-"));
    dirs.push(dir);
    const path = join(dir, "deck.sqlite");

    const partial = new Database(path, { create: true });
    partial.run(`CREATE TABLE requests (
      id TEXT PRIMARY KEY, model TEXT NOT NULL, ended INTEGER NOT NULL,
      status TEXT NOT NULL, durationMs REAL, input REAL, output REAL,
      cached REAL, prefill REAL, decode REAL, mtp REAL, http INTEGER,
      path TEXT, engineId TEXT, matched INTEGER NOT NULL DEFAULT 0,
      prefillMs REAL
    )`);
    partial.run(`CREATE TABLE engine_records (
      rid INTEGER PRIMARY KEY AUTOINCREMENT, identity TEXT NOT NULL UNIQUE,
      engineId TEXT NOT NULL, model TEXT NOT NULL, ended INTEGER NOT NULL,
      status TEXT, durationMs REAL, input REAL, output REAL, cached REAL,
      prefill REAL, decode REAL, mtp REAL, http INTEGER, path TEXT,
      claimed INTEGER NOT NULL DEFAULT 0, claimedBy TEXT
    )`);
    partial.close();

    const store = new RequestStore(path, 0);
    openStores.push(store);
    const requestColumns = (store.connection().query("PRAGMA table_info(requests)").all() as { name: string }[])
      .map((c) => c.name);
    const engineColumns = (store.connection().query("PRAGMA table_info(engine_records)").all() as { name: string }[])
      .map((c) => c.name);
    expect(requestColumns.filter((c) => c === "prefillMs")).toHaveLength(1);
    expect(requestColumns).toContain("decodeMs");
    expect(engineColumns).toContain("prefillMs");
    expect(engineColumns).toContain("decodeMs");
  });
});
