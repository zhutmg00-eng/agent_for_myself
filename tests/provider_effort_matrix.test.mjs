import "./_helpers/env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { BotRunner } from "../src/engine/bot.js";
import { ChiefRunner } from "../src/engine/chief.js";
import { createEngine } from "../src/engine/runtime.js";
import { PROVIDER_ENDPOINTS } from "../src/engine/provider_config.js";

function sseChatCompletion(modelId, text = "OK") {
  const chunk = { id: "chatcmpl-matrix", object: "chat.completion.chunk", created: 0, model: modelId };
  const frame = (delta, finish_reason) => "data: " + JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
  return new Response(
    frame({ role: "assistant", content: text }, null) + frame({}, "stop") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

function sseResponsesCompletion(modelId, text = "OK") {
  const output = {
    id: "msg_matrix",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const response = {
    id: "resp_matrix",
    object: "response",
    model: modelId,
    status: "completed",
    output: [output],
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const ev = (type, fields) => "data: " + JSON.stringify({ type, ...fields }) + "\n\n";
  return new Response(
    ev("response.created", { response: { ...response, status: "in_progress", output: [] } })
      + ev("response.output_item.added", { item: { ...output, content: [] }, output_index: 0 })
      + ev("response.content_part.added", { item_id: output.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } })
      + ev("response.output_text.delta", { item_id: output.id, output_index: 0, content_index: 0, delta: text })
      + ev("response.output_item.done", { item: output, output_index: 0 })
      + ev("response.completed", { response }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function sseAnthropicCompletion(modelId, text = "OK") {
  const ev = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  return new Response(
    ev("message_start", {
      type: "message_start",
      message: { id: "msg_anth", type: "message", role: "assistant", model: modelId, content: [], usage: { input_tokens: 1, output_tokens: 1 } },
    })
      + ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
      + ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })
      + ev("content_block_stop", { type: "content_block_stop", index: 0 })
      + ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })
      + ev("message_stop", { type: "message_stop" }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function withMockFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test("OpenAI reasoning model serializes reasoning_effort, enforces strict unsupported level, clamps delegated effort, and sends default cleanly", async () => {
  const modelId = "gpt-5";
  const engine = await createEngine({
    provider: "openai",
    apiKey: "test-openai-key",
    defaultModel: modelId,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: modelId }, { id: "gpt-4o-mini" }] }) }),
  });
  const requests = [];
  const runner = new BotRunner({ bot: { id: "oa_reason", model: modelId, thinking_level: "off" }, engine, tools: [], readOnly: true });
  const plain = new BotRunner({ bot: { id: "oa_plain", model: "gpt-4o-mini", thinking_level: "off" }, engine, tools: [], readOnly: true });
  try {
    await withMockFetch(async (target, options) => {
      assert.equal(new URL(String(target)).origin, "https://api.openai.com");
      const body = JSON.parse(options.body);
      requests.push(body);
      return sseChatCompletion(body.model);
    }, async () => {
      for (const level of ["low", "medium", "high", undefined]) {
        const res = await runner.run({ prompt: "Say OK", thinkingLevel: level, strictThinkingLevel: level !== undefined });
        assert.equal(res.error, undefined);
        assert.equal(res.text, "OK");
      }
      assert.deepEqual(requests.map((r) => r.reasoning_effort), ["low", "medium", "high", undefined]);

      // Unsupported level on OpenAI catalog ("max" -> limited to available ceiling): strict rejects without HTTP call, delegated clamps cleanly.
      const beforeCount = requests.length;
      const strictMax = await runner.run({ prompt: "Strict max", thinkingLevel: "max", strictThinkingLevel: true });
      const available = runner.session.getAvailableThinkingLevels();
      if (!available.includes("max")) {
        assert.match(strictMax.error || "", /当前模型不支持所选思考强度/);
        assert.match(strictMax.error || "", /默认/);
        assert.equal(requests.length, beforeCount, "strict rejection does not issue HTTP call");
        assert.equal(runner.session.thinkingLevel, "off", "restored after strict rejection");

        const delegatedMax = await runner.run({ prompt: "Delegated max", thinkingLevel: "max", strictThinkingLevel: false });
        assert.equal(delegatedMax.error, undefined);
        assert.equal(delegatedMax.task_effort?.status, "limited");
        assert.equal(requests.length, beforeCount + 1);
      }

      // Non-reasoning model: explicit "high" fails strictly; "off" and default succeed.
      const beforePlain = requests.length;
      const plainStrict = await plain.run({ prompt: "No reasoning", thinkingLevel: "high", strictThinkingLevel: true });
      assert.match(plainStrict.error || "", /当前模型不支持所选思考强度/);
      assert.match(plainStrict.error || "", /默认/);
      assert.equal(requests.length, beforePlain);

      const plainDefault = await plain.run({ prompt: "Plain default" });
      assert.equal(plainDefault.error, undefined);
      assert.equal(requests.at(-1).reasoning_effort, undefined);
    });
  } finally {
    await runner.dispose();
    await plain.dispose();
  }
});

