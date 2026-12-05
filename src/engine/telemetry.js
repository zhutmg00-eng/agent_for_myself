/**
 * Compute fine-grained turn execution telemetry: TTFT, pure generation TPS,
 * total turn duration, and exact provider-aware KV-cache token accounting
 * (DeepSeek native, OpenAI/Magpie/OpenRouter, Anthropic, and pi-normalized).
 */
import { extractUsageCacheStats } from "./cache_optimizer.js";

/**
 * @param {{
 *   startedAt: number,
 *   firstTokenAt: number|null,
 *   endedAt?: number,
 *   usage?: object,
 *   hitPriceRatio?: number,
 * }} params
 */
export function computeTurnTelemetry({ startedAt, firstTokenAt, endedAt = Date.now(), usage = {}, hitPriceRatio } = {}) {
  const totalMs = Math.max(0, endedAt - startedAt);
  const ttftMs = firstTokenAt !== null && Number.isFinite(firstTokenAt)
    ? Math.max(0, firstTokenAt - startedAt)
    : totalMs;
  const genMs = Math.max(0, totalMs - ttftMs);

  const stats = extractUsageCacheStats(usage, hitPriceRatio !== undefined ? { hitPriceRatio } : {});
  const outputTokens = stats.outputTokens;
  const inputTokens = stats.inputTokens;
  const cacheRead = stats.cacheHitTokens;
  const cacheMiss = stats.cacheMissTokens;
  const cacheWrite = stats.cacheWriteTokens;

  // Pure Generation TPS: tokens emitted per second during active generation
  const genSec = genMs / 1000;
  const tps = genSec > 0 && outputTokens > 0 ? Number((outputTokens / genSec).toFixed(1)) : 0;

  // End-to-end TPS: tokens emitted per total turn second
  const totalSec = totalMs / 1000;
  const e2eTps = totalSec > 0 && outputTokens > 0 ? Number((outputTokens / totalSec).toFixed(1)) : 0;

  return {
    ttft_ms: ttftMs,
    gen_ms: genMs,
    total_ms: totalMs,
    tps,
    e2e_tps: e2eTps,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read: cacheRead,
    cache_read_tokens: cacheRead,
    cache_hit_tokens: cacheRead,
    cache_miss_tokens: cacheMiss,
    cache_write: cacheWrite,
    cache_write_tokens: cacheWrite,
    total_prompt_tokens: stats.totalPromptTokens,
    cache_hit_rate: stats.hitRatePct,
    estimated_cost_savings_pct: stats.estimatedCostSavingsPct,
    usage_protocol: stats.protocol,
  };
}
