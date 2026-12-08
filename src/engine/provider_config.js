import { GATEWAY_URL } from "../config.js";

export const PROVIDER_ENDPOINTS = Object.freeze({
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com/v1",
  glm: "https://open.bigmodel.cn/api/paas/v4",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
});
const allowedHosts = {
  openai: ["api.openai.com"],
  deepseek: ["api.deepseek.com"],
  glm: ["open.bigmodel.cn", "api.z.ai"],
  gemini: ["generativelanguage.googleapis.com"],
};

export function isLoopbackUrl(parsed) {
  try {
    const host = (parsed instanceof URL ? parsed : new URL(parsed)).hostname;
    return host === "localhost" || host === "[::1]" || /^127\.(?:\d+\.){2}\d+$/.test(host);
  } catch { return false; }
}

// Keep the existing loopback gateway optimization without leaking OpenAI-only fields to other vendors.
export function supportsPromptCacheKey(baseUrl) {
  try {
    const endpoint = new URL(baseUrl);
    return isLoopbackUrl(endpoint) || endpoint.origin === "https://api.openai.com";
  } catch { return false; }
}

/** Settings are trusted only after URL validation; never include input in an error. */
export function normalizeProviderSettings({ provider, gatewayUrl, url, apiKey } = {}) {
  let id = String(provider || "").trim().toLowerCase();
  if (id === "zai" || id === "z.ai" || id === "bigmodel" || id === "zhipu") id = "glm";
  if (id === "magpie" || id === "gateway" || id === "openai-compatible") id = "custom";
  if (id && id !== "custom" && !Object.hasOwn(PROVIDER_ENDPOINTS, id)) throw new Error("Unsupported API provider");
  const input = String(gatewayUrl || url || PROVIDER_ENDPOINTS[id] || GATEWAY_URL).trim();
  let endpoint;
  try { endpoint = new URL(input); } catch { throw new Error("Invalid API base URL"); }
  const loopback = isLoopbackUrl(endpoint);
  if (!["https:", "http:"].includes(endpoint.protocol) ||
      (!loopback && endpoint.protocol !== "https:") ||
      endpoint.username || endpoint.password || input.includes("?") || input.includes("#")) {
    throw new Error("API base URL requires HTTPS (except localhost) and cannot contain credentials, a query, or a fragment");
  }
  id ||= Object.keys(allowedHosts).find((name) => allowedHosts[name].includes(endpoint.hostname)) || "custom";
  if (id !== "custom" && (!allowedHosts[id].includes(endpoint.hostname) || endpoint.port)) {
    throw new Error("API base URL does not match the selected provider; choose Custom for a different endpoint");
  }
  let p = endpoint.pathname.replace(/\/+$/, "").replace(/\/(?:chat\/completions|models)$/, "");
  if (!p && id !== "custom") p = new URL(PROVIDER_ENDPOINTS[id]).pathname;
  if (id === "gemini" && p === "/v1beta") p += "/openai";
  if (/[%\\]/.test(p)) throw new Error("Invalid API base URL path");
  const secret = String(apiKey || "").trim();
  if (secret && !/^[\x21-\x7e]+$/.test(secret)) throw new Error("Invalid API key format");
  const normalized = endpoint.origin + p;
  if (secret.length >= 8 && normalized.includes(secret)) throw new Error("Do not include the API key in the base URL");
  return { provider: id, gatewayUrl: normalized, apiKey: secret, loopback };
}