test("OpenRouter and Groq serialize provider-specific reasoning payloads and restore defaults", async () => {
  const cases = [
    {
      provider: "openrouter",
      origin: "https://openrouter.ai",
      modelId: "openai/o3",
      extract: (body) => ({ reasoning: body.reasoning, effort: body.reasoning_effort }),
      expected: [
        { reasoning: { effort: "low" }, effort: undefined },
        { reasoning: { effort: "high" }, effort: undefined },
        { reasoning: { effort: "none" }, effort: undefined },
      ],
    },
    {
      provider: "groq",
      origin: "https://api.groq.com",
      modelId: "deepseek-r1-distill-llama-70b",
      extract: (body) => ({ effort: body.reasoning_effort, hasMaxCompletion: "max_completion_tokens" in body || !("max_tokens" in body) }),
      expected: [
        { effort: "low", hasMaxCompletion: true },
        { effort: "high", hasMaxCompletion: true },
        { effort: undefined, hasMaxCompletion: true },
      ],
    },
  ];

  for (const spec of cases) {
    const engine = await createEngine({
      provider: spec.provider,
      apiKey: `test-${spec.provider}-key`,
      defaultModel: spec.modelId,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: spec.modelId, reasoning: true }] }) }),
    });
    const runner = new BotRunner({ bot: { id: `bot_${spec.provider}`, model: spec.modelId, thinking_level: "off" }, engine, tools: [], readOnly: true });
    const captured = [];
    try {
      await withMockFetch(async (target, options) => {
        assert.equal(new URL(String(target)).origin, spec.origin);
        const body = JSON.parse(options.body);
        captured.push(spec.extract(body));
        return sseChatCompletion(spec.modelId);
      }, async () => {
        for (const level of ["low", "high", undefined]) {
          const out = await runner.run({ prompt: "Say OK", thinkingLevel: level, strictThinkingLevel: level !== undefined });
          assert.equal(out.error, undefined, `${spec.provider} level=${level}`);
          assert.equal(out.text, "OK");
        }
      });
      assert.deepEqual(captured, spec.expected, `${spec.provider} serialized contract`);
      assert.equal(runner.session.thinkingLevel, "off");
    } finally {
      await runner.dispose();
    }
  }
});

