/**
 * Prompt Cache Optimizer — DeepSeek Harness (`dsh`) + Hermes + Claude Code KV-Cache Engine.
 *
 * Core invariants for >=95%–99%+ KV prefix cache hit rates:
 *   1. Strict 2-Zone Request Assembly (`[Immutable Static Prefix] + [Append-Only Tail]`):
 *      - Zone A (Frozen per session): static persona + immutable room/role rules +
 *        canonically sorted `tools[]`. ZERO volatile timestamps, request UUIDs, live
 *        memory/skill deltas, or mutable topics inside Zone A.
 *      - Zone B (Append-only tail): conversation turns + deferred `<system-reminder>`
 *        blocks appended ONLY at the tail of the latest user turn. Never mutate prior
 *        messages or Zone A.
 *   2. Canonical, Immutable Tool Schemas:
 *      Tool declarations are deterministically sorted by tool name and every JSON
 *      Schema object has recursively sorted keys. Across mode switches (e.g. plan /
 *      read-only / exec), the wire `tools[]` catalog stays byte-identical while
 *      permissions are enforced at runtime + trailing `<system-reminder>`.
 *   3. Wire Parity & DeepSeek `reasoning_content` Preservation:
 *      Preserves `reasoning_content` verbatim on assistant tool-call turns, canonically
 *      serializes JSON tool call arguments, and maintains consistent message shapes.
 *   4. Protocol-Aware Cache Anchors & Exact Provider Telemetry:
 *      - OpenAI / DeepSeek / Magpie: deterministic `prompt_cache_key` bound to
 *        (sessionKey, modelId, prefixHash), plus exact denominator math for
 *        `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` / `cached_tokens`
 *        (NO double-counting where `prompt_tokens` already includes cached tokens!).
 *      - Anthropic Messages: rolling <=4 `cache_control` breakpoints, stripping stale
 *        markers on older turns, with `input_tokens + cache_read + cache_write` denominator.
 *   5. Runtime Prefix-Break Diagnostics & Prefix-Reusing Compaction:
 *      `PrefixCacheTracker` tracks static prefix hashes, per-message cumulative hashes,
 *      byte-level LCP simulated hit ratio, and emits structured `cache_prefix_break`
 *      diagnostics pinpointing the exact breaking field (`system`, `tools[i]`, or
 *      `messages[k]`) and byte offset. `PrefixReusingCompactor` replays the warm prefix
 *      during summarization with circuit-breaker & rapid-refill guards.
 */
import crypto from "node:crypto";
import { createLogger } from "../log.js";
import { HysteresisToolResultPruner, spoolToolOutput } from "./clamp.js";

export { HysteresisToolResultPruner, spoolToolOutput };

const log = createLogger("engine.cache");

const MAX_ANTHROPIC_BREAKPOINTS = 4;
const DEFAULT_CACHE_HIT_PRICE_RATIO = 0.1; // DeepSeek ~90% discount on cached prefix tokens

function round1(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}

function sha256Hex(material, len = 16) {
  return crypto.createHash("sha256").update(String(material ?? ""), "utf8").digest("hex").slice(0, len);
}

/**
 * Recursively sort plain object keys for deterministic, byte-identical JSON
 * serialization (arrays preserve their order; undefined values are omitted).
 */
export function sortKeysDeep(value) {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => sortKeysDeep(item));
  const out = {};
  const keys = Object.keys(value).sort();
  for (const key of keys) {
    const v = value[key];
    if (v === undefined) continue;
    out[key] = sortKeysDeep(v);
  }
  return out;
}

/** Deterministic JSON stringification with recursively sorted object keys. */
export function stableStringify(value) {
  return JSON.stringify(sortKeysDeep(value));
}

/** Canonicalize a single JSON Schema object (deterministic key order). */
export function canonicalizeSchema(schema) {
  if (!schema || typeof schema !== "object") return schema;
  return sortKeysDeep(schema);
}

/** Extract canonical tool name from OpenAI, Anthropic, or pi tool definitions. */
export function toolNameOf(tool) {
  if (!tool || typeof tool !== "object") return "";
  return String(tool.name || tool.function?.name || "").trim();
}

/**
 * Canonicalize a wire `tools` array:
 * - Deterministic alphabetical order by tool name (preserving tie order)
 * - Recursively sorted JSON Schema keys on `parameters` / `input_schema` / `function.parameters`
 * - Preserves provider-specific metadata (e.g. `type`, `strict`, `cache_control`)
 */
export function canonicalizeTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return tools;
  const normalized = tools.map((tool, index) => {
    if (!tool || typeof tool !== "object") return { name: "", index, value: tool };
    const name = toolNameOf(tool);
    let cloned;
    if (tool.type === "function" && tool.function && typeof tool.function === "object") {
      cloned = {
        ...tool,
        function: {
          ...tool.function,
          ...(tool.function.parameters ? { parameters: canonicalizeSchema(tool.function.parameters) } : {}),
        },
      };
    } else {
      cloned = { ...tool };
      if (cloned.input_schema && typeof cloned.input_schema === "object") {
        cloned.input_schema = canonicalizeSchema(cloned.input_schema);
      }
      if (cloned.parameters && typeof cloned.parameters === "object") {
        cloned.parameters = canonicalizeSchema(cloned.parameters);
      }
    }
    return { name, index, value: cloned };
  });

  normalized.sort((a, b) => {
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    return a.index - b.index;
  });
  return normalized.map((entry) => entry.value);
}

/**
 * Freeze a tool catalog for session-long byte stability (Zone A).
 * Returns `{ tools, hash, names }`.
 */
export function freezeToolCatalog(tools) {
  const canonical = Array.isArray(tools) ? canonicalizeTools(tools) : [];
  const names = canonical.map((t) => toolNameOf(t)).filter(Boolean);
  const hash = computePrefixHash({ system: "", tools: canonical });
  return { tools: canonical, hash, names };
}

/**
 * Normalize a single wire message for byte-stable replay across turns:
 * - Preserves DeepSeek `reasoning_content` verbatim on assistant turns
 * - Canonically serializes JSON `tool_calls[].function.arguments` (sorted keys, compact)
 * - Leaves stored caller objects unmutated (shallow copy-on-write)
 */
