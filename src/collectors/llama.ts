import type { Engine, EngineRecord, RequestRow, Status } from "../types";
import { withRequestRates } from "../request-rates";

/**
 * Serial collector for a local llama-swap instance and its optional upstream engines.
 *
 * llama-swap endpoints:
 *   GET /v1/models              -> { data: [{ id }] }
 *   GET /running                -> { running: [{ model, state, proxy, ... }] }
 *   GET /api/metrics/activity   -> paginated { data: [activityRow], total_pages }
 *
 * Upstream workers may be Strata (`GET /metrics?requests=all`, JSON) or Flyx
 * (`GET /v1/telemetry`, schema version 1). Worker entries are either URLs,
 * kind-prefixed URLs (`strata@http://127.0.0.1:8080`), or a llama-swap running
 * model name whose `proxy` URL is used. With no configured workers, the
 * `proxy` URLs reported by `/running` are probed automatically. Worker URLs
 * and every worker redirect are strictly loopback.
 *
 * The collector keeps the two request streams separate: the first `onRequests`
 * argument contains only llama-swap HTTP activity rows, while the second
 * contains only completed Strata/Flyx per-request records. Worker live values
 * update `Engine` state and never become request rows. Worker request rows are
 * never inserted into the HTTP stream.
 *
 * The caller-provided base origin may be a LAN bind address; its redirects are
 * allowed only within that same origin. All HTTP work is serial inside a poll
 * cycle: a timed-out endpoint delays the next endpoint instead of racing it.
 * Failed cycles use exponential backoff.
 */

const BASE_POLL_MS = 2_000;
const MAX_POLL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 2_000;
const MAX_REDIRECTS = 5;
const ACTIVITY_PAGE_LIMIT = 200;
const ACTIVITY_MAX_PAGES = 40;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const SEEN_LIMIT = 20_000;
const WORKER_RETRY_MS = 15_000;
const LOG_THROTTLE_MS = 30_000;

type JsonObject = Record<string, unknown>;
type WorkerKind = "strata" | "flyx";

interface WorkerSpec {
  raw: string;
  kind?: WorkerKind;
  /** Set when the entry itself is a URL (possibly host:port). */
  url?: string;
  /** Set when the entry names a llama-swap running model. */
  name?: string;
}

interface RunningModel {
  model: string;
  state?: string;
  proxy?: string;
  name?: string;
  description?: string;
  prefill?: number;
  decode?: number;
  raw: JsonObject;
}

interface WorkerTarget {
  /** Stable per endpoint, used to remember the detected kind and retry time. */
  id: string;
  url: URL;
  kind?: WorkerKind;
  /** Present only when the worker was selected by a llama-swap model name. */
  label?: string;
}

interface WorkerSnapshot {
  engine: Engine;
  records: EngineRecord[];
  /** Origin of the worker endpoint, used to resolve a unique /running alias. */
  origin?: string;
}

