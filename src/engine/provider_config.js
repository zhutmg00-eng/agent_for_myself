import { GATEWAY_URL } from "../config.js";

export const PROVIDER_ENDPOINTS = Object.freeze({
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com/v1",
  glm: "https://open.bigmodel.cn/api/paas/v4",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  opencode: "https://opencode.ai/inference/openai/v1",
  "opencode-go": "https://opencode.ai/inference/go/openai/v1",
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  mistral: "https://api.mistral.ai/v1",
  kimi: "https://api.moonshot.cn/v1",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  siliconflow: "https://api.siliconflow.cn/v1",
  xai: "https://api.x.ai/v1",
  "z-ai": "https://api.z.ai/api/paas/v4",
  ollama: "http://127.0.0.1:11434/v1",
  lmstudio: "http://127.0.0.1:1234/v1",
});
const localProviders = new Set(["ollama", "lmstudio"]);
const hosts = {
  glm: ["open.bigmodel.cn", "api.z.ai"],
  kimi: ["api.moonshot.cn", "api.moonshot.ai"],
  qwen: ["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"],
  xai: ["api.x.ai", "us.api.x.ai"],
};
const inferHosts = Object.entries(PROVIDER_ENDPOINTS)
  .filter(([name]) => !localProviders.has(name)).sort(([a],[b]) => Number(b === "z-ai") - Number(a === "z-ai"));
const opencodePaths = {
  opencode: "/inference/v1/models",
  "opencode-go": "/inference/go/v1/models",
};

export function isLoopbackUrl(parsed) {
  try {
    const host = (parsed instanceof URL ? parsed : new URL(parsed)).hostname;
    return host === "localhost" || host === "[::1]" || /^127\.(?:\d+\.){2}\d+$/.test(host);
  } catch { return false; }
}
export function isOpenCodeProvider(provider) { return Object.hasOwn(opencodePaths, provider); }
export function providerCatalogUrl(connection) {
  return isOpenCodeProvider(connection.provider)
    ? "https://opencode.ai" + opencodePaths[connection.provider]
    : connection.gatewayUrl + "/models";
}

// Keep the existing loopback gateway optimization without leaking OpenAI-only fields to other vendors.
export function supportsPromptCacheKey(baseUrl, provider) {
  try {
    const endpoint = new URL(baseUrl);
    return endpoint.origin === "https://api.openai.com" ||
      (isLoopbackUrl(endpoint) && (provider ? ["custom", "magpie", "gateway"].includes(provider)
        : ![new URL(PROVIDER_ENDPOINTS.ollama).port, new URL(PROVIDER_ENDPOINTS.lmstudio).port].includes(endpoint.port)));
  } catch { return false; }
}

function matchesHost(id, host) {
  if (id === "qwen" && /^[a-z0-9-]+\.(?:us-east-1|ap-southeast-1|cn-beijing)\.maas\.aliyuncs\.com$/.test(host)) return true;
  return (hosts[id] ?? [new URL(PROVIDER_ENDPOINTS[id]).hostname]).includes(host);
}

/** Settings are trusted only after URL validation; never include input in an error. */
export function normalizeProviderSettings({ provider, gatewayUrl, url, apiKey } = {}) {
  let id = String(provider || "").trim().toLowerCase();
  if (id === "zai" || id === "z.ai") id = "z-ai";
  if (id === "bigmodel" || id === "zhipu") id = "glm";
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
  let p = endpoint.pathname.replace(/\/+$/, "").replace(/\/(?:chat\/completions|models|responses)$/, "");
  if (!id && endpoint.hostname === "opencode.ai") id = p === "/inference/go" || p.startsWith("/inference/go/") ? "opencode-go" : "opencode";
  id ||= inferHosts.find(([name]) => matchesHost(name, endpoint.hostname))?.[0] || "custom";
  if (id !== "custom" && (localProviders.has(id) ? !loopback : !matchesHost(id, endpoint.hostname) || endpoint.port)) {
    throw new Error("API base URL does not match the selected provider; choose Custom for a different endpoint");
  }
  if (!p && id !== "custom") p = new URL(PROVIDER_ENDPOINTS[id]).pathname;
  if (id === "gemini" && p === "/v1beta") p += "/openai";
  if (isOpenCodeProvider(id)) {
    const official = new URL(PROVIDER_ENDPOINTS[id]);
    const root = official.pathname.replace(/\/openai\/v1$/, "");
    if ([root, root + "/v1"].includes(p)) p = official.pathname;
    if (p !== official.pathname) throw new Error("OpenCode base URL does not match the selected Models or Go endpoint");
  }
  if (/[%\\]/.test(p)) throw new Error("Invalid API base URL path");
  const secret = String(apiKey || "").trim();
  if (secret && !/^[\x21-\x7e]+$/.test(secret)) throw new Error("Invalid API key format");
  const normalized = endpoint.origin + p;
  if (secret.length >= 8 && normalized.includes(secret)) throw new Error("Do not include the API key in the base URL");
  return { provider: id, gatewayUrl: normalized, apiKey: secret, loopback };
}