export function normalizeWireMessage(msg, { preserveReasoning = true } = {}) {
  if (!msg || typeof msg !== "object") return msg;
  let next = msg;
  const ensureClone = () => {
    if (next === msg) next = { ...msg };
    return next;
  };

  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    let changed = false;
    const normCalls = msg.tool_calls.map((tc) => {
      if (!tc || typeof tc !== "object") return tc;
      if (tc.function && typeof tc.function === "object" && typeof tc.function.arguments === "string") {
        const rawArgs = tc.function.arguments;
        try {
          const parsed = JSON.parse(rawArgs);
          if (parsed && typeof parsed === "object") {
            const canonArgs = stableStringify(parsed);
            if (canonArgs !== rawArgs) {
              changed = true;
              return {
                ...tc,
                function: {
                  ...tc.function,
                  arguments: canonArgs,
                },
              };
            }
          }
        } catch {
          /* non-JSON raw arguments: keep verbatim */
        }
      }
      return tc;
    });
    if (changed) {
      ensureClone().tool_calls = normCalls;
    }
  }

  // Explicitly ensure DeepSeek `reasoning_content` is never dropped when present on assistant turns
  if (preserveReasoning && msg.role === "assistant" && "reasoning_content" in msg && msg.reasoning_content !== undefined) {
    if (next !== msg && !("reasoning_content" in next)) {
      next.reasoning_content = msg.reasoning_content;
    }
  }

  return next;
}

/** Normalize an array of wire messages without mutating caller objects. */
export function normalizeWireMessages(messages, opts = {}) {
  if (!Array.isArray(messages)) return messages;
  let anyChanged = false;
  const out = messages.map((m) => {
    const nm = normalizeWireMessage(m, opts);
    if (nm !== m) anyChanged = true;
    return nm;
  });
  return anyChanged ? out : messages;
}

/**
 * Detect accidental volatile patterns (ISO timestamps, clock times, UUIDs) inside Zone A system prompts.
 * @param {string} systemText
 * @returns {{ clean: boolean, findings: Array<{ kind: string, match: string }> }}
 */
export function detectVolatileSystemPatterns(systemText) {
  const text = String(systemText ?? "");
  if (!text) return { clean: true, findings: [] };
  const findings = [];
  const checks = [
    { kind: "iso_timestamp", re: /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g },
    { kind: "datetime_clock", re: /\b\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\b/g },
    { kind: "uuid_v4", re: /\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi },
  ];
  for (const { kind, re } of checks) {
    let m;
    while ((m = re.exec(text)) !== null) {
      findings.push({ kind, match: m[0] });
    }
  }
  return { clean: findings.length === 0, findings };
}

/**
 * Build a deterministic deferred context `<system-reminder>` block for Zone B (latest user turn tail).
 * Dynamic per-turn facts (date/time changes, workspace/branch deltas, memory deltas, skill hints,
 * room activity deltas, mode transitions, steering) MUST go here instead of mutating Zone A.
 *
 * @param {Array<string|{ kind?: string, label?: string, content: string }>} entries
 * @param {{ tag?: string }} [options]
 * @returns {string}
 */
export function buildDeferredContextReminder(entries = [], { tag = "system-reminder" } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return "";
  const lines = [];
  for (const item of entries) {
    if (!item) continue;
    if (typeof item === "string") {
      const s = item.trim();
      if (s) lines.push(s);
    } else if (typeof item === "object") {
      const body = String(item.content ?? "").trim();
      if (!body) continue;
      const label = String(item.label || item.kind || "").trim();
      lines.push(label ? `[${label}] ${body}` : body);
    }
  }
  if (!lines.length) return "";
  return `<${tag}>\n${lines.join("\n")}\n</${tag}>`;
}

/**
 * Append deferred dynamic context entries as a trailing `<system-reminder>` block at the tail
 * of the latest user turn (Zone B), leaving Zone A and all prior turns byte-untouched.
 */
export function appendDeferredReminderToPrompt(userPrompt, entries = [], options = {}) {
  const base = String(userPrompt ?? "");
  const reminder = buildDeferredContextReminder(entries, options);
  if (!reminder) return base;
  if (!base.trim()) return reminder;
  return `${base}\n\n${reminder}`;
}

/** Extract static system text from either Anthropic (`payload.system`) or OpenAI (`messages[0].role === system|developer`). */
export function extractSystemFingerprint(payload) {
  if (!payload || typeof payload !== "object") return "";
  if (typeof payload.system === "string") return payload.system;
  if (Array.isArray(payload.system)) {
    return payload.system
      .map((blk) => (typeof blk === "string" ? blk : String(blk?.text ?? "")))
      .join("\n---\n");
  }
  if (typeof payload.instructions === "string") return payload.instructions;
  if (Array.isArray(payload.messages)) {
    const sys = payload.messages.filter((m) => m && (m.role === "system" || m.role === "developer"));
    if (sys.length) {
      return sys
        .map((m) => {
          if (typeof m.content === "string") return m.content;
          if (Array.isArray(m.content)) {
            return m.content.map((c) => (typeof c === "string" ? c : String(c?.text ?? ""))).join("\n");
          }
          return "";
        })
        .join("\n---\n");
    }
  }
  return "";
}

/** Strip transient `cache_control` markers before hashing so rolling checkpoints don't look like busts. */
function stripCacheControl(value) {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => stripCacheControl(item));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (key === "cache_control" || value[key] === undefined) continue;
    out[key] = stripCacheControl(value[key]);
  }
  return out;
}

/**
 * Compute a deterministic 16-char SHA-256 fingerprint of the static prefix
 * (`system` prompt + canonical wire `tools`).
 */
export function computePrefixHash({ system, tools }) {
  const material = stableStringify({
    system: String(system ?? ""),
    tools: Array.isArray(tools) ? tools.map((t) => stripCacheControl(t)) : [],
  });
  return sha256Hex(material, 16);
}

/**
 * Build a provider-safe, deterministic `prompt_cache_key` (<= 64 chars)
 * for OpenAI / DeepSeek / Magpie gateway sticky prefix cache routing.
 */
export function buildStablePromptCacheKey({ sessionKey = "default", modelId = "", prefixHash = "" } = {}) {
  const cleanSession = String(sessionKey || "default")
    .replace(/[^a-zA-Z0-9_:-]/g, "_")
    .slice(0, 28);
  const cleanModel = String(modelId || "")
    .split("/")
    .pop()
    .replace(/[^a-zA-Z0-9_.-]/g, "_")
    .slice(0, 16);
  const cleanHash = String(prefixHash || "").replace(/[^a-fA-F0-9]/g, "").slice(0, 12);
  const parts = ["af", cleanSession, cleanModel, cleanHash].filter(Boolean);
  return parts.join(":").slice(0, 64);
}

