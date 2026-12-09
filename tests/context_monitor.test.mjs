import "./_helpers/env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { startServer } from "../src/api/server.js";
import { openAiUsageFromStream } from "../src/engine/provider_usage.js";
import { extractUsageCacheStats } from "../src/engine/cache_optimizer.js";
import { roomContextReport } from "../src/rooms/context_monitor.js";

test("captures explicit zero and preserves native DeepSeek cache counters over padded details", () => {
  const model = "workbuddy/deepseek-v4.1-flash";
  const capture = (usage) => openAiUsageFromStream({ api: "openai-completions", model, data: { usage } });
  assert.equal(capture(null), null);
  assert.equal(extractUsageCacheStats(capture({ prompt_tokens: 90 }).usage).cacheReported, false);
  const zero = capture({ prompt_tokens: 90, prompt_cache_hit_tokens: 0, arbitrary: "not captured" });
  assert.equal(zero.usage.arbitrary, undefined);
  assert.equal(extractUsageCacheStats(zero.usage).cacheReported, true);
  const mixed = capture({ prompt_tokens: 90, prompt_cache_hit_tokens: 70, prompt_tokens_details: { cached_tokens: 0 } });
  assert.equal(extractUsageCacheStats(mixed.usage).cacheHitTokens, 70);
});

test("monitor keeps unknown different from zero and counts blocked calls once", () => {
  let seq = 0;
  const event = (kind, payload, room = "x") => ({ seq: ++seq, ts: 12, topic: `worker.writer.${kind}`, sender: "writer", payload, thread_id: `room:${room}` });
  const metric = (input, hit, known) => ({ model: "ds", context_window_tokens: 1000, total_prompt_tokens: input, output_tokens: 10, cache_hit_tokens: hit, cache_reported: known });
  const unknown = event("request_usage", metric(150, 0, false));
  assert.equal(roomContextReport("x", [unknown]).cache.hit_rate_pct, null);
  assert.equal(roomContextReport("x", [event("request_usage", metric(150, 0, true))]).cache.hit_rate_pct, 0);
  const report = roomContextReport("x", [
    unknown, event("request_usage", metric(200, 140, true)), event("request_usage", metric(300, 160, true)),
    event("request_usage", metric(500, 500, true), "other"),
    event("context_compacted", {}),
    event("tool_invoked", { tool_call_id: "a", turn: 3 }),
    event("tool_accuracy", { tool_call_id: "a", turn: 3, type: "loop_prevented" }),
    event("tool_result", { tool_call_id: "a", turn: 3, ok: false }),
    event("tool_result", { tool_call_id: "b", turn: 3, ok: false }),
  ]);
  assert.deepEqual(report.cache, { requests: 3, measured_requests: 2, hit_tokens: 300, miss_tokens: 200, write_tokens: 0, hit_rate_pct: 60 });
  assert.deepEqual(report.tool_calls, { total: 2, failed: 1, blocked: 1 });
  assert.equal(report.members[0].usage_pct, 31);
  assert.equal(report.members[0].compactions, 1);
});

test("room context endpoint is room-scoped and persists counters across restart", { timeout: 15000 }, async (t) => {
  const start = () => startServer({ host: "127.0.0.1", port: 0, skipGateway: true });
  let server = await start();
  t.after(() => server.close());
  const room = await server.app.rooms.create({ title: "Context test", owner_id: "boss", members: ["boss", "writer"] });
  const roomId = room.room_id;
  const get = (id) => fetch(`${server.url}/api/rooms/${id}/context`);
  assert.equal((await get("missing")).status, 404);
  assert.equal((await (await get(roomId)).json()).source, "unavailable");
  const payload = { total_prompt_tokens: 300, output_tokens: 4, cache_hit_tokens: 100, cache_reported: true };
  await server.app.events.publish({ topic: "worker.boss.request_usage", sender: "boss", thread_id: "room:other", payload });
  await server.app.events.publish({ topic: "worker.boss.request_usage", sender: "boss", thread_id: `room:${roomId}`, payload });
  await server.close();
  server = await start();
  const data = await (await get(roomId)).json();
  assert.equal(data.cache.requests, 1);
  assert.equal(data.cache.hit_rate_pct, 33.3);
  assert.equal(data.members[0].input_tokens, 300);
  assert.equal(data.members[0].usage_pct, null);
});

test("context shows bounded attributable tool failures without arguments or result contents", async (t) => {
  const start = () => startServer({ host: "127.0.0.1", port: 0, skipGateway: true });
  let server = await start();
  t.after(() => server.close());
  const room = await server.app.rooms.create({ title: "Trace", members: ["boss","reviewer"] });
  const publish = (kind, payload, sender="reviewer", id=room.room_id) => server.app.events.publish({
    topic: "worker."+sender+"."+kind, sender, thread_id: "room:"+id, payload,
  });
  for(let i=0;i<13;i++) {
    const details={tool_call_id:"shared",turn:i,tool:"room_file_read",args:"private argument",result:"private output"};
    await publish("tool_invoked",details);
    await publish("tool_result",{...details,ok:false,ms:10+i});
  }
  await publish("tool_invoked",{tool_call_id:"shared",turn:12,tool:"grep"},"boss");
  await publish("tool_result",{tool_call_id:"shared",turn:12,tool:"grep",ok:false,ms:5},"boss");
  await publish("tool_blocked",{tool_call_id:"shared",turn:12,tool:"grep"},"boss");
  await publish("tool_result",{tool_call_id:"c",turn:12,tool:"other",ok:false,ms:9},"reviewer","different");
  await server.close();
  server=await start();
  const res=await fetch(server.url+"/api/rooms/"+room.room_id+"/context");
  const result=await res.json();
  assert.deepEqual(result.tool_calls,{total:14,failed:13,blocked:1});
  assert.equal(result.tool_diagnostics.length,12);
  assert.deepEqual(result.tool_diagnostics[0],{actor:"boss",tool:"grep",turn:12,tool_call_id:"shared",outcome:"blocked",ms:5});
  assert.deepEqual(result.tool_diagnostics.at(-1),{actor:"reviewer",tool:"room_file_read",turn:2,tool_call_id:"shared",outcome:"failed",ms:12});
  assert.doesNotMatch(JSON.stringify(result.tool_diagnostics),/private|different/);
});
