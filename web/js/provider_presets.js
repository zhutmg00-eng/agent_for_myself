export const PROVIDER_PRESETS = Object.freeze({
  openai: ["OpenAI", "https://api.openai.com/v1", "direct"],
  deepseek: ["DeepSeek", "https://api.deepseek.com/v1", "direct"],
  glm: ["智谱 GLM（中国）", "https://open.bigmodel.cn/api/paas/v4", "direct"],
  "z-ai": ["Z.ai（国际）", "https://api.z.ai/api/paas/v4", "direct"],
  gemini: ["Google Gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "direct"],
  groq: ["Groq", "https://api.groq.com/openai/v1", "direct"],
  mistral: ["Mistral", "https://api.mistral.ai/v1", "direct"],
  kimi: ["月之暗面 Kimi", "https://api.moonshot.cn/v1", "direct"],
  qwen: ["阿里云百炼 / 通义千问", "https://dashscope.aliyuncs.com/compatible-mode/v1", "direct"],
  siliconflow: ["硅基流动 SiliconFlow", "https://api.siliconflow.cn/v1", "direct"],
  xai: ["xAI Grok", "https://api.x.ai/v1", "direct"],
  opencode: ["OpenCode Models（原 Zen）", "https://opencode.ai/inference/openai/v1", "gateway"],
  "opencode-go": ["OpenCode Go", "https://opencode.ai/inference/go/openai/v1", "gateway"],
  openrouter: ["OpenRouter", "https://openrouter.ai/api/v1", "gateway"],
  ollama: ["Ollama", "http://127.0.0.1:11434/v1", "local"],
  lmstudio: ["LM Studio", "http://127.0.0.1:1234/v1", "local"],
  custom: ["自定义兼容服务", "", "custom"],
});

export const PROVIDER_GROUPS = {
  direct: "云端 API",
  gateway: "模型聚合与订阅",
  local: "本机模型",
  custom: "其他",
};

export function providerKind(id) {
  return Object.hasOwn(PROVIDER_PRESETS, id) ? PROVIDER_PRESETS[id][2] : "custom";
}

export function editableProviderUrl(id) {
  return ["local", "custom"].includes(providerKind(id));
}