/** Detect whether a wire payload speaks the Anthropic Messages protocol. */
export function isAnthropicPayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  if ("system" in payload && !("instructions" in payload)) return true;
  if (Array.isArray(payload.tools) && payload.tools.some((t) => t && "input_schema" in t)) return true;
  return false;
}

/**
 * Apply rolling ephemeral `cache_control` breakpoints to an Anthropic Messages
 * payload (OpenCode / Claude Code 4-breakpoint strategy):
 *   1. Last system text block
 *   2. Last tool declaration
 *   3. Last 2 message turns (penultimate + latest user/tool_result turn),
 *      stripping stale markers from older messages so we never exceed 4 blocks.
 */
export function applyAnthropicCacheBreakpoints(payload, { retention = "short", supportsLongTtl = false } = {}) {
  if (!payload || typeof payload !== "object" || retention === "none") return payload;

  const marker = {
    type: "ephemeral",
    ...(retention === "long" && supportsLongTtl ? { ttl: "1h" } : {}),
  };
  let used = 0;
  const next = { ...payload };

  // 1. System prompt breakpoint
  if (typeof next.system === "string" && next.system.trim()) {
    next.system = [{ type: "text", text: next.system, cache_control: { ...marker } }];
    used += 1;
  } else if (Array.isArray(next.system) && next.system.length > 0) {
    next.system = next.system.map((block, idx) => {
      if (!block || typeof block !== "object") return block;
      const clean = { ...block };
      delete clean.cache_control;
      if (idx === next.system.length - 1 && used < MAX_ANTHROPIC_BREAKPOINTS) {
        clean.cache_control = { ...marker };
        used += 1;
      }
      return clean;
    });
  }

  // 2. Tool schema breakpoint (on the last canonicalized tool)
  if (Array.isArray(next.tools) && next.tools.length > 0) {
    next.tools = next.tools.map((tool, idx) => {
      if (!tool || typeof tool !== "object") return tool;
      const clean = { ...tool };
      delete clean.cache_control;
      if (idx === next.tools.length - 1 && used < MAX_ANTHROPIC_BREAKPOINTS) {
        clean.cache_control = { ...marker };
        used += 1;
      }
      return clean;
    });
  }

  // 3. Rolling message checkpoints (at most remaining budget, up to 2 recent turns)
  if (Array.isArray(next.messages) && next.messages.length > 0) {
    const remaining = Math.min(2, Math.max(0, MAX_ANTHROPIC_BREAKPOINTS - used));
    // First strip any stale cache_control markers on all messages
    const cleaned = next.messages.map((msg) => {
      if (!msg || typeof msg !== "object") return msg;
      if (!Array.isArray(msg.content)) return { ...msg };
      return {
        ...msg,
        content: msg.content.map((blk) => {
          if (!blk || typeof blk !== "object") return blk;
          if (!("cache_control" in blk)) return blk;
          const copy = { ...blk };
          delete copy.cache_control;
          return copy;
        }),
      };
    });

    if (remaining > 0) {
      const candidateIndexes = [];
      for (let i = cleaned.length - 1; i >= 0 && candidateIndexes.length < remaining; i -= 1) {
        if (cleaned[i]?.role === "user") candidateIndexes.push(i);
      }
      for (const idx of candidateIndexes) {
        const msg = cleaned[idx];
        if (typeof msg.content === "string" && msg.content.length > 0) {
          msg.content = [{ type: "text", text: msg.content, cache_control: { ...marker } }];
          used += 1;
        } else if (Array.isArray(msg.content) && msg.content.length > 0) {
          for (let j = msg.content.length - 1; j >= 0; j -= 1) {
            const blk = msg.content[j];
            if (blk && typeof blk === "object" && (blk.type === "text" || blk.type === "tool_result" || blk.type === "image")) {
              msg.content[j] = { ...blk, cache_control: { ...marker } };
              used += 1;
              break;
            }
          }
        }
      }
    }
    next.messages = cleaned;
  }

  return next;
}

/* ---------------------------------------------------------------------------
 * Provider-Aware Usage & Cache Telemetry Extraction (DeepSeek / OpenAI / Anthropic / pi)
 * ------------------------------------------------------------------------- */

function nonNegNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Normalize raw OR pi-normalized LLM usage into exact, provider-aware prompt cache metrics.
 *
 * Critical denominator invariant (fixes double-counting bug):
 * - DeepSeek native (`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`):
 *     `prompt_tokens` ALREADY includes `prompt_cache_hit_tokens`.
 *     `totalPromptTokens = max(prompt_tokens, cacheHit + cacheMiss)`
 *     `uncachedInputTokens = max(0, totalPromptTokens - cacheHit)`
 * - OpenAI / Magpie / OpenRouter (`prompt_tokens` + `prompt_tokens_details.cached_tokens`):
 *     `prompt_tokens` ALREADY includes `cached_tokens`.
 *     `totalPromptTokens = max(prompt_tokens, cacheHit + cacheWrite)`
 *     `uncachedInputTokens = max(0, totalPromptTokens - cacheHit - cacheWrite)`
 * - Anthropic native (`input_tokens` + `cache_read_input_tokens` + `cache_creation_input_tokens`):
 *     `input_tokens` EXCLUDES cached & created tokens.
 *     `totalPromptTokens = input_tokens + cacheRead + cacheWrite`
 * - Pi normalized (`{ input, output, cacheRead, cacheWrite }` or `{ input_tokens, cache_read_tokens, cache_write_tokens }`):
 *     `input` is ALREADY uncached input tokens (pi subtracts cached tokens upstream).
 *     `totalPromptTokens = input + cacheRead + cacheWrite`
 *
 * @param {object} [usage]
 * @param {{ hitPriceRatio?: number }} [options]
 */