interface FetchResult {
  ok: boolean;
  status?: number;
  value?: unknown;
  error?: string;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = asNumber(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const parsed = asString(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

/** IDs may be SQLite integers; never skip a numeric id just because it is not a string. */
function asId(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function firstArray(...values: unknown[]): unknown[] {
  for (const value of values) {
    if (Array.isArray(value) && value.length > 0) return value;
  }
  return [];
}

function fraction(numerator: number | undefined, denominator: number | undefined): number | undefined {
  if (numerator === undefined || denominator === undefined || denominator <= 0) return undefined;
  return Math.min(1, Math.max(0, numerator / denominator));
}

/** Fraction from either a 0..1 value or a percentage-like value. */
function asFraction(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return value > 1 ? Math.min(1, Math.max(0, value / 100)) : Math.min(1, Math.max(0, value));
}

/** Unix seconds, Unix milliseconds, numeric strings and ISO timestamps. */
function toEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value === 0) return 0;
    return value > 1e12 ? value : value * 1_000;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return toEpochMs(numeric);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function secondsToMs(value: unknown): number | undefined {
  const seconds = asNumber(value);
  return seconds === undefined ? undefined : seconds * 1_000;
}

function firstTime(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = toEpochMs(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isLoopbackHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1") return true;
  if (host.startsWith("::ffff:")) host = host.slice("::ffff:".length);
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  return ipv4.slice(1).every((part) => Number(part) <= 255) && ipv4[1] === "127";
}

function assertHttpUrl(value: string | URL): URL {
  const url = value instanceof URL ? new URL(value.href) : new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`refusing non-HTTP(S) URL ${url.href}`);
  }
  if (url.username || url.password) {
    throw new Error(`refusing URL credentials for ${url.host}`);
  }
  return url;
}

function assertLoopbackUrl(value: string | URL): URL {
  const url = assertHttpUrl(value);
  if (!isLoopbackHost(url.hostname)) {
    throw new Error(`refusing non-loopback host ${url.hostname}`);
  }
  return url;
}

function assertSameOrigin(url: URL, origin: string): URL {
  if (url.origin !== origin) {
    throw new Error(`refusing cross-origin redirect ${url.origin}`);
  }
  return url;
}

function joinUrl(root: URL, path: string): URL {
  const base = root.href.endsWith("/") ? root.href : `${root.href}/`;
  return new URL(path.replace(/^\/+/, ""), base);
}

function withoutV1(url: URL): URL {
  const copy = new URL(url.href);
  copy.pathname = copy.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  if (copy.pathname === "") copy.pathname = "/";
  return copy;
}

function parseWorkerSpec(raw: string): WorkerSpec {
  let body = raw.trim();
  let kind: WorkerKind | undefined;
  const prefixed = /^(strata|flyx)\s*(?:[@:=]|\s)\s*(.+)$/i.exec(body);
  if (prefixed) {
    kind = prefixed[1].toLowerCase() as WorkerKind;
    body = prefixed[2].trim();
  }
  if (/^https?:\/\//i.test(body)) {
    return { raw, kind, url: body };
  }
  // host:port[/path] shorthand for a loopback worker.
  if (/^[^/\s]+:\d+(?:\/.*)?$/.test(body)) {
    return { raw, kind, url: `http://${body}` };
  }
  return { raw, kind, name: body };
}

function workerEndpoint(base: URL, kind: WorkerKind): URL {
  const url = new URL(base.href);
  let path = url.pathname.replace(/\/+$/, "");
  if (kind === "strata") {
    if (!/\/metrics$/.test(path)) {
      if (path.endsWith("/v1")) path = path.slice(0, -3);
      path = `${path}/metrics`;
    }
    url.pathname = path || "/metrics";
    url.search = "";
    url.searchParams.set("requests", "all");
  } else {
    if (!/\/v1\/telemetry$/.test(path)) {
      path = path.endsWith("/v1") ? `${path}/telemetry` : `${path}/v1/telemetry`;
    }
    url.pathname = path || "/v1/telemetry";
    url.search = "";
    url.searchParams.set("recent", "100");
  }
  return url;
}

function deriveStatus(rawStatus: unknown, httpStatus?: number, error?: unknown): Status {
  if (httpStatus !== undefined && httpStatus >= 400) return "Error";
  const text = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
  if (text !== "") {
    if (/(trunc|length|max[_-]?tokens|context[_-]?full)/.test(text)) return "Trunc";
    if (/(cancel|abort|disconnect|client[_-]?gone|stopped|killed)/.test(text)) return "Stopped";
    if (/(error|fail|exception|timeout|rejected)/.test(text)) return "Error";
    if (/(stop|eos|complete|done|success|ok|finish)/.test(text)) return "Done";
  }
  if (error !== undefined && error !== null && String(error).trim() !== "") return "Error";
  if (httpStatus !== undefined) {
    if (httpStatus >= 400) return "Error";
    if (httpStatus >= 200 && httpStatus < 300) return "Done";
  }
  return "Done";
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(2).replace(/\.?0+$/, "");
}

interface CacheZone {
  label: string;
  value: JsonObject;
}

function collectCacheZones(root: JsonObject): CacheZone[] {
  const zones: CacheZone[] = [];
  const seen = new Set<JsonObject>();
  const add = (label: string, value: unknown, depth: number): void => {
    if (!isObject(value) || seen.has(value)) return;
    seen.add(value);
    zones.push({ label, value });
    if (depth >= 2) return;
    const children: Array<[string, unknown]> = [
      ["cache", value.cache],
      ["prefix", value.prefix_cache ?? value.prefixCache],
      ["kv", value.kv_cache ?? value.kvCache],
      ["slots", value.slots],
      ["memory", value.memory],
      ["conversation", value.conversation_cache ?? value.conversationCache],
    ];
    for (const [childLabel, child] of children) add(childLabel, child, depth + 1);
  };
  add("cache", root.cache, 0);
  add("prefix", root.prefix_cache ?? root.prefixCache, 0);
  add("kv", root.kv_cache ?? root.kvCache, 0);
  add("slots", root.slots, 0);
  add("memory", root.memory, 0);
  add("conversation", root.conversation_cache ?? root.conversationCache, 0);
  add("worker", root.worker, 0);
  add("engine", root.engine, 0);
  return zones;
}

function cacheAmount(value: JsonObject, label: string): { used?: number; total?: number; unit?: string; } {
  const usedTokens = firstNumber(
    value.used_tokens,
    value.usedTokens,
    value.tokens_used,
    value.tokensUsed,
    value.kv_used,
    value.kvUsed,
  );
  const totalTokens = firstNumber(
    value.total_tokens,
    value.totalTokens,
    value.max_tokens,
    value.maxTokens,
    value.kv_total,
    value.kvTotal,
  );
  const usedEntries = firstNumber(
    value.used_entries,
    value.usedEntries,
    value.entries,
    value.used_blocks,
    value.usedBlocks,
    value.blocks,
    value.entry_count,
    value.entryCount,
  );
  const totalEntries = firstNumber(
    value.max_entries,
    value.maxEntries,
    value.total_entries,
    value.totalEntries,
    value.max_blocks,
    value.maxBlocks,
    value.capacity_entries,
    value.capacityEntries,
  );
  const entryCapacity = usedEntries !== undefined ? firstNumber(totalEntries, value.capacity) : totalEntries;
  const usedBytes = firstNumber(
    value.used_bytes,
    value.usedBytes,
    value.bytes_used,
    value.bytesUsed,
    value.size_bytes,
    value.sizeBytes,
  );
  const totalBytes = firstNumber(
    value.total_bytes,
    value.totalBytes,
    value.capacity_bytes,
    value.capacityBytes,
    value.bytes_total,
    value.bytesTotal,
  );
  const usedMiB = firstNumber(value.used_mib, value.usedMiB);
  const totalMiB = firstNumber(value.total_mib, value.totalMiB);
  const usedGiB = firstNumber(value.used_gib, value.usedGiB);
  const totalGiB = firstNumber(value.total_gib, value.totalGiB);

  if (usedGiB !== undefined || totalGiB !== undefined) {
    return { used: usedGiB, total: totalGiB, unit: "GiB" };
  }
  if (usedMiB !== undefined || totalMiB !== undefined) {
    return { used: usedMiB, total: totalMiB, unit: "MiB" };
  }
  if (usedBytes !== undefined || totalBytes !== undefined) {
    return { used: usedBytes, total: totalBytes, unit: "B" };
  }
  if (label === "kv" && (usedTokens !== undefined || totalTokens !== undefined)) {
    return { used: usedTokens, total: totalTokens, unit: "tok" };
  }
  if (label === "kv" && (usedEntries !== undefined || entryCapacity !== undefined)) {
    return { used: usedEntries, total: entryCapacity, unit: "entries" };
  }
  if (
    (label === "cache" || label === "prefix" || label === "conversation") &&
    (usedEntries !== undefined || entryCapacity !== undefined)
  ) {
    return { used: usedEntries, total: entryCapacity, unit: "entries" };
  }
  return {
    used: firstNumber(value.used, value.size, value.length),
    total: firstNumber(value.total, value.capacity, value.max),
  };
}

function cacheUsagePart(amount: { used?: number; total?: number; unit?: string; }, label: string): string | undefined {
  const display = label === "kv" ? "KV" : label === "conversation" ? "conversation cache" : label;
  if (amount.used !== undefined && amount.total !== undefined) {
    return `${display} ${formatNumber(amount.used)} / ${formatNumber(amount.total)}${amount.unit ? ` ${amount.unit}` : ""}`;
  }
  if (amount.used !== undefined) {
    return `${display} ${formatNumber(amount.used)}${amount.unit ? ` ${amount.unit}` : ""}`;
  }
  if (amount.total !== undefined) {
    return `${display} total ${formatNumber(amount.total)}${amount.unit ? ` ${amount.unit}` : ""}`;
  }
  return undefined;
}

function cacheSlotsPart(value: JsonObject): string | undefined {
  const active = firstNumber(
    value.active,
    value.used,
    value.active_slots,
    value.activeSlots,
    value.used_slots,
    value.usedSlots,
    value.slots_used,
    value.slotsUsed,
    value.running,
  );
  const total = firstNumber(
    value.total,
    value.capacity,
    value.max,
    value.total_slots,
    value.totalSlots,
    value.max_slots,
    value.maxSlots,
    value.slots_total,
    value.slotsTotal,
    value.slots,
  );
  const free = firstNumber(
    value.free,
    value.free_slots,
    value.freeSlots,
    value.slots_free,
    value.slotsFree,
    value.available,
  );
  const parts: string[] = [];
  if (active !== undefined && total !== undefined) {
    parts.push(`slots ${formatNumber(active)} / ${formatNumber(total)}`);
  } else if (active !== undefined) {
    parts.push(`slots active ${formatNumber(active)}`);
  } else if (total !== undefined) {
    parts.push(`slots total ${formatNumber(total)}`);
  }
  if (free !== undefined) parts.push(`free ${formatNumber(free)}`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function cacheHitPart(value: JsonObject): string | undefined {
  const hits = firstNumber(
    value.hits,
    value.hit_count,
    value.hitCount,
    value.cache_hits,
    value.cacheHits,
    value.matched,
  );
  const misses = firstNumber(value.misses, value.miss_count, value.missCount, value.cache_misses);
  const lookups = firstNumber(
    value.lookups,
    value.lookup_count,
    value.lookupCount,
    value.requests,
    value.queries,
    value.prompts,
    hits !== undefined && misses !== undefined ? hits + misses : undefined,
  );
  const rawRate = firstNumber(
    value.hit_rate,
    value.hitRate,
    value.hit_ratio,
    value.hitRatio,
    value.cache_hit_rate,
    value.cacheHitRate,
    value.hit_pct,
    value.hitPct,
  );
  let rate = rawRate;
  if (rate !== undefined && rate > 1) rate /= 100;
  if (rate === undefined) rate = fraction(hits, lookups);
  if (rate !== undefined) {
    const detail = hits !== undefined && lookups !== undefined
      ? ` (${formatNumber(hits)}/${formatNumber(lookups)})`
      : "";
    return `hit ${formatNumber(rate * 100)}%${detail}`;
  }
  return hits !== undefined ? `hits ${formatNumber(hits)}` : undefined;
}

function cacheZoneLine(zone: CacheZone): string | undefined {
  if (zone.label === "slots") return cacheSlotsPart(zone.value);
  const parts: string[] = [];
  const usage = cacheUsagePart(cacheAmount(zone.value, zone.label), zone.label);
  if (usage !== undefined) parts.push(usage);
  if (zone.label !== "memory" && zone.label !== "engine") {
    const hit = cacheHitPart(zone.value);
    if (hit !== undefined) {
      const display = zone.label === "kv" ? "KV" : zone.label;
      parts.push(parts.length > 0 ? hit : `${display} ${hit}`);
    }
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function contextTokens(root: JsonObject): number | undefined {
  for (const source of [
    root,
    asObject(root.engine),
    asObject(root.worker),
    asObject(root.model),
    asObject(root.server),
  ]) {
    const context = firstNumber(
      source.context,
      source.max_context,
      source.maxContext,
      source.max_context_length,
      source.maxContextLength,
      source.context_length,
      source.contextLength,
      source.context_size,
      source.contextSize,
      source.n_ctx,
      source.nCtx,
      source.n_ctx_train,
      source.nCtxTrain,
      source.ctx,
      source.ctx_size,
      source.ctxSize,
    );
    if (context !== undefined) return context;
  }
  return undefined;
}

function cacheLines(root: JsonObject, source: string): string[] {
  const lines: string[] = [];
  const context = contextTokens(root);
  if (context !== undefined) lines.push(`${source} · context ${formatNumber(context)} tok`);
  const seen = new Set(lines);
  for (const zone of collectCacheZones(root)) {
    const line = cacheZoneLine(zone);
    if (line === undefined) continue;
    const full = `${source} · ${line}`;
    if (seen.has(full)) continue;
    seen.add(full);
    lines.push(full);
  }
  return lines;
}

function unwrapSnapshot(value: unknown): JsonObject {
  let root = asObject(value);
  for (let depth = 0; depth < 3; depth += 1) {
    let unwrapped = false;
    for (const key of ["metrics", "data", "result", "snapshot", "telemetry"]) {
      const inner = asObject(root[key]);
      if (Object.keys(inner).length === 0) continue;
      if (
        inner.engine !== undefined ||
        inner.live !== undefined ||
        inner.requests !== undefined ||
        inner.totals !== undefined ||
        inner.work !== undefined ||
        inner.recent !== undefined ||
        inner.model !== undefined ||
        inner.worker !== undefined ||
        inner.cache !== undefined ||
        inner.kv_cache !== undefined ||
        inner.prefix_cache !== undefined ||
        inner.slots !== undefined ||
        inner.metrics !== undefined ||
        inner.telemetry !== undefined
      ) {
        root = { ...root, ...inner };
        unwrapped = true;
        break;
      }
    }
    if (!unwrapped) break;
  }
  return root;
}

function isModelsPayload(value: unknown): boolean {
  const body = asObject(value);
  return Array.isArray(value) || Array.isArray(body.data) || Array.isArray(body.models);
}

function isRunningPayload(value: unknown): boolean {
  const body = asObject(value);
  return (
    Array.isArray(value) ||
    Array.isArray(body.running) ||
    Array.isArray(body.data) ||
    Array.isArray(asObject(body.data).running)
  );
}

function parseRunning(value: unknown): RunningModel[] {
  const body = asObject(value);
  const list = Array.isArray(value)
    ? value
    : firstArray(body.running, asObject(body.data).running, body.data);
  const running: RunningModel[] = [];
  for (const item of list) {
    const raw = asObject(item);
    const model = firstString(raw.model, raw.id, raw.name);
    if (model === undefined) continue;
    running.push({
      model,
      state: firstString(raw.state, raw.status, raw.phase),
      proxy: firstString(raw.proxy, raw.url, raw.base_url, raw.address),
      name: firstString(raw.name),
      description: firstString(raw.description),
      prefill: firstNumber(raw.prefill_tok_s, raw.prefill, raw.prompt_per_second),
      decode: firstNumber(raw.decode_tok_s, raw.decode, raw.tokens_per_second),
      raw,
    });
  }
  return running;
}

function mapLlamaActivity(value: unknown, namespace: string, index: number): RequestRow | undefined {
  if (!isObject(value)) return undefined;
  const raw = value;
  const tokens = asObject(raw.tokens);
  const metadata = asObject(raw.metadata);
  const model = firstString(raw.model, metadata.model) ?? "unknown";
  const path = firstString(raw.req_path, raw.route, metadata.path);
  const ended = firstTime(raw.timestamp, raw.time, raw.ended_at, raw.finished_at);
  if (ended === undefined) return undefined;
  const rawId = asId(raw.id) ?? asId(raw.request_id);
  const id = `${namespace}:${rawId ?? `synthetic:${ended}:${path ?? ""}:${index}`}`;
  const httpStatus = firstNumber(raw.resp_status_code, raw.status_code);
  const draft = firstNumber(tokens.draft, tokens.draft_tokens, metadata.drafts_offered);
  const accepted = firstNumber(
    tokens.accepted,
    tokens.draft_acc_tokens,
    tokens.accepted_drafts,
    metadata.accepted,
    metadata.accepted_drafts,
  );
  const mtp = fraction(accepted, draft) ?? asFraction(firstNumber(raw.mtp, tokens.mtp, metadata.mtp));
  return withRequestRates({
    id,
    model,
    ended,
    status: deriveStatus(
      firstString(metadata.finish_reason, raw.finish_reason, raw.status, raw.outcome),
      httpStatus,
      firstString(raw.error_msg, raw.error, metadata.error),
    ),
    durationMs: firstNumber(raw.duration_ms, raw.durationMs, secondsToMs(raw.duration_s)),
    input: firstNumber(tokens.input, tokens.input_tokens, tokens.prompt_tokens, raw.input_tokens),
    output: firstNumber(tokens.output, tokens.output_tokens, tokens.completion_tokens, raw.output_tokens),
    cached: firstNumber(tokens.cache, tokens.cache_tokens, tokens.cached, tokens.cached_tokens),
    prefill: firstNumber(tokens.prompt_per_second, tokens.prefill_tok_s, raw.prefill_tok_s),
    decode: firstNumber(tokens.tokens_per_second, tokens.decode_tok_s, raw.decode_tok_s),
    prefillMs: firstNumber(
      raw.prompt_ms,
      raw.prefill_ms,
      tokens.prompt_ms,
      tokens.prefill_ms,
      metadata.prompt_ms,
      metadata.prefill_ms,
    ),
    decodeMs: firstNumber(raw.decode_ms, tokens.decode_ms, metadata.decode_ms),
    mtp,
    http: httpStatus,
    path,
  });
}

function mapStrataRow(value: unknown, model: string, engineId: string): RequestRow | undefined {
  if (!isObject(value)) return undefined;
  const raw = value;
  // Strata records `time` when inference starts, not when it completes.
  const started = toEpochMs(raw.time);
  const ended = firstTime(raw.finished_at, raw.ended) ??
    (started === undefined ? toEpochMs(raw.timestamp) : started + (secondsToMs(raw.duration_s) ?? 0));
  if (ended === undefined) return undefined;
  const id = asId(raw.id) ?? asId(raw.request_id);
  const prompt = firstNumber(raw.prompt_tokens, raw.input_tokens);
  const output = firstNumber(raw.output_tokens, raw.completion_tokens, raw.generated);
  const reused = firstNumber(raw.reused, raw.cached_tokens, raw.cache);
  const promptMs = firstNumber(raw.prompt_ms, raw.prefill_ms);
  const decodeMs = firstNumber(raw.decode_ms);
  const fresh = prompt !== undefined ? Math.max(0, prompt - (reused ?? 0)) : undefined;
  const prefill =
    firstNumber(raw.prefill_tok_s, raw.prompt_tok_s, raw.prompt_per_second) ??
    (fresh !== undefined && promptMs !== undefined && promptMs > 0 ? (fresh * 1_000) / promptMs : undefined);
  const decode =
    firstNumber(raw.decode_tok_s, raw.tokens_per_second) ??
    (output !== undefined && decodeMs !== undefined && decodeMs > 0 ? (output * 1_000) / decodeMs : undefined);
  const httpStatus = firstNumber(raw.http_status, raw.status_code);
  const mtp =
    fraction(firstNumber(raw.drafts_accepted, raw.accepted_drafts), firstNumber(raw.drafts_offered, raw.drafted)) ??
    asFraction(firstNumber(raw.mtp, raw.acceptance));
  return {
    id: id ?? `${engineId}:${ended}:${String(prompt ?? "")}`,
    model,
    ended,
    status: deriveStatus(
      firstString(raw.finish, raw.status, raw.outcome, raw.finish_reason),
      httpStatus,
      firstString(raw.error_msg, raw.error),
    ),
    durationMs:
      firstNumber(raw.duration_ms, raw.durationMs) ??
      secondsToMs(raw.duration_s) ??
      (promptMs !== undefined || decodeMs !== undefined
        ? (promptMs ?? 0) + (decodeMs ?? 0)
        : undefined),
    input: prompt,
    output,
    cached: reused,
    prefill,
    decode,
    prefillMs: promptMs,
    decodeMs,
    mtp,
    http: httpStatus,
    path: firstString(raw.path, raw.req_path, raw.route),
    engineId,
  };
}

function mapFlyxRow(value: unknown, model: string, engineId: string): RequestRow | undefined {
  if (!isObject(value)) return undefined;
  const raw = value;
  const ended = firstTime(raw.finished_at, raw.ended, raw.time, raw.timestamp);
  if (ended === undefined) return undefined;
  const id = asId(raw.id) ?? asId(raw.request_id);
  const prompt = firstNumber(raw.prompt_tokens, raw.input_tokens);
  const output = firstNumber(raw.output_tokens, raw.completion_tokens);
  const reused = firstNumber(raw.reused_tokens, raw.cached_tokens, raw.reused);
  const queueMs = firstNumber(raw.queue_ms);
  const ttftMs = firstNumber(raw.ttft_ms);
  const prefillMs = firstNumber(raw.prefill_ms);
  const decodeMs = firstNumber(raw.decode_ms);
  const fresh = prompt !== undefined ? Math.max(0, prompt - (reused ?? 0)) : undefined;
  const prefill =
    firstNumber(raw.prefill_tok_s, raw.prefill_per_second) ??
    (fresh !== undefined && prefillMs !== undefined && prefillMs > 0 ? (fresh * 1_000) / prefillMs : undefined);
  const decode =
    firstNumber(raw.decode_tok_s) ??
    (output !== undefined && decodeMs !== undefined && decodeMs > 0 ? (output * 1_000) / decodeMs : undefined);
  const firstTokenMs = ttftMs ?? ((queueMs ?? 0) + (prefillMs ?? 0));
  const durationMs =
    firstNumber(raw.duration_ms, raw.total_ms) ??
    (firstTokenMs > 0 || decodeMs !== undefined ? firstTokenMs + (decodeMs ?? 0) : undefined);
  const mtp = fraction(firstNumber(raw.accepted_drafts, raw.accepted), firstNumber(raw.drafted, raw.drafts));
  const httpStatus = firstNumber(raw.status_code, raw.http_status);
  return {
    id: id ?? `${engineId}:${ended}:${String(prompt ?? "")}`,
    model,
    ended,
    status: deriveStatus(
      firstString(raw.status, raw.finish_reason, raw.outcome),
      httpStatus,
      firstString(raw.error, raw.error_msg),
    ),
    durationMs,
    input: prompt,
    output,
    cached: reused,
    prefill,
    decode,
    prefillMs,
    decodeMs,
    mtp,
    http: httpStatus,
    path: firstString(raw.label, raw.path, raw.api, raw.route),
    engineId,
  };
}

/**
 * Best-effort live task view for a Strata/Flyx worker. Every field is optional:
 * a missing measurement stays undefined rather than being guessed.
 *
 * `prefilled` is the total number of prompt tokens processed so far, in the
 * same unit as `input`, i.e. it includes cached tokens. The live progress
 * fraction is therefore `prefilled / input` (not only freshly computed tokens).
 */
function buildTask(root: JsonObject, live: JsonObject): Engine["task"] | undefined {
  const worker = asObject(root.worker);
  const engine = asObject(root.engine);
  const slots = asObject(worker.slots ?? root.slots);
  const kv = asObject(worker.kv_cache ?? worker.kvCache ?? root.kv_cache ?? root.kvCache);
  const elapsedMs =
    secondsToMs(firstNumber(live.elapsed_s, live.elapsed_seconds)) ??
    firstNumber(live.elapsed_ms, live.elapsedMs);
  const task: NonNullable<Engine["task"]> = {
    input: firstNumber(live.input_tokens, live.prompt_tokens),
    cached: firstNumber(live.cached_tokens, live.reused_tokens, live.reused),
    output: firstNumber(live.output_tokens, live.generated),
    outputLimit: firstNumber(
      live.output_limit,
      live.max_output_tokens,
      live.max_new_tokens,
      live.max_tokens,
      engine.max_output_tokens,
    ),
    prefilled: firstNumber(live.prefilled, live.prefilled_tokens, live.prefill_tokens, live.prompt_read),
    elapsedMs,
    accepted: firstNumber(live.accepted, live.accepted_drafts, live.drafts_accepted),
    drafted: firstNumber(live.drafted, live.drafts_offered, live.draft_tokens),
    slots: firstNumber(
      slots.active,
      slots.used,
      slots.active_slots,
      slots.used_slots,
      live.active_slots,
      live.slots_used,
    ),
    slotsTotal: firstNumber(slots.total, slots.capacity, slots.max_slots, live.slots_total),
    queued: firstNumber(live.queued, live.queue, root.queued),
    context: contextTokens(root),
    kvUsed: firstNumber(kv.used_tokens, kv.usedTokens),
    kvTotal: firstNumber(kv.total_tokens, kv.totalTokens),
    kvResident: asNumber(engine.kv_resident),
  };
  return Object.values(task).some((value) => value !== undefined) ? task : undefined;
}

function normalizeStrata(value: unknown, engineId: string): WorkerSnapshot | undefined {
  const root = unwrapSnapshot(value);
  const engineObject = asObject(root.engine);
  const modelObject = asObject(root.model);
  const live = asObject(root.live ?? root.state ?? asObject(root.work).live);
  const totals = asObject(root.totals);
  const rates = asObject(root.rates);
  const model =
    firstString(engineObject.model, modelObject.id, typeof root.model === "string" ? root.model : undefined) ??
    "strata";

  const recognised =
    Object.keys(engineObject).length > 0 ||
    Object.keys(live).length > 0 ||
    Object.keys(totals).length > 0 ||
    Object.keys(asObject(root.work)).length > 0 ||
    Object.keys(asObject(root.worker)).length > 0 ||
    root.requests !== undefined ||
    root.recent !== undefined ||
    root.cache !== undefined ||
    root.kv_cache !== undefined ||
    root.prefix_cache !== undefined ||
    root.slots !== undefined;
  if (!recognised) return undefined;

  const finished = firstArray(root.requests, root.recent, root.history);
  const active = firstArray(asObject(root.work).requests).filter((row) => {
    const raw = asObject(row);
    // Only an explicit completion time qualifies; an in-flight duration is not
    // a finished request.
    return raw.finished_at !== undefined || raw.ended !== undefined;
  });
  const rows = [...finished, ...active]
    .map((row) => mapStrataRow(row, model, engineId))
    .filter((row): row is RequestRow => row !== undefined);
  const task = buildTask(root, live);
  // Batch mode publishes per-slot state in this same metrics snapshot.
  if (task && Array.isArray(live.slots) && live.slots.length && live.slots.every(s => typeof asObject(s).state === "string")) {
    task.slots = live.slots.filter(s => asObject(s).state !== "idle").length;
    task.slotsTotal = firstNumber(live.parallel) ?? live.slots.length;
  }
  const mtp = fraction(task?.accepted, task?.drafted) ?? asFraction(firstNumber(live.acceptance, live.mtp));
  const prefill =
    firstNumber(live.prefill_tok_s_mean, live.prefill_tok_s, rates.prefill_tok_s);
  const decode = firstNumber(live.tok_s, live.decode_tok_s, rates.answer_tok_s, rates.decode_tok_s);
  const state = firstString(live.state);
  const cache = cacheLines(root, "Strata");
  if (task?.kvResident !== undefined && task.kvResident > 0)
    cache.push(`Strata · KV resident ${formatNumber(task.kvResident)} positions/layer in VRAM`);
  const reused = firstNumber(totals.reused, live.reused);
  const prompt = firstNumber(totals.prompt_tokens, live.prompt_tokens);
  const reuse = fraction(reused, prompt);
  if (reuse !== undefined && !cache.some((line) => line.includes("hit ") || line.includes("hits "))) {
    cache.push(`Strata · cache reuse ${formatNumber(reuse * 100)}%`);
  }
  const engine: Engine = {
    online: asBoolean(modelObject.loaded) === false ? false : true,
    model,
    phase: firstString(live.phase) ?? state,
    backend: "strata",
    task,
    prefill,
    decode,
    mtp,
    cache,
  };
  return { engine, records: rows.map(toEngineRecord) };
}

function normalizeFlyx(value: unknown, engineId: string): WorkerSnapshot | undefined {
  const root = unwrapSnapshot(value);
  const server = asObject(root.server);
  const modelObject = asObject(root.model);
  const state = asObject(root.state);
  const rates = asObject(root.rates);
  const model =
    firstString(modelObject.id, typeof root.model === "string" ? root.model : undefined, server.name) ?? "flyx";

  const recognised =
    Object.keys(modelObject).length > 0 ||
    Object.keys(state).length > 0 ||
    Object.keys(server).length > 0 ||
    Object.keys(asObject(root.worker)).length > 0 ||
    root.recent !== undefined ||
    root.requests !== undefined ||
    root.cache !== undefined ||
    root.kv_cache !== undefined ||
    root.prefix_cache !== undefined ||
    root.slots !== undefined;
  if (!recognised) return undefined;

  const rows = firstArray(root.recent, root.requests, asObject(root.data).recent)
    .map((row) => mapFlyxRow(row, model, engineId))
    .filter((row): row is RequestRow => row !== undefined);
  const task = buildTask(root, state);
  const mtp = fraction(task?.accepted, task?.drafted) ?? asFraction(firstNumber(state.acceptance, state.mtp));
  const prefill = firstNumber(state.prefill_tok_s, rates.prefill_tok_s);
  const decode = firstNumber(state.decode_tok_s, rates.decode_tok_s);
  const cache = cacheLines(root, "Flyx");
  const reuse = fraction(firstNumber(state.reused_tokens, state.reused), firstNumber(state.prompt_tokens, state.prefilled));
  if (reuse !== undefined && !cache.some((line) => line.includes("hit ") || line.includes("hits "))) {
    cache.push(`Flyx · cache reuse ${formatNumber(reuse * 100)}%`);
  }
  const engine: Engine = {
    online: asBoolean(modelObject.loaded) === false ? false : true,
    model,
    phase: firstString(state.phase),
    backend: "flyx",
    task,
    prefill,
    decode,
    mtp,
    cache,
  };
  return { engine, records: rows.map(toEngineRecord) };
}

function toEngineRecord(row: RequestRow): EngineRecord {
  return withRequestRates({
    engineId: row.engineId ?? row.model,
    model: row.model,
    ended: row.ended,
    status: row.status,
    durationMs: row.durationMs,
    input: row.input,
    output: row.output,
    cached: row.cached,
    prefill: row.prefill,
    decode: row.decode,
    prefillMs: row.prefillMs,
    decodeMs: row.decodeMs,
    mtp: row.mtp,
    http: row.http,
    path: row.path,
  });
}

export class LlamaCollector {
  private readonly baseUrl: string;
  private readonly workerSpecs: WorkerSpec[];
  private readonly onEngine: (engine: Engine) => void;
  private readonly onRequests: (rows: RequestRow[], engines: EngineRecord[]) => void;
  private readonly log: (message: string) => void;

  private baseRoot: URL | undefined;
  private baseError: string | undefined;

  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private abort: AbortController | undefined;
  private started = false;
  private stopped = false;
  private paused = true;
  private failures = 0;

  private running: RunningModel[] = [];
  private workerKinds = new Map<string, WorkerKind>();
  private workerRetryAt = new Map<string, number>();
  private seen = new Set<string>();
  private seenOrder: string[] = [];
  private logTimes = new Map<string, number>();

  private lastEngineSignature = "";
  private lastRecordsSignature = "";
  private emittedOnce = false;

  constructor(
    baseUrl: string,
    workers: string[],
    onEngine: (engine: Engine) => void,
    onRequests: (http: RequestRow[], engines: EngineRecord[]) => void,
    log: (message: string) => void,
  ) {
    this.baseUrl = baseUrl;
    this.workerSpecs = workers.map(parseWorkerSpec);
    this.onEngine = onEngine;
    this.onRequests = onRequests;
    this.log = log;
  }

  start(): void {
    if (this.started && !this.stopped) return;
    this.started = true;
    this.stopped = false;
    this.paused = false;
    this.failures = 0;
    this.ensureBase();
    this.schedule(0);
  }

  /**
   * Pause periodic polling, wait for a cycle already in flight, then perform one
   * final serial collection. Resolves even when the endpoints are unreachable.
   */
  async finalPoll(): Promise<void> {
    if (this.stopped) return;
    this.paused = true;
    this.clearTimer();
    this.ensureBase();
    const running = this.inFlight;
    if (running !== undefined) await running.catch(() => undefined);
    if (this.stopped) return;
    // A final poll is the caller's last chance to observe a worker, so do not
    // let a retry delay set by the previous cycle suppress it.
    this.workerRetryAt.clear();
    await this.runCycle(true);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.paused = true;
    this.clearTimer();
    this.abort?.abort();
    const running = this.inFlight;
    if (running !== undefined) await running.catch(() => undefined);
  }

  private ensureBase(): boolean {
    if (this.baseRoot !== undefined) return true;
    if (this.baseError !== undefined) return false;
    try {
      this.baseRoot = withoutV1(assertHttpUrl(this.baseUrl));
      return true;
    } catch (error) {
      this.baseError = errorMessage(error);
      this.log(`llama-swap ${this.baseUrl}: ${this.baseError}`);
      return false;
    }
  }

  private schedule(delayMs: number): void {
    this.clearTimer();
    if (this.paused || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runCycle(false);
    }, delayMs);
    const timer = this.timer as unknown as { unref?: () => void };
    timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private nextDelay(): number {
    if (this.failures === 0) return BASE_POLL_MS;
    return Math.min(MAX_POLL_MS, BASE_POLL_MS * 2 ** Math.min(this.failures, 4));
  }

  private async runCycle(final: boolean): Promise<void> {
    if (this.stopped && !final) return;
    if (this.inFlight !== undefined) return this.inFlight;

    const controller = new AbortController();
    this.abort = controller;
    let failure: unknown;
    let cycle: Promise<void> | undefined;
    cycle = (async () => {
      try {
        const ok = await this.collectOnce(controller.signal);
        this.failures = ok ? 0 : this.failures + 1;
      } catch (error) {
        this.failures += 1;
        this.logThrottled("cycle", `collection failed: ${errorMessage(error)}`);
        if (final) failure = error;
      } finally {
        if (this.abort === controller) this.abort = undefined;
        if (this.inFlight === cycle) this.inFlight = undefined;
        if (!this.paused && !this.stopped) this.schedule(this.nextDelay());
      }
    })();
    this.inFlight = cycle;
    await cycle;
    if (failure !== undefined) throw failure;
  }

  private async collectOnce(signal: AbortSignal): Promise<boolean> {
    const root = this.baseRoot;
    let coreOk = false;
    let running: RunningModel[] = [];
    let llamaRows: RequestRow[] = [];

    if (root !== undefined) {
      const modelsResult = await this.requestJson(joinUrl(root, "v1/models"), signal, "base");
      if (modelsResult.ok && isModelsPayload(modelsResult.value)) {
        coreOk = true;
      } else {
        this.logThrottled(
          "models",
          `llama-swap /v1/models: ${modelsResult.ok ? "unexpected response" : modelsResult.error ?? `HTTP ${modelsResult.status}`}`,
        );
      }

      const runningResult = await this.requestJson(joinUrl(root, "running"), signal, "base");
      if (runningResult.ok && isRunningPayload(runningResult.value)) {
        coreOk = true;
        running = parseRunning(runningResult.value);
      } else {
        this.logThrottled(
          "running",
          `llama-swap /running: ${runningResult.ok ? "unexpected response" : runningResult.error ?? `HTTP ${runningResult.status}`}`,
        );
      }

      const activity = await this.collectActivity(signal);
      if (activity.ok) coreOk = true;
      llamaRows = activity.rows;
    }

    this.running = running;

    const snapshots: WorkerSnapshot[] = [];
    for (const target of this.workerTargets()) {
      const snapshot = await this.pollWorker(target, signal);
      if (snapshot !== undefined) snapshots.push(snapshot);
    }
    this.applyWorkerAliases(snapshots);

    const newRows: RequestRow[] = [];
    const batchKeys = new Set<string>();
    for (const row of llamaRows) {
      const key = this.rowKey("llama", row);
      if (this.seen.has(key) || batchKeys.has(key)) continue;
      batchKeys.add(key);
      newRows.push(row);
    }
    const records = snapshots.flatMap((snapshot) => snapshot.records);

    const engine = this.buildEngine(coreOk, snapshots);
    this.emit(engine, newRows, records);
    // Confirm delivery only after the callback returns: a failed durable write
    // must leave the rows unseen so the next cycle retries them.
    for (const row of newRows) this.markSeen("llama", row);
    return coreOk || snapshots.length > 0;
  }

  private async collectActivity(signal: AbortSignal): Promise<{ ok: boolean; rows: RequestRow[] }> {
    const root = this.baseRoot;
    if (root === undefined) return { ok: false, rows: [] };
    const rows: RequestRow[] = [];
    const namespace = root.origin;
    let ok = false;
    let sawNew = false;
    let backfill = false;
    let page = 1;
    let totalPages: number | undefined;
    const visited = new Set<number>();

    for (let index = 0; index < ACTIVITY_MAX_PAGES; index += 1) {
      visited.add(page);
      const url = joinUrl(root, "api/metrics/activity");
      url.searchParams.set("limit", String(ACTIVITY_PAGE_LIMIT));
      url.searchParams.set("page", String(page));
      url.searchParams.set("order", "desc");
      const result = await this.requestJson(url, signal, "base");
      if (!result.ok) {
        if (index === 0) {
          this.logThrottled(
            "activity",
            `llama-swap /api/metrics/activity: ${result.error ?? `HTTP ${result.status}`}`,
          );
        }
        break;
      }
      const body = asObject(result.value);
      const hasPage =
        Array.isArray(body.data) ||
        Array.isArray(body.rows) ||
        Array.isArray(body.activity) ||
        Array.isArray(body.records);
      if (!hasPage) {
        if (index === 0) {
          this.logThrottled("activity", "llama-swap /api/metrics/activity: unexpected response");
        }
        break;
      }
      ok = true;

      const pageRows = firstArray(
        body.data,
        body.rows,
        body.activity,
        body.records,
        body.requests,
        asObject(body.data).requests,
      );
      const pagination = asObject(body.pagination);
      const pages = firstNumber(
        body.total_pages,
        body.totalPages,
        body.pages,
        pagination.total_pages,
        pagination.totalPages,
        pagination.pages,
      );
      if (pages !== undefined) totalPages = pages;
      if (pageRows.length === 0) break;

      let newOnPage = 0;
      for (const raw of pageRows) {
        const row = mapLlamaActivity(raw, namespace, rows.length);
        if (row === undefined) continue;
        rows.push(row);
        if (!this.isSeen("llama", row)) newOnPage += 1;
      }
      if (newOnPage > 0) sawNew = true;

      if (backfill) {
        // The far end was new, so walk backwards to catch the pages skipped by
        // the jump; stop as soon as a page has nothing new.
        if (newOnPage > 0 && page > 1) {
          const previous = page - 1;
          if (!visited.has(previous)) {
            page = previous;
            continue;
          }
        }
        break;
      }
      if (totalPages !== undefined && page >= totalPages) break;
      if (newOnPage === 0 && sawNew) break;
      if (totalPages === undefined && (page > 1 || pageRows.length < ACTIVITY_PAGE_LIMIT) && newOnPage === 0) {
        break;
      }

      // The endpoint may page oldest-first. A quiet first page is not proof
      // that the newest page is quiet, so inspect the far end once.
      if (page === 1 && totalPages !== undefined && totalPages > 1 && newOnPage === 0) {
        page = totalPages;
        backfill = true;
        if (visited.has(page)) break;
        continue;
      }
      page += 1;
    }
    return { ok, rows };
  }

  private workerTargets(): WorkerTarget[] {
    const targets: WorkerTarget[] = [];
    const seen = new Set<string>();
    const add = (target: WorkerTarget) => {
      if (seen.has(target.url.href)) return;
      seen.add(target.url.href);
      targets.push(target);
    };

    for (const spec of this.workerSpecs) {
      const target = this.resolveWorker(spec);
      if (target !== undefined) add(target);
    }

    // With no configured workers, use the proxies llama-swap already exposes.
    // The subsequent probe still enforces loopback and a real Strata/Flyx API.
    if (this.workerSpecs.length === 0) {
      for (const item of this.running) {
        // v279 advertises the proxy before the worker has a listening socket.
        // A failed discovery here would suppress the first ready poll for 15s.
        if (item.proxy === undefined || item.state === "starting") continue;
        try {
          const url = assertLoopbackUrl(item.proxy);
          add({ id: url.href, url });
        } catch (error) {
          this.logThrottled(
            `worker-auto:${item.model}`,
            `auto worker ${item.model} skipped: ${errorMessage(error)}`,
          );
        }
      }
    }
    return targets;
  }

  private resolveWorker(spec: WorkerSpec): WorkerTarget | undefined {
    let url: URL;
    let label: string | undefined;
    if (spec.url !== undefined) {
      try {
        url = assertLoopbackUrl(spec.url);
      } catch (error) {
        this.logThrottled(`worker-spec:${spec.raw}`, `worker ${spec.raw} skipped: ${errorMessage(error)}`);
        return undefined;
      }
    } else if (spec.name !== undefined) {
      const match = this.running.find(
        (item) =>
          item.model === spec.name ||
          item.name === spec.name ||
          item.description === spec.name,
      );
      if (match === undefined || match.proxy === undefined) {
        this.logThrottled(
          `worker-name:${spec.raw}`,
          `worker ${spec.raw}: no running llama-swap model exposes a proxy URL`,
        );
        return undefined;
      }
      try {
        url = assertLoopbackUrl(match.proxy);
      } catch (error) {
        this.logThrottled(`worker-spec:${spec.raw}`, `worker ${spec.raw} skipped: ${errorMessage(error)}`);
        return undefined;
      }
      label = spec.name;
    } else {
      return undefined;
    }
    return { id: url.href, url, kind: spec.kind, label };
  }

  private workerKey(target: WorkerTarget, kind: WorkerKind): string {
    if (target.label !== undefined) return `${kind}:${target.label}`;
    const path = target.url.pathname === "/" ? "" : target.url.pathname;
    return `${kind}@${target.url.host}${path}`;
  }

  private async pollWorker(target: WorkerTarget, signal: AbortSignal): Promise<WorkerSnapshot | undefined> {
    const known = target.kind ?? this.workerKinds.get(target.id);
    const retryAt = this.workerRetryAt.get(target.id) ?? 0;
    if (known === undefined && Date.now() < retryAt) return undefined;

    const order: WorkerKind[] = known === undefined ? ["strata", "flyx"] : [known];
    let lastError = "unrecognized telemetry response";

    for (const kind of order) {
      const endpoint = workerEndpoint(target.url, kind);
      const result = await this.requestJson(endpoint, signal, "worker");
      if (!result.ok) {
        lastError = result.error ?? `HTTP ${result.status ?? "?"}`;
        continue;
      }
      const key = this.workerKey(target, kind);
      const snapshot =
        kind === "strata"
          ? normalizeStrata(result.value, key)
          : normalizeFlyx(result.value, key);
      if (snapshot === undefined) {
        lastError = `unrecognized ${kind} telemetry response`;
        continue;
      }
      this.workerKinds.set(target.id, kind);
      if (kind === "strata") {
        const task = snapshot.engine.task ?? {};
        if (task.slots === undefined || task.slotsTotal === undefined) {
          const { value } = await this.requestJson(new URL("slots", endpoint), signal, "worker");
          if (Array.isArray(value) && value.length && value.every(s => typeof asObject(s).is_processing === "boolean")) {
            task.slots = value.filter(s => asObject(s).is_processing).length;
            task.slotsTotal = value.length;
          } else {
            const props = await this.requestJson(new URL("props", endpoint), signal, "worker");
            task.slotsTotal ??= asNumber(asObject(props.value).total_slots);
            const state = asObject(unwrapSnapshot(result.value).live).state;
            if (state === "idle" || state === "unloaded") task.slots ??= 0;
            else if (task.slotsTotal === 1 && (state === "reading" || state === "generating")) task.slots ??= 1;
          }
          snapshot.engine.task = task;
        }
      }
      this.workerRetryAt.delete(target.id);
      this.clearLogThrottle(`worker:${target.id}`);
      snapshot.origin = target.url.origin;
      return snapshot;
    }

    if (known === undefined) {
      this.workerKinds.delete(target.id);
      this.workerRetryAt.set(target.id, Date.now() + WORKER_RETRY_MS);
    }
    const label = target.label ?? target.url.host;
    this.logThrottled(`worker:${target.id}`, `worker ${label} skipped: ${lastError}`);
    return undefined;
  }

  private async requestJson(
    url: URL,
    signal: AbortSignal,
    mode: "base" | "worker",
  ): Promise<FetchResult> {
    try {
      const response = await this.fetchText(url, signal, REQUEST_TIMEOUT_MS, mode);
      if (response.status < 200 || response.status >= 300) {
        return { ok: false, status: response.status, error: `HTTP ${response.status}` };
      }
      try {
        return { ok: true, status: response.status, value: JSON.parse(response.text) };
      } catch {
        return { ok: false, status: response.status, error: "invalid JSON" };
      }
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }

  private async fetchText(
    start: URL,
    parent: AbortSignal,
    timeoutMs: number,
    mode: "base" | "worker",
  ): Promise<{ status: number; text: string; url: URL }> {
    const origin = mode === "base" ? assertHttpUrl(start).origin : "";
    let current = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      current =
        mode === "base"
          ? assertSameOrigin(assertHttpUrl(current), origin)
          : assertLoopbackUrl(current);
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      if (parent.aborted) controller.abort();
      else parent.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(current, {
          redirect: "manual",
          signal: controller.signal,
          headers: { accept: "application/json", "user-agent": "llm-deck" },
        });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get("location");
          if (location === null) {
            return await this.readResponse(response, current);
          }
          const target = new URL(location, current);
          const next =
            mode === "base"
              ? assertSameOrigin(assertHttpUrl(target), origin)
              : assertLoopbackUrl(target);
          try {
            await response.body?.cancel();
          } catch {
            // The body of a redirect is irrelevant; cancellation failure is safe.
          }
          current = next;
          continue;
        }
        return await this.readResponse(response, current);
      } finally {
        clearTimeout(timer);
        parent.removeEventListener("abort", onAbort);
      }
    }
    throw new Error(`too many redirects for ${start.href}`);
  }

  private async readResponse(response: Response, url: URL): Promise<{ status: number; text: string; url: URL }> {
    const length = asNumber(response.headers.get("content-length"));
    if (length !== undefined && length > MAX_BODY_BYTES) {
      throw new Error(`response from ${url.host} is too large`);
    }
    const text = await response.text();
    if (text.length > MAX_BODY_BYTES) {
      throw new Error(`response from ${url.host} is too large`);
    }
    return { status: response.status, text, url };
  }

  private applyWorkerAliases(snapshots: WorkerSnapshot[]): void {
    for (const snapshot of snapshots) {
      if (snapshot.origin === undefined) continue;
      const aliases = new Set<string>();
      for (const item of this.running) {
        if (item.proxy === undefined) continue;
        try {
          if (assertLoopbackUrl(item.proxy).origin === snapshot.origin) aliases.add(item.model);
        } catch {
          // A non-loopback proxy cannot be the worker we just polled.
        }
      }
      // A single origin may safely stand in for one running alias. With
      // multiple aliases, the worker filename is the only non-guessed identity.
      if (aliases.size !== 1) continue;
      const alias = [...aliases][0];
      if (alias === undefined) continue;
      snapshot.engine.model = alias;
      for (const record of snapshot.records) record.model = alias;
    }
  }

  private buildEngine(coreOk: boolean, snapshots: WorkerSnapshot[]): Engine {
    const primary = this.running[0];
    const firstSnapshot = snapshots[0];
    // Only a loaded model reported by /running may be called active; /v1/models
    // also lists configured but unloaded models.
    const model = primary?.model ?? firstSnapshot?.engine.model;
    let phase = primary?.state;
    let online = coreOk;
    let prefill = primary?.prefill;
    let decode = primary?.decode;
    let mtp: number | undefined;
    let backend: string | undefined;
    let task: Engine["task"] | undefined;

    const cache: string[] = [];
    for (const snapshot of snapshots) {
      for (const line of snapshot.engine.cache) {
        if (!cache.includes(line)) cache.push(line);
      }
    }
    if (this.running.length > 0) {
      const loaded = [...new Set(this.running.map((item) => item.model))];
      const line = `llama-swap · loaded: ${loaded.join(", ")}`;
      if (!cache.includes(line)) cache.push(line);
    }

    const matching = model === undefined ? undefined : snapshots.find((item) => item.engine.model === model);
    if (matching !== undefined) {
      // A live worker phase (prefill/decode) is more specific than the proxy
      // process state, which often just says "ready".
      phase = matching.engine.phase ?? phase;
      prefill = matching.engine.prefill ?? prefill;
      decode = matching.engine.decode ?? decode;
      mtp = matching.engine.mtp ?? mtp;
      backend = matching.engine.backend ?? backend;
      task = matching.engine.task ?? task;
    }

    if (snapshots.length > 0) online = true;
    if (primary === undefined && firstSnapshot !== undefined) {
      phase = firstSnapshot.engine.phase ?? phase;
      prefill = firstSnapshot.engine.prefill ?? prefill;
      decode = firstSnapshot.engine.decode ?? decode;
      mtp = firstSnapshot.engine.mtp ?? mtp;
      backend = firstSnapshot.engine.backend ?? backend;
      task = firstSnapshot.engine.task ?? task;
    }

    return { online, model, phase, backend, task, prefill, decode, mtp, cache };
  }

  private emit(engine: Engine, rows: RequestRow[], records: EngineRecord[]): void {
    const engineSignature = JSON.stringify(engine);
    if (engineSignature !== this.lastEngineSignature) {
      try {
        this.onEngine(engine);
        this.lastEngineSignature = engineSignature;
      } catch (error) {
        this.logThrottled("callback:engine", `onEngine callback failed: ${errorMessage(error)}`);
      }
    }

    const recordsSignature = JSON.stringify(records);
    if (rows.length > 0 || recordsSignature !== this.lastRecordsSignature || !this.emittedOnce) {
      // Persistence errors must reach runCycle (and finalPoll); confirming the
      // signature before a failed write would permanently drop these records.
      this.onRequests(rows, records);
      this.lastRecordsSignature = recordsSignature;
      this.emittedOnce = true;
    }
  }

  private rowKey(source: string, row: RequestRow): string {
    return `${source}|${row.engineId ?? ""}|${row.id}|${row.ended}`;
  }

  private isSeen(source: string, row: RequestRow): boolean {
    return this.seen.has(this.rowKey(source, row));
  }

  private markSeen(source: string, row: RequestRow): boolean {
    const key = this.rowKey(source, row);
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    this.seenOrder.push(key);
    if (this.seenOrder.length > SEEN_LIMIT) {
      const oldest = this.seenOrder.shift();
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return true;
  }

  private logThrottled(key: string, message: string): void {
    const now = Date.now();
    const last = this.logTimes.get(key);
    if (last === undefined || now - last >= LOG_THROTTLE_MS) {
      this.logTimes.set(key, now);
      this.log(message);
    }
  }

  private clearLogThrottle(key: string): void {
    this.logTimes.delete(key);
  }
}
