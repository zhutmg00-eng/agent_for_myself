// Observe the upstream usage frame before Pi fills omitted counters with zero.
export function openAiUsageFromStream(event) {
  if (event?.api !== "openai-completions" || typeof event?.model !== "string") return null;
  const usage = event.data?.usage;
  if (!usage || typeof usage !== "object" || !Number.isFinite(usage.prompt_tokens) || usage.prompt_tokens <= 0) return null;
  const numbers = (source, keys) => Object.fromEntries(keys
    .filter((key) => Number.isFinite(source?.[key]) && source[key] >= 0)
    .map((key) => [key, source[key]]));
  return {
    model: event.model,
    usage: {
      ...numbers(usage, ["prompt_tokens", "completion_tokens", "total_tokens", "prompt_cache_hit_tokens",
        "prompt_cache_miss_tokens", "cached_tokens", "cache_read_tokens", "cache_write_tokens"]),
      prompt_tokens_details: numbers(usage.prompt_tokens_details, ["cached_tokens", "cache_write_tokens"]),
    },
  };
}