export function extractUsageCacheStats(usage = {}, { hitPriceRatio = DEFAULT_CACHE_HIT_PRICE_RATIO } = {}) {
  if (!usage || typeof usage !== "object") {
    return {
      protocol: "unknown",
      inputTokens: 0,
      outputTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      cacheWriteTokens: 0,
      totalPromptTokens: 0,
      totalTokens: 0,
      hitRatePct: 0,
      estimatedCostSavingsPct: 0,
      cost: 0,
    };
  }

  const outputTokens = nonNegNum(usage.output ?? usage.output_tokens ?? usage.completion_tokens);
  const cost = nonNegNum(usage.cost?.total ?? usage.cost);

  const hasDeepSeekFields =
    usage.prompt_cache_hit_tokens !== undefined ||
    usage.prompt_cache_miss_tokens !== undefined;
  const details = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object"
    ? usage.prompt_tokens_details
    : null;
  const hasOpenAiPromptTokens =
    usage.prompt_tokens !== undefined ||
    details?.cached_tokens !== undefined ||
    usage.cached_tokens !== undefined;
  const hasAnthropicFields =
    usage.cache_read_input_tokens !== undefined ||
    usage.cache_creation_input_tokens !== undefined;

  let protocol = "pi";
  let cacheHitTokens = 0;
  let cacheWriteTokens = 0;
  let inputTokens = 0; // uncached prompt input tokens
  let totalPromptTokens = 0;
  let cacheMissTokens = 0;

  if (hasDeepSeekFields) {
    protocol = "deepseek";
    cacheHitTokens = nonNegNum(usage.prompt_cache_hit_tokens);
    cacheWriteTokens = nonNegNum(details?.cache_write_tokens ?? usage.cache_write_tokens);
    const rawPrompt = nonNegNum(usage.prompt_tokens);
    const rawMiss = usage.prompt_cache_miss_tokens !== undefined
      ? nonNegNum(usage.prompt_cache_miss_tokens)
      : Math.max(0, rawPrompt - cacheHitTokens);
    totalPromptTokens = Math.max(rawPrompt, cacheHitTokens + rawMiss);
    cacheMissTokens = Math.max(0, totalPromptTokens - cacheHitTokens);
    inputTokens = Math.max(0, cacheMissTokens - cacheWriteTokens);
  } else if (hasOpenAiPromptTokens && usage.input === undefined && !hasAnthropicFields) {
    protocol = "openai";
    const rawPrompt = nonNegNum(usage.prompt_tokens);
    const reportedCached = nonNegNum(details?.cached_tokens ?? usage.cached_tokens ?? usage.cache_read_tokens ?? usage.cacheRead);
    cacheWriteTokens = nonNegNum(details?.cache_write_tokens ?? usage.cache_write_tokens ?? usage.cacheWrite);
    // Some OpenAI-compat gateways include write tokens in cached_tokens; normalize defensively
    cacheHitTokens = reportedCached;
    totalPromptTokens = Math.max(rawPrompt, cacheHitTokens + cacheWriteTokens);
    cacheMissTokens = Math.max(0, totalPromptTokens - cacheHitTokens);
    inputTokens = Math.max(0, totalPromptTokens - cacheHitTokens - cacheWriteTokens);
  } else if (hasAnthropicFields) {
    protocol = "anthropic";
    inputTokens = nonNegNum(usage.input_tokens ?? usage.input);
    cacheHitTokens = nonNegNum(usage.cache_read_input_tokens);
    cacheWriteTokens = nonNegNum(usage.cache_creation_input_tokens);
    totalPromptTokens = inputTokens + cacheHitTokens + cacheWriteTokens;
    cacheMissTokens = inputTokens + cacheWriteTokens;
  } else {
    protocol = "pi";
    inputTokens = nonNegNum(usage.input ?? usage.input_tokens);
    cacheHitTokens = nonNegNum(usage.cacheRead ?? usage.cache_read_tokens ?? usage.cache_read);
    cacheWriteTokens = nonNegNum(usage.cacheWrite ?? usage.cache_write_tokens ?? usage.cache_write);
    totalPromptTokens = inputTokens + cacheHitTokens + cacheWriteTokens;
    cacheMissTokens = inputTokens + cacheWriteTokens;
  }

  const totalTokens = nonNegNum(usage.totalTokens ?? usage.total_tokens) || (totalPromptTokens + outputTokens);
  const hitRatePct = totalPromptTokens > 0
    ? round1((cacheHitTokens / totalPromptTokens) * 100)
    : 0;
  const ratio = Math.min(1, Math.max(0, Number(hitPriceRatio)));
  const estimatedCostSavingsPct = totalPromptTokens > 0
    ? round1(((cacheHitTokens * (1 - ratio)) / totalPromptTokens) * 100)
    : 0;

  return {
    protocol,
    inputTokens,
    outputTokens,
    cacheHitTokens,
    cacheMissTokens,
    cacheWriteTokens,
    totalPromptTokens,
    totalTokens,
    hitRatePct,
    estimatedCostSavingsPct,
    cost,
  };
}

/**
 * Compute prompt cache hit rate (%) from raw or normalized turn token usage.
 * Backwards-compatible return shape + enriched fields (`cacheMissTokens`, `estimatedCostSavingsPct`, `protocol`).
 */
export function computeCacheHitRate(usage = {}, options = {}) {
  const stats = extractUsageCacheStats(usage, options);
  return {
    hitRatePct: stats.hitRatePct,
    cachedTokens: stats.cacheHitTokens,
    cacheHitTokens: stats.cacheHitTokens,
    cacheMissTokens: stats.cacheMissTokens,
    cacheWriteTokens: stats.cacheWriteTokens,
    totalPromptTokens: stats.totalPromptTokens,
    estimatedCostSavingsPct: stats.estimatedCostSavingsPct,
    protocol: stats.protocol,
  };
}

/* ---------------------------------------------------------------------------
 * PrefixCacheTracker — Byte-Exact LCP Simulator & Prefix-Break Diagnostic Guard
 * ------------------------------------------------------------------------- */

