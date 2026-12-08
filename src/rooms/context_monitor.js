// Persist only measured counters; this is deliberately not a transcript or token estimator.
export const CONTEXT_EVENT_LIMIT = 1000;

function count(value) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

export function roomContextReport(roomId, records = [], limit = CONTEXT_EVENT_LIMIT) {
  const cache = { requests: 0, measured_requests: 0, hit_tokens: 0, miss_tokens: 0, write_tokens: 0, hit_rate_pct: null };
  const tool_calls = { total: 0, failed: 0, blocked: 0 };
  const members = new Map();
  const calls = new Map();
  const selected = records.slice(-limit);
  function member(id) {
    if (!members.has(id)) members.set(id, {
      bot_id: id, model: null, context_window_tokens: null, input_tokens: null,
      output_tokens: null, usage_pct: null, updated_at: null, compactions: 0,
    });
    return members.get(id);
  }
  function tool(p, event, field) {
    const id = p.tool_call_id ? `${event.sender}:${p.turn ?? ""}:${p.tool_call_id}` : `event:${event.seq}`;
    const entry = calls.get(id) || {};
    entry[field] = true;
    calls.set(id, entry);
  }
  for (const event of selected) {
    if (event.thread_id !== `room:${roomId}`) continue;
    const kind = event.topic?.split(".").at(-1);
    if (!event.topic?.startsWith("worker.")) continue;
    const p = event.payload || {};
    if (kind === "request_usage" && event.sender) {
      cache.requests++;
      const input = count(p.total_prompt_tokens);
      if (p.cache_reported === true && input > 0) {
        cache.measured_requests++;
        const hits = Math.min(input, count(p.cache_hit_tokens));
        cache.hit_tokens += hits;
        cache.miss_tokens += input - hits;
        cache.write_tokens += Math.min(input - hits, count(p.cache_write_tokens));
      }
      const row = member(event.sender);
      if (input > 0) {
        row.model = p.model || null;
        row.context_window_tokens = count(p.context_window_tokens) || null;
        row.input_tokens = input;
        row.output_tokens = count(p.output_tokens);
        row.usage_pct = row.context_window_tokens
          ? Math.round(1000 * (row.input_tokens + row.output_tokens) / row.context_window_tokens) / 10
          : null;
        row.updated_at = event.ts ? new Date(event.ts * 1000).toISOString() : null;
      }
    } else if (kind === "context_compacted" && event.sender) {
      member(event.sender).compactions++;
    } else if (kind === "tool_invoked") {
      tool(p, event, "attempted");
    } else if (kind === "tool_result") {
      tool(p, event, p.ok === false ? "failed" : "completed");
    } else if (kind === "tool_blocked" || (kind === "tool_accuracy" && p.type === "loop_prevented")) {
      tool(p, event, "blocked");
    }
  }
  for (const entry of calls.values()) {
    tool_calls.total++;
    if (entry.blocked) tool_calls.blocked++;
    else if (entry.failed) tool_calls.failed++;
  }
  const measured = cache.hit_tokens + cache.miss_tokens;
  if (measured) cache.hit_rate_pct = Math.round(1000 * cache.hit_tokens / measured) / 10;
  return {
    room_id: roomId, source: selected.length ? "live" : "unavailable",
    scope: "recent_room_events", event_limit: limit, truncated: records.length > limit,
    cache, members: [...members.values()].sort((a, b) => a.bot_id.localeCompare(b.bot_id)), tool_calls,
  };
}
