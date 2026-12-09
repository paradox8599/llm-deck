import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Reconciler } from "../src/store/reconciler";
import { RequestStore } from "../src/store/db";
import { TimeSeries } from "../src/store/timeseries";
import type { EngineRecord, RequestRow, Status } from "../src/types";

const TMP_ROOT = join(import.meta.dir, "../.local/tmp");
mkdirSync(TMP_ROOT, { recursive: true });

const openStores: RequestStore[] = [];
const dirs: string[] = [];

afterEach(() => {
  while (openStores.length > 0) openStores.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function newStore(sessionStart = 0): { store: RequestStore; path: string } {
  const dir = mkdtempSync(join(TMP_ROOT, "rec-"));
  dirs.push(dir);
  const path = join(dir, "deck.sqlite");
  const store = new RequestStore(path, sessionStart);
  openStores.push(store);
  return { store, path };
}

function req(partial: Partial<RequestRow> & Pick<RequestRow, "id" | "model" | "ended" | "status">): RequestRow {
  return { ...partial };
}

function engine(
  partial: Partial<EngineRecord> & Pick<EngineRecord, "engineId" | "model" | "ended">,
): EngineRecord {
  return { ...partial };
}

function claimedCount(store: RequestStore): number {
  return (store.connection().query("SELECT COUNT(*) AS n FROM engine_records WHERE claimed = 1").get() as { n: number }).n;
}

function engineCount(store: RequestStore): number {
  return (store.connection().query("SELECT COUNT(*) AS n FROM engine_records").get() as { n: number }).n;
}

describe("Reconciler", () => {
  test("stores NULL for failed and empty stages, including late failure backfills", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);
    const sample = { model: "m", ended: 10, input: 20, output: 10, prefill: 110, decode: 50 };
    rec.ingest([{ ...sample, id: "failure", status: "Done" }], []);
    rec.ingest([], [{ ...sample, engineId: "engine", status: "Error" }]);
    rec.ingest([{ ...sample, ended: 10000, id: "empty", status: "Done", input: 0, decode: -1 }], []);
    rec.ingest([{ ...sample, ended: 20000, id: "http", status: "Error", http: 404 }],
      [{ ...sample, ended: 20000, engineId: "engine" }]);
    expect(store.connection().query("SELECT COUNT(*) AS n FROM requests WHERE prefill IS NULL AND decode IS NULL").get()).toEqual({ n: 3 });
  });

  test("late engine record backfills a request that arrived first", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    rec.ingest([req({ id: "r1", model: "m", ended: 10000, status: "Done", durationMs: 100 })], []);
    expect(store.stats("all")[0]!.decodeMean).toBeNull();

    rec.ingest([], [engine({
      engineId: "e1", model: "m", ended: 10000,
      input: 10, output: 20, cached: 5, prefill: 50, decode: 60, mtp: 0.5, durationMs: 100,
    })]);

    const row = store.list("all")[0]!;
    expect(row.id).toBe("r1");
    expect(row.status).toBe("Done");
    expect(row.engineId).toBe("e1");
    expect(row.input).toBe(10);
    expect(row.output).toBe(20);
    expect(row.cached).toBe(5);
    expect(row.prefill).toBe(50);
    expect(row.decode).toBe(60);
    expect(row.mtp).toBe(0.5);
    expect(row.durationMs).toBe(100);
    // The backfill must invalidate the cached aggregation.
    expect(store.stats("all")[0]!.decodeMean).toBe(60);
  });

  test("plots late MTP at the request's completion time once, even after replays and backfills", () => {
    const { store } = newStore();
    const now = 100_000;
    const series = new TimeSeries();
    const rec = new Reconciler(store, {
      onCompletedMtp: row => series.addCompletedMtp(row.ended, row.mtp, now),
    });
    const row = req({ id: "r1", model: "m", ended: now - 2000, status: "Done" });
    const sparse = engine({ engineId: "e1", model: "m", ended: now - 2500 });
    rec.ingest([row], [sparse]);
    expect(series.read("15s", now)).toEqual([]);

    const enriched = { ...sparse, status: "Stopped" as const, mtp: 0.75 };
    rec.ingest([], [enriched]);
    rec.ingest([row], [enriched]);
    rec.ingest([], [{ ...enriched, output: 20 }]);
    expect(series.read("15s", now)).toEqual([
      { at: row.ended, mtp: 75, requestCompletion: true },
    ]);
  });

  test("emits only valid MTP after considering the final status in the ingest batch", () => {
    const { store } = newStore();
    const observed: string[] = [];
    const rec = new Reconciler(store, { onCompletedMtp: row => observed.push(row.id) });
    const rows: RequestRow[] = [
      { id: "zero", model: "m", ended: 10_000, status: "Done", mtp: 0 },
      { id: "error", model: "m", ended: 20_000, status: "Done", mtp: 0.5 },
      { id: "out-of-range", model: "m", ended: 30_000, status: "Done", mtp: 1.01 },
      { id: "non-finite", model: "m", ended: 40_000, status: "Done", mtp: Infinity },
    ];
    rec.ingest(rows, [{ engineId: "e1", model: "m", ended: 20_000, status: "Error" }]);
    rec.ingest(rows, []);
    expect(observed).toEqual(["zero"]);
  });

  test("late request backfills an engine record that arrived first", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    rec.ingest([], [engine({
      engineId: "e1", model: "m", ended: 10000, input: 10, output: 20, prefill: 50, decode: 60,
    })]);
    expect(store.list("all")).toHaveLength(0);

    rec.ingest([req({ id: "r1", model: "m", ended: 10000, status: "Done" })], []);

    const row = store.list("all")[0]!;
    expect(row.engineId).toBe("e1");
    expect(row.prefill).toBe(50);
    expect(row.decode).toBe(60);
    expect(claimedCount(store)).toBe(1);
  });

  test("ignores duplicate request ids within a batch", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    rec.ingest([
      req({ id: "r1", model: "m", ended: 10000, status: "Done" }),
      req({ id: "r1", model: "m", ended: 10000, status: "Error" }),
    ], []);

    const rows = store.list("all");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("Done");
  });

  test("deduplicates identical engine records", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);
    const e = engine({ engineId: "e1", model: "m", ended: 10000, input: 10, output: 20 });

    rec.ingest([], [e, { ...e }]);
    expect(engineCount(store)).toBe(1);
  });

  test("refuses to match when token counts conflict", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    rec.ingest(
      [req({ id: "r1", model: "m", ended: 10000, status: "Done", input: 10, output: 20 })],
      [engine({ engineId: "e1", model: "m", ended: 10000, input: 11, output: 20, prefill: 50 })],
    );

    const row = store.list("all")[0]!;
    expect(row.engineId).toBeUndefined();
    expect(row.prefill).toBeUndefined();
    expect(claimedCount(store)).toBe(0);
  });

  test("uses tokens to break a same-instant tie", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    rec.ingest(
      [
        req({ id: "r1", model: "m", ended: 10000, status: "Done", input: 10, output: 20 }),
        req({ id: "r2", model: "m", ended: 10000, status: "Done", input: 30, output: 40 }),
      ],
      [engine({ engineId: "e1", model: "m", ended: 10000, input: 10, output: 20, prefill: 50 })],
    );

    const rows = store.list("all");
    expect(rows.find((r) => r.id === "r1")!.engineId).toBe("e1");
    expect(rows.find((r) => r.id === "r2")!.engineId).toBeUndefined();
  });

  test("leaves both sides unmatched when one engine fits several requests", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    rec.ingest(
      [
        req({ id: "r1", model: "m", ended: 10000, status: "Done", input: 10, output: 20 }),
        req({ id: "r2", model: "m", ended: 10001, status: "Done", input: 10, output: 20 }),
      ],
      [engine({ engineId: "e1", model: "m", ended: 10000, input: 10, output: 20 })],
    );

    expect(store.list("all").every((r) => r.engineId === undefined)).toBe(true);
    expect(claimedCount(store)).toBe(0);
  });

  test("leaves both sides unmatched when one request fits several engines", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    rec.ingest(
      [req({ id: "r1", model: "m", ended: 10000, status: "Done", input: 10, output: 20 })],
      [
        engine({ engineId: "e1", model: "m", ended: 10000, input: 10, output: 20, prefill: 1 }),
        engine({ engineId: "e2", model: "m", ended: 10001, input: 10, output: 20, prefill: 2 }),
      ],
    );

    expect(store.list("all")[0]!.engineId).toBeUndefined();
    expect(claimedCount(store)).toBe(0);
  });

  test("cannot match outside the time window", () => {
    const { store } = newStore();
    const rec = new Reconciler(store, { windowMs: 1000 });

    rec.ingest(
      [req({ id: "r1", model: "m", ended: 10000, status: "Done", input: 10 })],
      [engine({ engineId: "e1", model: "m", ended: 20000, input: 10 })],
    );

    expect(store.list("all")[0]!.engineId).toBeUndefined();
    expect(claimedCount(store)).toBe(0);
  });

  test("claims independent pairs one-to-one", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    rec.ingest(
      [
        req({ id: "r1", model: "m", ended: 10000, status: "Done", input: 10, output: 20 }),
        req({ id: "r2", model: "m", ended: 20000, status: "Done", input: 30, output: 40 }),
      ],
      [
        engine({ engineId: "e1", model: "m", ended: 10000, input: 10, output: 20, prefill: 11 }),
        engine({ engineId: "e2", model: "m", ended: 20000, input: 30, output: 40, prefill: 22 }),
      ],
    );

    const rows = store.list("all");
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get("r1")!.engineId).toBe("e1");
    expect(byId.get("r1")!.prefill).toBe(11);
    expect(byId.get("r2")!.engineId).toBe("e2");
    expect(byId.get("r2")!.prefill).toBe(22);
    expect(claimedCount(store)).toBe(2);
  });

  test("a claimed engine record is never claimed twice", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);
    const e = engine({ engineId: "e1", model: "m", ended: 10000, input: 10, output: 20, prefill: 50 });

    rec.ingest([req({ id: "r1", model: "m", ended: 10000, status: "Done", input: 10, output: 20 })], [e]);
    expect(store.list("all")[0]!.engineId).toBe("e1");

    // A second request that would fit the same engine must not steal it, and
    // re-ingesting the engine must not reset its claimed state.
    rec.ingest(
      [req({ id: "r2", model: "m", ended: 10000, status: "Done", input: 10, output: 20 })],
      [e],
    );

    const r2 = store.list("all").find((r) => r.id === "r2")!;
    expect(r2.engineId).toBeUndefined();
    expect(claimedCount(store)).toBe(1);
    expect(engineCount(store)).toBe(1);
  });

  test("a claim recorded by another connection is respected", () => {
    const { store: a, path } = newStore();
    const b = new RequestStore(path, 0);
    openStores.push(b);

    const e = engine({ engineId: "e1", model: "m", ended: 10000, input: 10, output: 20, prefill: 50 });
    new Reconciler(a).ingest(
      [req({ id: "r1", model: "m", ended: 10000, status: "Done", input: 10, output: 20 })],
      [e],
    );
    expect(a.list("all")[0]!.engineId).toBe("e1");

    new Reconciler(b).ingest(
      [req({ id: "r2", model: "m", ended: 10000, status: "Done", input: 10, output: 20 })],
      [e],
    );

    expect(b.list("all").find((r) => r.id === "r2")!.engineId).toBeUndefined();
    expect(claimedCount(b)).toBe(1);
    expect(engineCount(b)).toBe(1);
  });

  test("backfill only fills measurements the request is missing", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    rec.ingest(
      [req({ id: "r1", model: "m", ended: 10000, status: "Done", input: 10, prefill: 999 })],
      [engine({ engineId: "e1", model: "m", ended: 10000, input: 10, output: 20, prefill: 50, decode: 60 })],
    );

    const row = store.list("all")[0]!;
    expect(row.prefill).toBe(999);
    expect(row.input).toBe(10);
    expect(row.decode).toBe(60);
    expect(row.engineId).toBe("e1");
  });

  test("buffered engine records and claims survive a reopen", () => {
    const { store, path } = newStore();
    new Reconciler(store).ingest([], [engine({
      engineId: "e1", model: "m", ended: 10000, input: 10, output: 20, prefill: 50, decode: 60,
    })]);
    store.close();
    openStores.splice(openStores.indexOf(store), 1);

    const reopened = new RequestStore(path, 0);
    openStores.push(reopened);
    const rec = new Reconciler(reopened);
    rec.ingest([req({ id: "r1", model: "m", ended: 10000, status: "Done" })], []);

    const row = reopened.list("all")[0]!;
    expect(row.engineId).toBe("e1");
    expect(row.prefill).toBe(50);
    expect(row.decode).toBe(60);
    expect(claimedCount(reopened)).toBe(1);
  });

  test("keeps statuses distinct across matched requests", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);
    const statuses: Status[] = ["Done", "Error", "Stopped", "Trunc"];

    rec.ingest(
      statuses.map((status, i) =>
        req({ id: `r${i}`, model: "m", ended: 10000 + i * 10000, status, input: i + 1 })),
      statuses.map((_, i) =>
        engine({ engineId: `e${i}`, model: "m", ended: 10000 + i * 10000, input: i + 1, decode: i })),
    );

    const rows = store.list("all");
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.engineId !== undefined)).toBe(true);
    expect(new Set(rows.map((r) => r.status))).toEqual(new Set(statuses));
    expect(claimedCount(store)).toBe(4);
  });

  test("supplements a sparse engine record in place and backfills its claim", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    // First sighting: enough identity to claim, no measurements.
    rec.ingest(
      [req({ id: "r1", model: "m", ended: 10000, status: "Done" })],
      [engine({ engineId: "e1", model: "m", ended: 10000 })],
    );
    expect(store.list("all")[0]!.engineId).toBe("e1");
    expect(store.list("all")[0]!.prefill).toBeUndefined();
    expect(engineCount(store)).toBe(1);
    expect(claimedCount(store)).toBe(1);

    // Same engine finish, now with measurements and a failure status. It must
    // update the existing row (not insert a second one) and backfill r1.
    rec.ingest([], [engine({
      engineId: "e1", model: "m", ended: 10000, status: "Stopped",
      input: 10, output: 20, prefill: 50, decode: 60, mtp: 0.5,
    })]);

    const row = store.list("all")[0]!;
    expect(engineCount(store)).toBe(1);
    expect(claimedCount(store)).toBe(1);
    expect(row.engineId).toBe("e1");
    expect(row.status).toBe("Stopped");
    expect(row.prefill).toBe(50);
    expect(row.decode).toBe(60);
    expect(row.mtp).toBe(0.5);
    expect(store.stats("all")[0]!.decodeMean).toBe(60);

    // The one-and-only engine row is already claimed; a new request with the
    // same profile must not claim it a second time.
    rec.ingest(
      [req({ id: "r2", model: "m", ended: 10000, status: "Done", input: 10, output: 20 })],
      [],
    );
    expect(store.list("all").find((r) => r.id === "r2")!.engineId).toBeUndefined();
    expect(claimedCount(store)).toBe(1);
  });

  test("merges engine supplementation that arrives before any claim", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    rec.ingest([], [engine({ engineId: "e1", model: "m", ended: 10000 })]);
    rec.ingest([], [engine({
      engineId: "e1", model: "m", ended: 10000, input: 10, output: 20, prefill: 50,
    })]);
    expect(engineCount(store)).toBe(1);

    rec.ingest(
      [req({ id: "r1", model: "m", ended: 10000, status: "Done", input: 10, output: 20 })],
      [],
    );
    const row = store.list("all")[0]!;
    expect(row.engineId).toBe("e1");
    expect(row.prefill).toBe(50);
    expect(claimedCount(store)).toBe(1);
  });

  test("promotes engine failure statuses over an HTTP Done but keeps explicit HTTP failures", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    const cases: Array<{ id: string; http: Status; eng?: Status; expected: Status }> = [
      { id: "c1", http: "Done", eng: "Stopped", expected: "Stopped" },
      { id: "c2", http: "Done", eng: "Trunc", expected: "Trunc" },
      { id: "c3", http: "Done", eng: "Error", expected: "Error" },
      { id: "c4", http: "Error", eng: "Stopped", expected: "Error" },
      { id: "c5", http: "Stopped", eng: "Done", expected: "Stopped" },
      { id: "c6", http: "Trunc", eng: "Error", expected: "Trunc" },
      { id: "c7", http: "Done", expected: "Done" },
    ];

    rec.ingest(
      cases.map((c, i) =>
        req({ id: c.id, model: "m", ended: 10000 + i * 10000, status: c.http, input: i + 1 })),
      cases.map((c, i) =>
        engine({
          engineId: `e-${i}`,
          model: "m",
          ended: 10000 + i * 10000,
          input: i + 1,
          ...(c.eng ? { status: c.eng } : {}),
        })),
    );

    const byId = new Map(store.list("all").map((r) => [r.id, r]));
    for (const c of cases) {
      expect(byId.get(c.id)!.status).toBe(c.expected);
    }
  });

  test("measured stage durations backfill whether engine or request arrives late", () => {
    // Engine first, request later.
    const late = newStore();
    const lateRec = new Reconciler(late.store);
    lateRec.ingest([], [engine({
      engineId: "e1", model: "m", ended: 10000, input: 10, output: 20,
      prefillMs: 700, decodeMs: 2000,
    })]);
    lateRec.ingest([req({ id: "r1", model: "m", ended: 10000, status: "Done" })], []);

    const lateRow = late.store.list("all")[0]!;
    expect(lateRow.prefillMs).toBe(700);
    expect(lateRow.decodeMs).toBe(2000);

    // Request first, engine later.
    const early = newStore();
    const earlyRec = new Reconciler(early.store);
    earlyRec.ingest([req({ id: "r1", model: "m", ended: 10000, status: "Done" })], []);
    expect(early.store.list("all")[0]!.prefillMs).toBeUndefined();

    earlyRec.ingest([], [engine({
      engineId: "e1", model: "m", ended: 10000, input: 10, output: 20,
      prefillMs: 700, decodeMs: 2000,
    })]);
    const earlyRow = early.store.list("all")[0]!;
    expect(earlyRow.prefillMs).toBe(700);
    expect(earlyRow.decodeMs).toBe(2000);
  });

  test("supplementing a claimed engine record backfills its stage durations", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    // Sparse sighting claims the request.
    rec.ingest(
      [req({ id: "r1", model: "m", ended: 10000, status: "Done" })],
      [engine({ engineId: "e1", model: "m", ended: 10000 })],
    );
    expect(store.list("all")[0]!.prefillMs).toBeUndefined();

    // Later sighting adds measured durations; it must update the existing
    // engine row and backfill the already-claimed request.
    rec.ingest([], [engine({
      engineId: "e1", model: "m", ended: 10000,
      input: 10, output: 20, prefillMs: 700, decodeMs: 2000,
    })]);

    const row = store.list("all")[0]!;
    expect(engineCount(store)).toBe(1);
    expect(claimedCount(store)).toBe(1);
    expect(row.prefillMs).toBe(700);
    expect(row.decodeMs).toBe(2000);
  });

  test("measured stage durations on the request win over engine supplementation", () => {
    const { store } = newStore();
    const rec = new Reconciler(store);

    rec.ingest(
      [req({ id: "r1", model: "m", ended: 10000, status: "Done", prefillMs: 555 })],
      [engine({ engineId: "e1", model: "m", ended: 10000, prefillMs: 700, decodeMs: 2000 })],
    );

    const row = store.list("all")[0]!;
    expect(row.prefillMs).toBe(555);
    expect(row.decodeMs).toBe(2000);
  });

  test("rolls back every write when an ingest throws midway", () => {
    const { store } = newStore();
    const observed: string[] = [];
    const rec = new Reconciler(store, { onCompletedMtp: row => observed.push(row.id) });

    // A later request binds an unsupported value; the earlier insert must
    // roll back too.
    expect(() =>
      rec.ingest(
        [
          req({ id: "good", model: "m", ended: 10000, status: "Done", mtp: 0.5 }),
          req({ id: "bad", model: {} as unknown as string, ended: 20000, status: "Done" }),
        ],
        [],
      ),
    ).toThrow();
    expect(store.list("all")).toHaveLength(0);
    expect(store.stats("all")).toEqual([]);
    expect(observed).toEqual([]);

    // A failing engine write must also roll back an already inserted request.
    expect(() =>
      rec.ingest(
        [req({ id: "request", model: "m", ended: 10000, status: "Done" })],
        [engine({ engineId: {} as unknown as string, model: "m", ended: 10000 })],
      ),
    ).toThrow();
    expect(store.list("all")).toHaveLength(0);

    // The connection is still usable after the rollback.
    rec.ingest([req({ id: "after", model: "m", ended: 10000, status: "Done" })], []);
    expect(store.list("all")).toHaveLength(1);
  });
});