function longestCommonPrefixLength(a, b) {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

function snippetAround(str, offset, radius = 48) {
  const s = String(str ?? "");
  const start = Math.max(0, offset - Math.floor(radius / 2));
  const end = Math.min(s.length, offset + radius);
  return s.slice(start, end);
}

/**
 * Serialize a payload into canonical component streams suitable for exact prefix-match
 * simulation & divergence pinpointing (`system`, `tools[]`, `messages[]`).
 * Strips transient Anthropic `cache_control` markers so rolling checkpoints don't
 * masquerade as content mutations.
 */
export function decomposePayloadForPrefixTracking(payload) {
  const systemText = extractSystemFingerprint(payload);
  const tools = Array.isArray(payload?.tools) ? payload.tools.map((t) => stripCacheControl(t)) : [];
  const rawMessages = Array.isArray(payload?.messages) ? payload.messages : [];
  // For OpenAI payloads where system messages live inside messages[], exclude leading system/developer
  // from the message stream since systemText already captures Zone A system content.
  const messages = rawMessages
    .filter((m) => !(m && (m.role === "system" || m.role === "developer")))
    .map((m) => stripCacheControl(normalizeWireMessage(m)));

  const systemSegment = `SYS:${stableStringify(systemText)}`;
  const toolSegments = tools.map((t, idx) => `TOOL[${idx}]:${stableStringify(t)}`);
  const messageSegments = messages.map((m, idx) => `MSG[${idx}]:${stableStringify(m)}`);

  // Per-message cumulative hashes for O(1) divergence detection across turns
  const perMessagePrefixHashes = [];
  let running = sha256Hex(`${systemSegment}\n${toolSegments.join("\n")}`, 16);
  for (const seg of messageSegments) {
    running = sha256Hex(`${running}|${seg}`, 16);
    perMessagePrefixHashes.push(running);
  }

  const flatSegments = [systemSegment, ...toolSegments, ...messageSegments];
  const serializedStream = flatSegments.join("\n");

  return {
    systemText,
    systemSegment,
    tools,
    toolSegments,
    messages,
    messageSegments,
    perMessagePrefixHashes,
    serializedStream,
    systemHash: sha256Hex(systemSegment, 16),
    toolsHash: sha256Hex(toolSegments.join("\n"), 16),
    staticPrefixHash: computePrefixHash({ system: systemText, tools }),
  };
}

/**
 * Tracks KV-cache prefix stability across all turns of a session, computes deterministic
 * byte-level LCP simulated hit ratio, and emits structured `cache_prefix_break` diagnostics
 * pinpointing the exact breaking field (`system`, `tools[i]`, or `messages[k]`) and byte offset.
 */
export class PrefixCacheTracker {
  /**
   * @param {{
   *   sessionKey?: string,
   *   charsPerToken?: number,
   *   onPrefixBreak?: (diagnostic: object) => void,
   * }} [options]
   */
  constructor(options = {}) {
    this.sessionKey = String(options.sessionKey || "default");
    this.charsPerToken = Math.max(1, Number(options.charsPerToken) || 4);
    this.onPrefixBreak = typeof options.onPrefixBreak === "function" ? options.onPrefixBreak : null;

    this.turnCount = 0;
    this.staticPrefixBusts = 0;
    this.prefixBreaks = 0;
    this.unexpectedPrefixBreaks = 0;
    this.compactionBoundaries = 0;
    this.totalSimulatedHitChars = 0;
    this.totalSimulatedPromptChars = 0;
    this.multiTurnHitRates = [];
    this.diagnostics = [];

    this._prev = null;
    this._expectCompactionBoundary = false;
  }

  /** Signal that the next request follows an intentional compaction boundary (not an unexpected break). */
  markCompactionBoundary() {
    this._expectCompactionBoundary = true;
    this.compactionBoundaries += 1;
  }

  /**
   * Inspect one outgoing provider payload (post-canonicalization).
   * @param {object} payload
   * @param {{ isCompaction?: boolean, isPrefixReusingCompaction?: boolean }} [opts]
   */
  inspectRequest(payload, opts = {}) {
    const cur = decomposePayloadForPrefixTracking(payload);
    this.turnCount += 1;
    const turnIndex = this.turnCount;
    const totalChars = cur.serializedStream.length;
    const isCompactionBoundary = Boolean(opts.isCompaction || this._expectCompactionBoundary);
    this._expectCompactionBoundary = false;

    let staticPrefixStable = true;
    let prefixBreak = false;
    let diagnostic = null;
    let simulatedHitChars = 0;

    if (this._prev) {
      simulatedHitChars = longestCommonPrefixLength(this._prev.serializedStream, cur.serializedStream);
      staticPrefixStable = cur.staticPrefixHash === this._prev.staticPrefixHash;
      if (!staticPrefixStable) {
        this.staticPrefixBusts += 1;
      }

      // Check whether the entire previous serialized stream was preserved as a byte-exact prefix
      const prevLen = this._prev.serializedStream.length;
      const prefixPreserved = simulatedHitChars >= prevLen;
      if (!prefixPreserved) {
        prefixBreak = true;
        this.prefixBreaks += 1;
        diagnostic = this._locateBreak(this._prev, cur, turnIndex, simulatedHitChars, isCompactionBoundary);
        if (!isCompactionBoundary) {
          this.unexpectedPrefixBreaks += 1;
          this.diagnostics.push(diagnostic);
          try {
            this.onPrefixBreak?.(diagnostic);
          } catch {
            /* listener must not throw into request loop */
          }
        }
      }
    }

    const simulatedHitRatio = totalChars > 0 ? simulatedHitChars / totalChars : 0;
    const simulatedHitRatePct = round1(simulatedHitRatio * 100);
    const estimatedHitTokens = Math.floor(simulatedHitChars / this.charsPerToken);
    const estimatedTotalTokens = Math.max(1, Math.ceil(totalChars / this.charsPerToken));

    this.totalSimulatedHitChars += simulatedHitChars;
    this.totalSimulatedPromptChars += totalChars;
    if (turnIndex > 1 && !isCompactionBoundary) {
      this.multiTurnHitRates.push(simulatedHitRatePct);
    }

    // For a prefix-reusing compaction call, DO NOT overwrite `_prev` unless caller wants to;
    // the next real turn after compaction calls markCompactionBoundary().
    if (!opts.isPrefixReusingCompaction) {
      this._prev = cur;
    }

    return {
      turnIndex,
      sessionKey: this.sessionKey,
      staticPrefixHash: cur.staticPrefixHash,
      systemHash: cur.systemHash,
      toolsHash: cur.toolsHash,
      perMessagePrefixHashes: cur.perMessagePrefixHashes,
      staticPrefixStable,
      prefixBreak,
      unexpectedPrefixBreak: prefixBreak && !isCompactionBoundary,
      isCompactionBoundary,
      diagnostic,
      simulatedHitChars,
      totalChars,
      simulatedHitRatio: Number(simulatedHitRatio.toFixed(4)),
      simulatedHitRatePct,
      estimatedHitTokens,
      estimatedTotalTokens,
    };
  }

  _locateBreak(prev, cur, turnIndex, streamByteOffset, isCompactionBoundary) {
    // 1. System prompt break?
    if (prev.systemSegment !== cur.systemSegment) {
      const localOffset = longestCommonPrefixLength(prev.systemSegment, cur.systemSegment);
      return {
        type: "cache_prefix_break",
        sessionKey: this.sessionKey,
        turn: turnIndex,
        field: "system",
        index: null,
        byteOffset: localOffset,
        streamByteOffset,
        reason: "system_prompt_changed",
        intentional: isCompactionBoundary,
        prevSnippet: snippetAround(prev.systemSegment, localOffset),
        nextSnippet: snippetAround(cur.systemSegment, localOffset),
      };
    }

    // 2. Tools catalog break?
    const maxTools = Math.max(prev.toolSegments.length, cur.toolSegments.length);
    for (let i = 0; i < maxTools; i += 1) {
      const a = prev.toolSegments[i] ?? "";
      const b = cur.toolSegments[i] ?? "";
      if (a !== b) {
        const localOffset = longestCommonPrefixLength(a, b);
        const reason = prev.toolSegments.length !== cur.toolSegments.length
          ? "tool_catalog_size_changed"
          : "tool_schema_changed";
        return {
          type: "cache_prefix_break",
          sessionKey: this.sessionKey,
          turn: turnIndex,
          field: `tools[${i}]`,
          index: i,
          byteOffset: localOffset,
          streamByteOffset,
          reason,
          intentional: isCompactionBoundary,
          prevSnippet: snippetAround(a, localOffset),
          nextSnippet: snippetAround(b, localOffset),
        };
      }
    }

    // 3. Historical message break?
    const prevMsgCount = prev.messageSegments.length;
    for (let k = 0; k < prevMsgCount; k += 1) {
      const a = prev.messageSegments[k] ?? "";
      const b = cur.messageSegments[k] ?? "";
      if (a !== b) {
        const localOffset = longestCommonPrefixLength(a, b);
        const reason = k >= cur.messageSegments.length
          ? "history_truncated"
          : "history_message_mutated";
        return {
          type: "cache_prefix_break",
          sessionKey: this.sessionKey,
          turn: turnIndex,
          field: `messages[${k}]`,
          index: k,
          byteOffset: localOffset,
          streamByteOffset,
          reason,
          intentional: isCompactionBoundary,
          prevSnippet: snippetAround(a, localOffset),
          nextSnippet: snippetAround(b, localOffset),
        };
      }
    }

    return {
      type: "cache_prefix_break",
      sessionKey: this.sessionKey,
      turn: turnIndex,
      field: "unknown",
      index: null,
      byteOffset: streamByteOffset,
      streamByteOffset,
      reason: "prefix_changed",
      intentional: isCompactionBoundary,
      prevSnippet: snippetAround(prev.serializedStream, streamByteOffset),
      nextSnippet: snippetAround(cur.serializedStream, streamByteOffset),
    };
  }

  /** Aggregate session-wide prefix stability & simulated KV-cache hit metrics. */
  summary() {
    const turns = this.turnCount;
    const subsequentTurns = Math.max(0, turns - 1);
    const staticStableTurns = Math.max(0, turns - this.staticPrefixBusts);
    const staticPrefixStablePct = turns > 0 ? round1((staticStableTurns / turns) * 100) : 100;
    const avgMultiTurnHitRatePct = this.multiTurnHitRates.length > 0
      ? round1(this.multiTurnHitRates.reduce((s, v) => s + v, 0) / this.multiTurnHitRates.length)
      : 0;
    const cumulativeHitRatePct = this.totalSimulatedPromptChars > 0
      ? round1((this.totalSimulatedHitChars / this.totalSimulatedPromptChars) * 100)
      : 0;

    return {
      sessionKey: this.sessionKey,
      turns,
      subsequentTurns,
      staticPrefixStable: this.staticPrefixBusts === 0,
      staticPrefixStablePct,
      staticPrefixBusts: this.staticPrefixBusts,
      prefixBreaks: this.prefixBreaks,
      unexpectedPrefixBreaks: this.unexpectedPrefixBreaks,
      compactionBoundaries: this.compactionBoundaries,
      avgMultiTurnHitRatePct,
      cumulativeHitRatePct,
      totalSimulatedHitTokens: Math.floor(this.totalSimulatedHitChars / this.charsPerToken),
      totalSimulatedPromptTokens: Math.ceil(this.totalSimulatedPromptChars / this.charsPerToken),
      diagnostics: [...this.diagnostics],
    };
  }
}

/* ---------------------------------------------------------------------------
 * Tier-2 PrefixReusingCompactor (`dsh-compaction-basic` + Claude Code `DkK`)
 * ------------------------------------------------------------------------- */

const DEFAULT_COMPACTION_PROMPT = [
  "<compaction-request>",
  "Summarize the conversation above into a concise, high-signal continuation checkpoint so work can resume seamlessly.",
  "Include:",
  "1. Primary goal and current progress.",
  "2. Key architectural decisions, constraints, and verified facts.",
  "3. Exact file paths read/modified and pending edits or tests.",
  "4. Immediate next steps.",
  "Do NOT call any tools. Respond only with the structured summary.",
  "</compaction-request>",
].join("\n");

/**
 * Tier-2 Cache-Prefix-Reusing Compactor.
 *
 * When compaction triggers, replays the EXACT prior frozen `system` + canonical `tools[]`
 * + conversation `messages[]` prefix with only a trailing compaction instruction appended
 * at the tail so the summarization prefill itself hits the warm KV cache!
 *
 * Includes Claude Code / DSH safety breakers:
 * - Circuit breaker: skips auto-compaction after `maxFailures` (default 3) consecutive failures.
 * - Rapid-refill guard: trips if compaction re-triggers within `rapidRefillWindowTurns` (default 3)
 *   `maxRapidRefills` (default 3) times consecutively.
 */
export class PrefixReusingCompactor {
  /**
   * @param {{
   *   maxFailures?: number,
   *   rapidRefillWindowTurns?: number,
   *   maxRapidRefills?: number,
   * }} [options]
   */
  constructor(options = {}) {
    this.maxFailures = Math.max(1, Number(options.maxFailures ?? 3));
    this.rapidRefillWindowTurns = Math.max(1, Number(options.rapidRefillWindowTurns ?? 3));
    this.maxRapidRefills = Math.max(1, Number(options.maxRapidRefills ?? 3));

    this.consecutiveFailures = 0;
    this.consecutiveRapidRefills = 0;
    this.lastCompactTurn = -Infinity;
    this.compactionCount = 0;
    this.circuitBreakerTripped = false;
    this.rapidRefillBreakerTripped = false;
  }

  /**
   * Check whether auto-compaction is permitted at `turnIndex`.
   * @param {{ turnIndex?: number, manual?: boolean }} [opts]
   */
  canCompact({ turnIndex = 0, manual = false } = {}) {
    if (manual) return { allowed: true, reason: "manual" };
    if (this.circuitBreakerTripped || this.consecutiveFailures >= this.maxFailures) {
      this.circuitBreakerTripped = true;
      return { allowed: false, reason: "circuit_breaker_tripped" };
    }
    if (this.rapidRefillBreakerTripped) {
      return { allowed: false, reason: "rapid_refill_breaker_tripped" };
    }
    if (Number.isFinite(this.lastCompactTurn) && (turnIndex - this.lastCompactTurn) < this.rapidRefillWindowTurns) {
      if (this.consecutiveRapidRefills + 1 >= this.maxRapidRefills) {
        this.consecutiveRapidRefills += 1;
        this.rapidRefillBreakerTripped = true;
        return { allowed: false, reason: "rapid_refill_breaker_tripped" };
      }
    }
    return { allowed: true, reason: "ok" };
  }

  /**
   * Build a 1-turn summarization payload that replays `priorPayload`'s exact frozen
   * `system` + `tools[]` + `messages[]` prefix and appends ONLY the compaction prompt
   * at the tail so the summarization prefill hits the warm KV cache.
   */
  buildCompactionRequest(priorPayload, { customInstructions = "", maxTokens = null } = {}) {
    if (!priorPayload || typeof priorPayload !== "object") {
      throw new Error("buildCompactionRequest requires a valid priorPayload");
    }
    const priorMessages = Array.isArray(priorPayload.messages) ? priorPayload.messages : [];
    const instruction = customInstructions && String(customInstructions).trim()
      ? `${DEFAULT_COMPACTION_PROMPT}\n\nAdditional Instructions:\n${String(customInstructions).trim()}`
      : DEFAULT_COMPACTION_PROMPT;

    const next = {
      ...priorPayload,
      // Keep exact system, canonical tools, and prompt_cache_key from priorPayload!
      messages: [
        ...priorMessages,
        { role: "user", content: instruction },
      ],
    };
    if (Number.isFinite(maxTokens) && maxTokens > 0) {
      next.max_tokens = Number(maxTokens);
    }
    return next;
  }

  recordSuccess({ turnIndex = 0 } = {}) {
    if (Number.isFinite(this.lastCompactTurn) && (turnIndex - this.lastCompactTurn) < this.rapidRefillWindowTurns) {
      this.consecutiveRapidRefills += 1;
      if (this.consecutiveRapidRefills >= this.maxRapidRefills) {
        this.rapidRefillBreakerTripped = true;
      }
    } else {
      this.consecutiveRapidRefills = 0;
    }
    this.consecutiveFailures = 0;
    this.lastCompactTurn = turnIndex;
    this.compactionCount += 1;
  }

  recordFailure() {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.maxFailures) {
      this.circuitBreakerTripped = true;
    }
  }

  resetBreakers() {
    this.consecutiveFailures = 0;
    this.consecutiveRapidRefills = 0;
    this.circuitBreakerTripped = false;
    this.rapidRefillBreakerTripped = false;
  }

  /**
   * Build post-compaction continuation messages while preserving the exact Zone A system message.
   */
  buildContinuationMessages({ systemMessage = null, summaryText = "", preservedTail = [], activeDirective = null } = {}) {
    const out = [];
    if (systemMessage) out.push(systemMessage);
    const body = [
      `# Compacted Session Checkpoint #${this.compactionCount + 1}`,
      activeDirective ? `## Active Directive\n${String(activeDirective).trim()}` : "",
      `## Summary\n${String(summaryText || "").trim()}`,
      "Continue from this checkpoint without repeating already-completed work.",
    ].filter(Boolean).join("\n\n");
    out.push({ role: "user", content: body });
    if (Array.isArray(preservedTail) && preservedTail.length > 0) {
      out.push(...preservedTail);
    }
    return out;
  }
}