test("DeepSeek distinguishes official effort-capable models from non-effort models and fails cleanly in Chief/DM", async () => {
  const engine = await createEngine({
    provider: "deepseek",
    apiKey: "test-ds-key",
    defaultModel: "deepseek-chat",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "deepseek-v4-pro" }, { id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }),
    }),
  });
  const pro = new BotRunner({ bot: { id: "ds_pro", model: "deepseek-v4-pro", thinking_level: "off" }, engine, tools: [], readOnly: true });
  const reasoner = new BotRunner({ bot: { id: "ds_reasoner", model: "deepseek-reasoner", thinking_level: "off" }, engine, tools: [], readOnly: true });
  const chief = new ChiefRunner({ engine, events: { publish: async () => {} } });
  const requests = [];
  try {
    await withMockFetch(async (target, options) => {
      assert.equal(new URL(String(target)).origin, "https://api.deepseek.com");
      const body = JSON.parse(options.body);
      requests.push(body);
      return sseChatCompletion(body.model);
    }, async () => {
      for (const level of ["low", "high", "max", undefined]) {
        const out = await pro.run({ prompt: "OK", thinkingLevel: level, strictThinkingLevel: level !== undefined });
        assert.equal(out.error, undefined);
      }
      assert.deepEqual(
        requests.map((r) => [r.model, r.thinking?.type, r.reasoning_effort]),
        [
          ["deepseek-v4-pro", "enabled", "low"],
          ["deepseek-v4-pro", "enabled", "high"],
          ["deepseek-v4-pro", "enabled", "max"],
          ["deepseek-v4-pro", "disabled", undefined],
        ],
      );

      // Non-effort deepseek-reasoner: strict chat rejects without HTTP call; default & delegated work cleanly without reasoning_effort.
      const before = requests.length;
      const strictErr = await reasoner.run({ prompt: "Explicit", thinkingLevel: "high", strictThinkingLevel: true });
      assert.match(strictErr.error || "", /当前模型不支持所选思考强度/);
      assert.equal(requests.length, before);

      const delegated = await reasoner.run({ prompt: "Delegated", thinkingLevel: "high", strictThinkingLevel: false });
      assert.equal(delegated.error, undefined);
      assert.deepEqual(delegated.task_effort, { requested: "high", status: "unavailable" });
      assert.equal(requests.at(-1).reasoning_effort, undefined);

      // Chief on deepseek-chat: explicit "high" returns helpful error; default succeeds cleanly.
      const chiefErr = await chief.run({ prompt: "Strict chief", thinkingLevel: "high" });
      assert.match(chiefErr.error || "", /当前模型不支持所选思考强度/);
      assert.match(chiefErr.error || "", /默认/);
      const chiefDefault = await chief.run({ prompt: "Default chief" });
      assert.equal(chiefDefault.error, undefined);
      assert.equal(chiefDefault.text, "OK");
    });
  } finally {
    await pro.dispose();
    await reasoner.dispose();
    chief.dispose();
  }
});

test("fail-closed providers (Gemini, GLM, Z.AI, Qwen, Kimi, Ollama, LM Studio, custom HTTPS) never leak reasoning_effort and always send default cleanly", async () => {
  const providers = [
    { provider: "gemini", modelId: "gemini-2.5-pro", apiKey: "test-gem" },
    { provider: "glm", modelId: "glm-5", apiKey: "test-glm" },
    { provider: "z-ai", modelId: "glm-5", apiKey: "test-zai" },
    { provider: "qwen", modelId: "qwen3-max", apiKey: "test-qwen" },
    { provider: "kimi", modelId: "kimi-k2-thinking", apiKey: "test-kimi" },
    { provider: "ollama", modelId: "deepseek-r1:8b", apiKey: "" },
    { provider: "lmstudio", modelId: "qwen3-8b", apiKey: "" },
    { provider: "custom", gatewayUrl: "https://gateway.example.test/v1", modelId: "vendor/reasoning-v1", apiKey: "test-custom" },
  ];

  for (const spec of providers) {
    const engine = await createEngine({
      provider: spec.provider,
      gatewayUrl: spec.gatewayUrl,
      apiKey: spec.apiKey,
      defaultModel: spec.modelId,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: spec.modelId, reasoning: true }] }) }),
    });
    const model = engine.getModel(spec.modelId);
    assert.equal(model.compat?.supportsReasoningEffort, false, `${spec.provider} keeps supportsReasoningEffort=false`);

    const runner = new BotRunner({ bot: { id: `fc_${spec.provider}`, model: spec.modelId, thinking_level: "off" }, engine, tools: [], readOnly: true });
    const bodies = [];
    try {
      await withMockFetch(async (_target, options) => {
        const body = JSON.parse(options.body);
        bodies.push(body);
        return sseChatCompletion(spec.modelId);
      }, async () => {
        // Explicit strict level rejected cleanly with actionable guidance and zero outbound HTTP
        const strict = await runner.run({ prompt: "Strict", thinkingLevel: "high", strictThinkingLevel: true });
        assert.match(strict.error || "", /当前模型不支持所选思考强度/, spec.provider);
        assert.match(strict.error || "", /默认/, spec.provider);
        assert.equal(bodies.length, 0, `${spec.provider} strict rejection emits 0 requests`);

        // Default ("默认" -> undefined) always sends cleanly without reasoning_effort
        const def = await runner.run({ prompt: "Default" });
        assert.equal(def.error, undefined, `${spec.provider} default succeeds`);
        assert.equal(def.text, "OK");
        assert.equal(bodies.length, 1);
        assert.equal(bodies[0].reasoning_effort, undefined, `${spec.provider} never leaks reasoning_effort`);

        // Delegated effort falls back cleanly without breaking the round
        const del = await runner.run({ prompt: "Delegated", thinkingLevel: "low", strictThinkingLevel: false });
        assert.equal(del.error, undefined, `${spec.provider} delegated fallback succeeds`);
        assert.deepEqual(del.task_effort, { requested: "low", status: "unavailable" });
        assert.equal(bodies[1].reasoning_effort, undefined);
      });
    } finally {
      await runner.dispose();
    }
  }
});

