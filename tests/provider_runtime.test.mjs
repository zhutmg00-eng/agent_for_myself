import "./_helpers/env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import { createEngine, fetchGatewayModels, AUTH_FILE } from "../src/engine/runtime.js";
import { normalizeProviderSettings, PROVIDER_ENDPOINTS, supportsPromptCacheKey } from "../src/engine/provider_config.js";
import { optimizeProviderPayload } from "../src/engine/cache_optimizer.js";

test("OpenAI-specific cache keys are not emitted to other public APIs; prefix tracking remains active", () => {
  const payload = { model: "demo", messages: [{ role: "system", content: "System text." }, { role: "user", content: "Hello." }] };
  for (const [provider, baseUrl] of Object.entries({...PROVIDER_ENDPOINTS, gateway: "http://127.0.0.1:9000/v1", custom: "https://example.test/v1"})) {
    const result = optimizeProviderPayload(payload, { supportsPromptCacheKey: supportsPromptCacheKey(baseUrl, provider) });
    assert.equal("prompt_cache_key" in result.payload, ["openai", "gateway"].includes(provider), provider);
    assert.ok(result.prefixHash, provider);
  }
  assert.equal(supportsPromptCacheKey("https://api.openai.com.example.test/v1"), false);
});

test("official endpoints are defaults, provider endpoints cannot be impersonated, and secrets never enter discovery errors", async () => {
  for (const [provider, url] of Object.entries(PROVIDER_ENDPOINTS)) {
    assert.equal(normalizeProviderSettings({provider}).gatewayUrl, url);
  }
  assert.throws(() => normalizeProviderSettings({provider:"openai", gatewayUrl:"https://evil.invalid/v1"}), /does not match/);
  assert.throws(() => normalizeProviderSettings({provider:"custom", gatewayUrl:"http://evil.invalid/v1"}), /requires HTTPS/);
  assert.throws(() => normalizeProviderSettings({provider:"openai", gatewayUrl:"https://api.openai.com/v1?secret=x"}), /query/);
  let used = false;
  const unauth = await fetchGatewayModels({ provider: "deepseek", fetchImpl: async () => { used = true; } });
  assert.equal(unauth.ok, false);
  assert.equal(used, false);
  const secret = "not-a-real-key";
  const failed = await fetchGatewayModels({ provider: "openai", apiKey: secret,
    fetchImpl: async (_url, options) => {
      used = true;
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.authorization, "Bearer " + secret);
      throw new Error(secret);
    },
  });
  assert.equal(used, true);
  assert.equal(failed.ok, false);
  assert.ok(!JSON.stringify(failed).includes(secret));
});

test("Gemini falls back to authenticated paginated native discovery, exposing only generation model IDs", async () => {
  const secret = "gemini-mock-key";
  const requests = [];
  const probe = await fetchGatewayModels({ provider: "gemini", apiKey: secret,
    fetchImpl: async (url, opts) => {
      requests.push([url, opts.headers, opts.redirect]);
      if (url.endsWith("/openai/models")) return { ok:false, status:404 };
      return { ok:true, status:200, json:async () => url.includes("pageToken=")
          ? { models:[{name:"models/gemini-pro",supportedGenerationMethods:["generateContent"]}] }
          : { nextPageToken: "page2", models:[
              {name:"models/gemini-embed",supportedGenerationMethods:["embedContent"]},
              {name:"models/gemini-flash",supportedGenerationMethods:["generateContent"],inputTokenLimit:1000000},
            ] },
      };
    },
  });
  assert.deepEqual(probe.models.map((m)=>[m.id,m.source]), [["gemini-flash","catalog"],["gemini-pro","catalog"]]);
  assert.equal(requests[0][1].authorization, "Bearer " + secret);
  for (const [url, headers, redirect] of requests.slice(1)) {
    assert.equal(headers["x-goog-api-key"], secret);
    assert.equal(headers.authorization, undefined);
    assert.equal(redirect, "error");
    assert.ok(!url.includes(secret));
  }
});