/* ---------------------------------------------------------------------------
 * Request Optimizer & pi Extension Factory
 * ------------------------------------------------------------------------- */

/**
 * Pure request-payload optimizer invoked from pi's `before_provider_request`.
 *
 * @param {object} payload
 * @param {{
 *   sessionKey?: string,
 *   modelId?: string,
 *   retention?: "none"|"short"|"long",
 *   supportsLongTtl?: boolean,
 *   prevPrefixHash?: string|null,
 *   prevSystemHash?: string|null,
 *   prevToolsHash?: string|null,
 *   frozenTools?: object[]|null,
 *   normalizeMessages?: boolean,
 *   tracker?: PrefixCacheTracker|null,
 * }} [opts]
 */
export function optimizeProviderPayload(payload, opts = {}) {
  if (!payload || typeof payload !== "object") {
    return {
      payload,
      prefixHash: null,
      systemHash: null,
      toolsHash: null,
      prefixStable: true,
      cacheBustReason: null,
      protocol: "unknown",
      prefixBreak: false,
      diagnostic: null,
      simulatedHitRatePct: 0,
    };
  }

  const retention = opts.retention || process.env.FUSION_CACHE_RETENTION || process.env.PI_CACHE_RETENTION || "long";
  let next = { ...payload };

  // Assembly Line 2: Canonicalize wire tool declarations for byte-stable prefix.
  // If a frozen tool catalog is supplied (mode-stable session), keep it byte-identical.
  if (Array.isArray(opts.frozenTools) && opts.frozenTools.length > 0 && Array.isArray(next.tools)) {
    next.tools = opts.frozenTools;
  } else if (Array.isArray(next.tools) && next.tools.length > 0) {
    next.tools = canonicalizeTools(next.tools);
  }

  // Wire parity: preserve DeepSeek `reasoning_content` & canonicalize JSON tool call arguments
  if (opts.normalizeMessages !== false && Array.isArray(next.messages) && next.messages.length > 0) {
    next.messages = normalizeWireMessages(next.messages, { preserveReasoning: true });
  }

  const systemText = extractSystemFingerprint(next);
  const systemHash = computePrefixHash({ system: systemText, tools: [] });
  const toolsHash = computePrefixHash({ system: "", tools: next.tools || [] });
  const prefixHash = computePrefixHash({ system: systemText, tools: next.tools || [] });

  let prefixStable = true;
  let cacheBustReason = null;
  if (opts.prevPrefixHash && opts.prevPrefixHash !== prefixHash) {
    prefixStable = false;
    const reasons = [];
    if (opts.prevSystemHash && opts.prevSystemHash !== systemHash) reasons.push("system_prompt_changed");
    if (opts.prevToolsHash && opts.prevToolsHash !== toolsHash) reasons.push("tool_schema_changed");
    cacheBustReason = reasons.length ? reasons.join("+") : "prefix_changed";
  }

  const anthropic = isAnthropicPayload(next);
  const protocol = anthropic ? "anthropic" : "openai";

  if (retention !== "none") {
    if (anthropic) {
      next = applyAnthropicCacheBreakpoints(next, {
        retention,
        supportsLongTtl: Boolean(opts.supportsLongTtl),
      });
    } else if (!next.prompt_cache_key && Array.isArray(next.messages)) {
      const modelId = String(opts.modelId || next.model || "");
      next.prompt_cache_key = buildStablePromptCacheKey({
        sessionKey: opts.sessionKey || "default",
        modelId,
        prefixHash,
      });
    }
  }

  let trackResult = null;
  if (opts.tracker && typeof opts.tracker.inspectRequest === "function") {
    trackResult = opts.tracker.inspectRequest(next);
  }

  return {
    payload: next,
    prefixHash,
    systemHash,
    toolsHash,
    prefixStable,
    cacheBustReason,
    protocol,
    prefixBreak: trackResult ? trackResult.prefixBreak : !prefixStable,
    unexpectedPrefixBreak: trackResult ? trackResult.unexpectedPrefixBreak : !prefixStable,
    diagnostic: trackResult?.diagnostic || null,
    simulatedHitRatePct: trackResult ? trackResult.simulatedHitRatePct : 0,
    simulatedHitRatio: trackResult ? trackResult.simulatedHitRatio : 0,
  };
}