test("OpenCode-Go Responses transport and loopback Anthropic/OpenAI custom gateways preserve effort contracts cleanly", async () => {
  // 1. OpenCode-Go openai-responses reasoning model
  const ocBase = PROVIDER_ENDPOINTS["opencode-go"];
  const ocEngine = await createEngine({
    provider: "opencode-go",
    apiKey: "test-oc-key",
    defaultModel: "o3-mini",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { id: "o3-mini", type: "chat", reasoning: true, api: { responses: { base_url: ocBase } } },
        ],
      }),
    }),
  });
  const ocRunner = new BotRunner({ bot: { id: "oc_bot", model: "o3-mini", thinking_level: "off" }, engine: ocEngine, tools: [], readOnly: true });
  const ocBodies = [];
  try {
    await withMockFetch(async (target, options) => {
      assert.equal(String(target), `${ocBase}/responses`);
      const body = JSON.parse(options.body);
      ocBodies.push(body);
      return sseResponsesCompletion("o3-mini");
    }, async () => {
      const high = await ocRunner.run({ prompt: "High", thinkingLevel: "high", strictThinkingLevel: true });
      assert.equal(high.error, undefined);
      const def = await ocRunner.run({ prompt: "Default" });
      assert.equal(def.error, undefined);
      assert.equal(ocBodies[0].reasoning?.effort, "high");
      assert.deepEqual(ocBodies[1].reasoning, { effort: "none" });
    });
  } finally {
    await ocRunner.dispose();
  }

  // 2. Loopback compatible gateway with Anthropic Messages (zcode/*) model
  const localEngine = await createEngine({
    provider: "custom",
    gatewayUrl: "http://127.0.0.1:19999/v1",
    defaultModel: "zcode/claude-sonnet-4",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "zcode/claude-sonnet-4", reasoning: true }] }),
    }),
  });
  const anthModel = localEngine.getModel("zcode/claude-sonnet-4");
  assert.equal(anthModel.api, "anthropic-messages");
  const anthRunner = new BotRunner({ bot: { id: "anth_bot", model: "zcode/claude-sonnet-4", thinking_level: "off" }, engine: localEngine, tools: [], readOnly: true });
  const anthBodies = [];
  try {
    await withMockFetch(async (target, options) => {
      assert.ok(String(target).startsWith("http://127.0.0.1:19999/v1/messages"));
      const body = JSON.parse(options.body);
      anthBodies.push(body);
      return sseAnthropicCompletion("zcode/claude-sonnet-4");
    }, async () => {
      const low = await anthRunner.run({ prompt: "Low", thinkingLevel: "low", strictThinkingLevel: true });
      assert.equal(low.error, undefined);
      const def = await anthRunner.run({ prompt: "Default" });
      assert.equal(def.error, undefined);
      assert.equal(anthBodies[0].thinking?.type, "enabled");
      assert.ok(anthBodies[0].thinking?.budget_tokens > 0);
      assert.deepEqual(anthBodies[1].thinking, { type: "disabled" });
    });
  } finally {
    await anthRunner.dispose();
  }
});