test("real SDK completion uses the key in memory and cannot reuse stale model endpoints or credentials", async () => {
  const secret = "agentfusion-fake-key-for-local-test";
  const paths = [];
  const server = http.createServer(async (req, res) => {
    paths.push([req.url, req.headers.authorization]);
    if (req.url === "/v1/models") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id:"gpt-4o-mini", apiKey:secret, name:secret }] }));
    } else if (req.url === "/v1/chat/completions") {
      for await (const _chunk of req) {}
      res.setHeader("content-type", "text/event-stream");
      const chunk = { id:"chatcmpl-test", object:"chat.completion.chunk", created:0, model:"gpt-4o-mini" };
      res.write("data: "+ JSON.stringify({...chunk,choices:[{index:0,delta:{role:"assistant",content:"OK"},finish_reason:null}]}) +"\n\n");
      res.write("data: "+ JSON.stringify({...chunk,choices:[{index:0,delta:{},finish_reason:"stop"}]}) +"\n\n");
      res.end("data: [DONE]\n\n");
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve)=>server.listen(0,"127.0.0.1",resolve));
  const base = "http://127.0.0.1:"+server.address().port;
  try {
    const engine = await createEngine({provider:"custom",gatewayUrl:base+"/v1",apiKey:secret});
    assert.deepEqual(engine.models.map(m=>m.id), ["gpt-4o-mini"]);
    assert.equal(engine.getModel("legacy/old-model"), undefined);
    assert.ok(!JSON.stringify(engine.models).includes(secret));
    assert.ok(!fs.readFileSync(engine.modelsFile,"utf8").includes(secret));
    if (fs.existsSync(AUTH_FILE)) assert.ok(!fs.readFileSync(AUTH_FILE,"utf8").includes(secret));
    assert.ok(!Object.values(process.env).includes(secret));
    const model = engine.defaultModel;
    const saved = engine.modelRuntime;
    const context = {messages:[{role:"user",content:"Say OK",timestamp:Date.now()}]};
    const reply = await saved.completeSimple(model,context);
    assert.equal(reply.content.find((part)=>part.type==="text")?.text, "OK", reply.errorMessage);
    assert.deepEqual(paths, [["/v1/models","Bearer "+secret], ["/v1/chat/completions","Bearer "+secret]]);
    assert.throws(() => saved.completeSimple({...model,baseUrl:base+"/other"},context), /not registered/);
    const updated = await engine.reloadModels({provider:"custom",gatewayUrl:"https://different.invalid/v1"});
    assert.equal(updated.error,"API key is required");
    assert.equal(engine.defaultModel,undefined);
    assert.deepEqual(engine.models,[]);
    assert.throws(() => saved.completeSimple(model,context), /not registered/);
    assert.equal(paths.length,2);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve)=>server.close(resolve));
  }
});

