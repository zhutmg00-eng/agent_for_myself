import test from "node:test";
import assert from "node:assert/strict";
import {
  buildStablePromptCacheKey, buildStableRoomAppendix, canonicalizeTools,
  createCacheOptimizerExtension, extractUsageCacheStats, PrefixCacheTracker,
} from "../src/engine/cache_optimizer.js";

const tool = (name) => ({ type: "function", function: { name, parameters: { type: "object" } } });
const send = (tools, messages = [{ role: "system", content: "static" }]) => ({
  payload: { messages, tools, model: "deepseek-flash" },
});

test("provider payload tracks the live catalog, while JSON key and tool reorder stay cache-stable", async () => {
  const listeners = new Map();
  const samples = [];
  createCacheOptimizerExtension({ sessionKey: "room:test:coder", freezeToolCatalog: true,
    onMetrics: (info) => samples.push(info) })({ on: (event, fn) => listeners.set(event, fn) });
  const before = listeners.get("before_provider_request");
  const original = await before(send([tool("write"), tool("read")]));
  const reordered = await before(send([tool("read"), { function: tool("write").function, type: "function" }]));
  assert.equal(JSON.stringify(reordered.tools), JSON.stringify(original.tools));
  assert.equal(reordered.prompt_cache_key, original.prompt_cache_key);
  const restricted = await before(send([tool("read")]));
  assert.deepEqual(restricted.tools.map((x) => x.function.name), ["read"]);
  assert.notEqual(restricted.prompt_cache_key, original.prompt_cache_key);
  assert.equal(samples[2].cacheBustReason, "tool_schema_changed");
});

test("canonicalization retains legitimate __proto__ schema property without prototype mutation", () => {
  const t = tool("read");
  t.function.parameters.properties = JSON.parse('{"__proto__":{"type":"string"},"name":{"type":"string"}}');
  const [result] = canonicalizeTools([t]);
  assert.ok(Object.hasOwn(result.function.parameters.properties, "__proto__"));
  assert.equal(Object.prototype.type, undefined);
});

test("session route key includes the full member identity and a renamed room keeps the static rules", () => {
  const key = (member) => buildStablePromptCacheKey({
    sessionKey: 'room:11111111-1111-1111-1111-111111111111:' + member,
    prefixHash: "abcdef0123456789", modelId: "workbuddy/deepseek-v4.1-flash",
  });
  assert.notEqual(key("reviewer"), key("coder"));
  assert.ok(key("reviewer").length <= 64);
  assert.equal(buildStableRoomAppendix({ roomId: "r", roomTitle: "old" }),
    buildStableRoomAppendix({ roomId: "r", roomTitle: "new" }));
});

test("appending an instruction after user history changes the tail, not Zone A or prior messages", () => {
  const tracker = new PrefixCacheTracker();
  const messages = [{ role: "system", content: "static" }, { role: "user", content: "hello" }];
  tracker.inspectRequest(send([tool("read")], messages).payload);
  const result = tracker.inspectRequest(send([tool("read")], [
    ...messages, { role: "developer", content: "new facts" },
  ]).payload);
  assert.equal(result.staticPrefixStable, true);
  assert.equal(result.prefixBreak, false);
});

test("DeepSeek hit/miss fields and OpenAI details interoperate without double counting", () => {
  const native = extractUsageCacheStats({
    prompt_tokens: 1000, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200,
    prompt_tokens_details: { cached_tokens: 0 },
  });
  assert.equal(native.cacheHitTokens, 800);
  const mixed = extractUsageCacheStats({
    prompt_tokens: 1000, prompt_cache_miss_tokens: 200, prompt_tokens_details: { cached_tokens: 800 },
  });
  assert.equal(mixed.cacheHitTokens, 800);
  assert.equal(mixed.totalPromptTokens, 1000);
  assert.equal(mixed.hitRatePct, 80);
});

test("cacheReported distinguishes provider zero from an unreported pi zero", () => {
  assert.equal(extractUsageCacheStats({ input: 100, cacheRead: 0, cacheWrite: 0 }).cacheReported, false);
  assert.equal(extractUsageCacheStats({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } }).cacheReported, true);
  assert.equal(extractUsageCacheStats({ prompt_tokens: 100 }).cacheReported, false);
  assert.equal(extractUsageCacheStats({ input: 50, cacheRead: 50 }).cacheReported, true);
});

test("only confirmed compaction marks the next cache boundary", async () => {
  const listeners = new Map();
  let marked = 0;
  let completed = 0;
  const tracker = new PrefixCacheTracker();
  tracker.markCompactionBoundary = () => { marked++; };
  const compactor = { canCompact: () => ({ allowed: true }), recordSuccess: () => { completed++; } };
  createCacheOptimizerExtension({ tracker, compactor })({ on: (event, fn) => listeners.set(event, fn) });
  await listeners.get("session_before_compact")({ reason: "threshold" });
  assert.deepEqual([marked, completed], [0, 0]);
  await listeners.get("session_compact")({ reason: "threshold" });
  assert.deepEqual([marked, completed], [1, 1]);
});