/**
 * Assembly Line 1: Strictly static room/role appendix for `appendSystemPrompt`.
 * Intentionally excludes volatile runtime facts (files list, mutable topic,
 * live member roster, timestamps) which belong in per-turn user messages so
 * the system prompt prefix never changes across turns.
 */
export function buildStableRoomAppendix({ roomId = null, roomTitle = "", readOnly = false } = {}) {
  const lines = [];
  if (roomId) {
    lines.push("# 当前群聊（静态标识）");
    lines.push(`- 房间：${roomTitle ? `${roomTitle}（room_id: ${roomId}）` : roomId}`);
    lines.push("- 群内动态事实（成员、议题、群文件清单、任务分派）均在每轮消息中增量提供，请以最新一轮为准。");
    lines.push("- 你的回复会作为一条群消息发给所有人，不要输出元信息（如「好的，我这就……」）。");
  } else {
    lines.push("# 当前会话（1v1 高效直连）");
    lines.push("- 这是 1v1 私聊直连工作台，跳过群聊调度，直接面向用户高效交付结果。");
    lines.push("- 项目目录与分支变更会在用户消息中增量提示；所有文件与终端操作默认在当前项目目录执行。");
  }
  if (readOnly) {
    lines.push("- 你是只读成员：不要尝试写文件或执行变更类命令。");
  }
  return lines.join("\n");
}

