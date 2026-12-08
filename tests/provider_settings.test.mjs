import "./_helpers/env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { startServer } from "../src/api/server.js";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const fakeCrypto = () => {
  const secret = randomBytes(32);
  return {
    async encrypt(text) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", secret, nonce);
      const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString("base64");
    },
    async decrypt(blob) {
      const data = Buffer.from(blob, "base64");
      const dec = createDecipheriv("aes-256-gcm", secret, data.subarray(0, 12));
      dec.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([dec.update(data.subarray(28)), dec.final()]).toString("utf8");
    },
  };
};

test("provider settings expose only secret status; discovery and explicit test are scoped to the active provider", { timeout: 18000 }, async (t) => {
  const seen = [];
  const fakeSecret = "synthetic-openai-key-034";
  const glmSecret = "synthetic-glm-key-034";
  const providerCrypto = fakeCrypto();
  const providerFetch = async (url, options) => {
    const headers = new Headers(options.headers);
    const host = new URL(url).hostname;
    const token = headers.get("Authorization");
    seen.push({ host, method: options.method || "GET", hasOpenAiKey: token === "Bearer " + fakeSecret });
    assert.equal(options.redirect, "error");
    if (host === "api.openai.com") {
      assert.equal(token, "Bearer " + fakeSecret);
      if (options.method === "POST") {
        assert.equal(JSON.parse(options.body).model, "gpt-fixture");
        return Response.json({ choices: [{ message: { role: "assistant", content: "OK" } }] });
      }
      return Response.json({ data: [{ id: "gpt-fixture" }] });
    }
    if (host === "open.bigmodel.cn") {
      assert.equal(token, "Bearer " + glmSecret);
      if (options.method === "POST") return Response.json({ choices: [{ message: { role: "assistant", content: "OK" } }] });
      return new Response(null, { status: 404 });
    }
    if (host === "opencode.ai") {
      assert.equal(token, "Bearer synthetic-opencode-key");
      const base = "https://opencode.ai/inference/openai/v1";
      if (options.method === "POST") {
        assert.equal(url, base + "/responses");
        assert.equal(JSON.parse(options.body).model, "opencode-response-test");
        return Response.json({ object: "response", status: "completed", output: [{ type: "message", role: "assistant" }] });
      }
      assert.equal(url, "https://opencode.ai/inference/v1/models");
      return Response.json({ data: [{ id: "opencode-response-test", api: { responses: { base_url: base } } }] });
    }
    return new Response(null, { status: 503 });
  };
  const options = { host: "127.0.0.1", port: 0, skipGateway: true, providerCrypto, providerFetch };
  let server = await startServer(options);
  t.after(() => server.close());
  const req = (url, method = "GET", body) => fetch(server.url + url, {
    method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const put = async (body) => {
    const res = await req("/api/settings", "PUT", body);
    return { status: res.status, json: await res.json() };
  };
  let result = await put({ provider: "openai", api_key: fakeSecret });
  assert.equal(result.status, 200);
  assert.equal(result.json.provider, "openai");
  assert.equal(result.json.api_key_configured, true);
  assert.equal(result.json.credential_persistence, "os");
  assert.equal(result.json.model, "gpt-fixture");
  assert.ok(!JSON.stringify(result.json).includes(fakeSecret));
  assert.ok(!seen.some((e) => e.method === "POST"), "Saving settings must not spend inference tokens");
  const snapshot = await (await req("/api/models")).json();
  assert.deepEqual(snapshot.data.map((m) => m.id), ["gpt-fixture"]);
  const call = await (await req("/api/models/verify", "POST", { model: "gpt-fixture" })).json();
  assert.equal(call.ok, true);
  assert.ok(!JSON.stringify(call).includes(fakeSecret));

  const db = server.app.store;
  const encoded = db.getKV('provider_credential_v1:' + JSON.stringify(["openai", "https://api.openai.com/v1"]));
  assert.ok(typeof encoded === "string" && !encoded.includes(fakeSecret));
  assert.ok(!JSON.stringify(db.getKV("settings")).includes(fakeSecret));
  assert.ok(!JSON.stringify(db.listEvents({ limit: 50 })).includes(fakeSecret));
  assert.equal((await put({ provider: "custom", gateway_url: "https://name:pass@example.com/v1" })).status, 400);
  assert.equal((await put({ provider: "custom", gateway_url: "http://example.com/v1" })).status, 400);
  assert.equal((await put({ provider: "gemini" })).json.api_key_configured, false);
  assert.deepEqual((await (await req("/api/models")).json()).data, []);

  await put({ provider: "glm", api_key: glmSecret });
  assert.deepEqual((await (await req("/api/models")).json()).data, []);
  assert.equal((await put({ model: "glm-manual" })).status, 400);
  assert.equal((await (await req("/api/models/verify", "POST", { model: "glm-manual" })).json()).ok, true);
  result = await put({ model: "glm-manual" });
  assert.equal(result.status, 200);
  assert.equal(result.json.model, "glm-manual");
  await server.close();
  server = await startServer({ ...options, skipGateway: false });
  assert.equal((await (await req("/api/settings")).json()).model, "glm-manual");
  assert.equal((await (await req("/api/settings")).json()).api_key_configured, true);
  assert.equal((await put({ api_key: "" })).json.api_key_configured, false);
  assert.deepEqual((await (await req("/api/models")).json()).data, []);
  result = await put({provider: "opencode", api_key: "synthetic-opencode-key"});
  assert.equal(result.json.model, "opencode-response-test");
  const responseCheck = await (await req("/api/models/verify", "POST", { model: "opencode-response-test", modelApi: "openai-completions" })).json();
  assert.equal(responseCheck.ok, true);
  assert.equal(seen.filter((e) => e.host === "opencode.ai" && e.method === "POST").length, 1);
  result = await put({provider: "ollama", gateway_url: "http://127.0.0.1:11154/v1"});
  assert.equal(result.status, 200);
  assert.equal(result.json.model, "");
  assert.deepEqual((await (await req("/api/models")).json()).data, []);
  assert.ok(!seen.some((e) => e.host !== "api.openai.com" && e.hasOpenAiKey), "Do not send a previous account key to another origin");
});