test("OpenCode contracts distinguish Models and Go catalog routes, and preserve each supported transport", async () => {
  for (const [provider, catalog] of [
    ["opencode", "https://opencode.ai/inference/v1/models"],
    ["opencode-go", "https://opencode.ai/inference/go/v1/models"],
  ]) {
    const base = PROVIDER_ENDPOINTS[provider];
    assert.equal(normalizeProviderSettings({ gatewayUrl: base }).provider, provider);
    assert.equal(normalizeProviderSettings({ gatewayUrl: catalog }).gatewayUrl, base);
    assert.throws(() => normalizeProviderSettings({ provider, gatewayUrl: base + "-fake" }), /does not match/);
    const apiKey = "opencode-offline-test";
    const result = await fetchGatewayModels({ provider, apiKey, fetchImpl: async (url, opts) => {
      assert.equal(url, catalog);
      assert.equal(opts.headers.authorization, "Bearer " + apiKey);
      assert.equal(opts.redirect, "error");
      return { ok:true, status:200, json:async () => ({ data:[
        { id:"deepseek-v4.1", type:"chat", limit:{ context:1_000_000, output:32_000 }, modalities:{input:["text","image/png"]}, api:{"chat-completions":{base_url:base}} },
        { id:"gpt-example", type:"chat", api:{ responses:{base_url:base} } },
        { id:"unsupported-claude", type:"chat", api:{ messages:{base_url:base} } },
        { id:"untrusted-route-model", type:"chat", api:{ responses:{base_url:"https://wrong.invalid/v1"} } },
        { id:"unsupported-embed", type:"embeddings", api:{"chat-completions":{base_url:base}} },
      ] }) };
    } });
    assert.deepEqual(result.models.map(m=>[m.id,m.api]), [["deepseek-v4.1","openai-completions"],["gpt-example","openai-responses"]]);
    assert.equal(result.models[0].contextWindow, 1_000_000);
    assert.deepEqual(result.models[0].input, ["text", "image"]);
    assert.equal(result.models[0].compat.supportsStore, false);
    assert.equal(result.models[0].compat.supportsDeveloperRole, false);
    assert.equal(result.models[0].compat.maxTokensField, "max_tokens");
  }
});
test("OpenCode Responses selection streams via exact Responses path and verifies via the same transport", async () => {
  const provider = "opencode-go", base = PROVIDER_ENDPOINTS[provider], apiKey = "opencode-offline-test";
  const id = "gpt-responses-test";
  const row = { id, type:"chat", api:{responses:{base_url:base}} };
  const requests = [];
  const oldFetch = globalThis.fetch;
  const input = {messages:[{role:"user",content:"Say OK",timestamp:Date.now()}]};
  const output = {id:"msg_test",type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:"OK",annotations:[]}]};
  const event = (type, fields) => "data: " + JSON.stringify({type,...fields}) + "\n\n";
  try {
    const engine = await createEngine({provider,apiKey,fetchImpl:async()=>({ok:true,status:200,json:async()=>({data:[row]})})});
    const model = engine.getModel(id);
    assert.equal(model.api, "openai-responses");
    globalThis.fetch = async (target, opts) => {
      requests.push([String(target), opts]);
      const response = {id:"resp_test",object:"response",model:id,status:"completed",output:[output],usage:{input_tokens:1,output_tokens:1}};
      return new Response(event("response.created",{response:{...response,status:"in_progress",output:[]}}) +
        event("response.output_item.added",{item:{...output,content:[]},output_index:0}) +
        event("response.content_part.added",{item_id:output.id,output_index:0,content_index:0,part:{type:"output_text",text:"",annotations:[]}}) +
        event("response.output_text.delta",{item_id:output.id,output_index:0,content_index:0,delta:"OK"}) +
        event("response.output_item.done",{item:output,output_index:0}) +
        event("response.completed",{response}), {headers:{"content-type":"text/event-stream"}});
    };
    const reply = await engine.modelRuntime.completeSimple(model, input);
    assert.equal(reply.content.find((part)=>part.type==="text")?.text, "OK",reply.errorMessage);
    assert.equal(requests.length,1);
    assert.equal(requests[0][0],base+"/responses");
    assert.equal(requests[0][1].redirect,"error");
    assert.equal(requests[0][1].headers.get("authorization"),"Bearer "+apiKey);
    const { verifyProviderCompletion } = await import("../src/engine/provider_verify.js");
    const verified = await verifyProviderCompletion({provider,gatewayUrl:base,apiKey,loopback:false},id, async (url,opts) => {
      assert.equal(url,base+"/responses");
      assert.equal(opts.redirect,"error");
      assert.equal(JSON.parse(opts.body).input,"Reply with OK.");
      return {ok:true,json:async()=>({object:"response",status:"completed",output:[output]})};
    }, {modelApi:model.api});
    assert.equal(verified.ok,true);
  } finally {globalThis.fetch=oldFetch;}
});
test("named local presets only accept loopback and never fall back to a fake Magpie model", async () => {
  for (const provider of ["ollama","lmstudio"]) {
    assert.throws(() => normalizeProviderSettings({provider,gatewayUrl:"https://local-test.invalid/v1"}), /does not match/);
    const e = await createEngine({provider, fetchImpl:async()=>({ok:false,status:404})});
    assert.equal(e.defaultModel,undefined);
    assert.deepEqual(e.models,[]);
  }
  assert.equal(normalizeProviderSettings({provider:"qwen",gatewayUrl:"https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"}).provider,"qwen");
});