/**
 * Create the pi inline extension that enforces dsh + Hermes + OpenCode cache discipline
 * on every outgoing provider request and tracks compaction boundaries.
 *
 * @param {{
 *   sessionKey?: string,
 *   modelId?: string,
 *   retention?: "none"|"short"|"long",
 *   supportsLongTtl?: boolean,
 *   freezeToolCatalog?: boolean,
 *   tracker?: PrefixCacheTracker,
 *   compactor?: PrefixReusingCompactor,
 *   onMetrics?: (info: object) => void,
 *   onPrefixBreak?: (diagnostic: object) => void,
 * }} [options]
 */
export function createCacheOptimizerExtension(options = {}) {
  const tracker = options.tracker || new PrefixCacheTracker({
    sessionKey: options.sessionKey || "default",
    onPrefixBreak: options.onPrefixBreak,
  });
  const compactor = options.compactor || new PrefixReusingCompactor();

  let prevPrefixHash = null;
  let prevSystemHash = null;
  let prevToolsHash = null;
  let frozenTools = null;
  let requestCount = 0;
  let stableCount = 0;
  let bustCount = 0;

  return (pi) => {
    pi.on("session_before_compact", async (event) => {
      const gate = compactor.canCompact({
        turnIndex: requestCount,
        manual: event?.reason === "manual",
      });
      if (!gate.allowed) {
        log.warn(`[cache-compact] skipped session=${options.sessionKey || "default"} reason=${gate.reason}`);
        return { cancel: true };
      }
      tracker.markCompactionBoundary();
      compactor.recordSuccess({ turnIndex: requestCount });
      return undefined;
    });

    pi.on("before_provider_request", async (event) => {
      if (!event?.payload || typeof event.payload !== "object") return undefined;

      // Freeze tool catalog on Request 1 when freezeToolCatalog is enabled
      if (options.freezeToolCatalog && !frozenTools && Array.isArray(event.payload.tools) && event.payload.tools.length > 0) {
        frozenTools = canonicalizeTools(event.payload.tools);
      }

      const result = optimizeProviderPayload(event.payload, {
        sessionKey: options.sessionKey,
        modelId: options.modelId,
        retention: options.retention,
        supportsLongTtl: options.supportsLongTtl,
        prevPrefixHash,
        prevSystemHash,
        prevToolsHash,
        frozenTools: options.freezeToolCatalog ? frozenTools : null,
        tracker,
      });

      requestCount += 1;
      const isSubsequent = prevPrefixHash !== null;
      if (!isSubsequent || result.prefixStable) {
        stableCount += 1;
      } else {
        bustCount += 1;
        log.warn(
          `[cache-bust] session=${options.sessionKey || "default"} reason=${result.cacheBustReason} prev=${prevPrefixHash} next=${result.prefixHash}`,
        );
      }

      if (result.unexpectedPrefixBreak && result.diagnostic) {
        log.warn(
          `[cache-prefix-break] session=${options.sessionKey || "default"} field=${result.diagnostic.field} offset=${result.diagnostic.byteOffset} reason=${result.diagnostic.reason}`,
        );
      }

      prevPrefixHash = result.prefixHash;
      prevSystemHash = result.systemHash;
      prevToolsHash = result.toolsHash;

      const summary = tracker.summary();
      try {
        options.onMetrics?.({
          sessionKey: options.sessionKey || "default",
          prefixHash: result.prefixHash,
          prefixStable: !isSubsequent || result.prefixStable,
          staticPrefixStable: summary.staticPrefixStable,
          prefixBreak: result.unexpectedPrefixBreak,
          cachePrefixBreak: result.diagnostic,
          cacheBustReason: result.cacheBustReason,
          simulatedHitRatePct: result.simulatedHitRatePct,
          cumulativeSimulatedHitRatePct: summary.cumulativeHitRatePct,
          protocol: result.protocol,
          requestCount,
          stableCount,
          bustCount,
          prefixBreaks: summary.unexpectedPrefixBreaks,
        });
      } catch {
        /* telemetry listener must never break model requests */
      }

      return result.payload;
    });
  };
}

export default createCacheOptimizerExtension;
