import { isOpenCodeProvider } from "./provider_config.js";

export function acceptableModelId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\x00-\x20\x7f]/.test(value);
}

// Explicit user opt-in only: this makes a small completion and may be billed.
export async function verifyProviderCompletion(connection, model, fetchImpl = fetch, { modelApi } = {}) {
  const failure = (message) => ({ ok: false, model, message });
  if (!acceptableModelId(model)) return failure("请输入有效的模型 ID。");
  if (!connection.apiKey && !connection.loopback) return failure("请先设置该服务商的 API Key。");
  try {
    const responses = isOpenCodeProvider(connection.provider) && modelApi === "openai-responses";
    const limit = ["openai", "groq"].includes(connection.provider) ? { max_completion_tokens: 32 } : { max_tokens: 32 };
    const res = await fetchImpl(connection.gatewayUrl + (responses ? "/responses" : "/chat/completions"), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        "Content-Type": "application/json",
        ...(connection.apiKey ? { Authorization: "Bearer " + connection.apiKey } : {}),
      },
      body: JSON.stringify(responses
        ? { model, input: "Reply with OK.", stream: false, max_output_tokens: 32 }
        : { model, messages: [{ role: "user", content: "Reply with OK." }], stream: false, ...limit }),
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) return failure("验证未通过：请检查密钥权限或账号权限。");
      if (res.status === 429) return failure("验证未通过：达到服务限额或请求过于频繁。");
      if (res.status === 404 || res.status === 400) return failure("验证未通过：该模型或接口不支持这次对话请求。");
      return failure("验证未通过：服务返回 HTTP " + res.status + "。");
    }
    const body = await res.json();
    const success = responses
      ? body?.object === "response" && body.status === "completed" && body.output?.some((item) => item.type === "message" && item.role === "assistant")
      : body?.choices?.some((choice) => choice?.message?.role === "assistant");
    if (!success) {
      return failure("服务未返回有效的 应答。");
    }
    return { ok: true, model, message: "该模型已通过一次实际对话请求。" };
  } catch {
    return failure("验证未通过：服务不可达、发生重定向或请求超时。");
  }
}
