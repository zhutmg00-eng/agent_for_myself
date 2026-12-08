import assert from "node:assert/strict";
import { test } from "node:test";
import { PROVIDER_ENDPOINTS } from "../src/engine/provider_config.js";
import { PROVIDER_PRESETS, providerKind, editableProviderUrl } from "../web/js/provider_presets.js";

test("workbench provider presets match the backend canonical defaults", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(PROVIDER_PRESETS)
    .filter(([id]) => id !== "custom")
    .map(([id, metadata]) => [id, metadata[1]])), PROVIDER_ENDPOINTS);
});

test("only loopback presets and custom endpoints have an editable base URL", () => {
  for (const id of Object.keys(PROVIDER_PRESETS)) {
    assert.equal(editableProviderUrl(id), ["ollama", "lmstudio", "custom"].includes(id), id);
  }
  assert.equal(providerKind("opencode"), "gateway");
  assert.equal(providerKind("opencode-go"), "gateway");
});
