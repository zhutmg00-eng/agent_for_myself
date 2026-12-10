import { TEST_DATA_ROOT } from "./_helpers/env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { canonicalizeTools, stableStringify, PrefixCacheTracker, spoolToolOutput } from "../src/engine/cache_optimizer.js";
import { BrowserManager, BROWSER_TOOL_NAMES, createBrowserTools, sanitizeSessionName, validateBrowserUrl } from "../src/automation/browser.js";
import { Room } from "../src/rooms/room.js";
import { isCDrivePath, assertNotC } from "../src/cdrive_guard.js";
import { normalizeProviderSettings, PROVIDER_ENDPOINTS } from "../src/engine/provider_config.js";
import { inferModelMeta } from "../src/engine/runtime.js";
import { auditRollout } from "../scripts/audit_rollout_quality.mjs";

function makeRng(seed) {
  let s = seed >>> 0;
  return {
    next() {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 0x100000000;
    },
    int(n) {
      return Math.floor(this.next() * n);
    },
    shuffle(arr) {
      const out = [...arr];
      for (let i = out.length - 1; i > 0; i--) {
        const j = this.int(i + 1);
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
  };
}

function shuffleObjectKeys(obj, rng) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const keys = rng.shuffle(Object.keys(obj));
  const out = {};
  for (const k of keys) out[k] = shuffleObjectKeys(obj[k], rng);
  return out;
}

test("02b2db0: canonicalizeTools is permutation-invariant over 48 seeded tool & nested schema shuffles and detects real catalog deltas", () => {
  const rng = makeRng(0x02b2db0);
  const baseTools = [
    { name: "room_file_read", description: "read", parameters: { type: "object", required: ["file_id"], properties: { file_id: { type: "string", minLength: 1 }, line_count: { type: "number", minimum: 1 } } } },
    { name: "bash", description: "exec", parameters: { type: "object", required: ["command"], properties: { command: { type: "string" }, timeout_ms: { type: "number" } } } },
    { name: "browser_open", description: "open", parameters: { type: "object", required: ["url"], properties: { url: { type: "string" }, wait: { type: "boolean" } } } },
    { name: "room_assign_task", description: "assign", parameters: { type: "object", required: ["member", "task"], properties: { member: { type: "string" }, task: { type: "string" }, thinking_level: { type: "string", enum: ["low", "medium", "high"] } } } },
  ];
  const baselineWire = stableStringify(canonicalizeTools(baseTools));
  for (let i = 0; i < 48; i++) {
    const permuted = rng.shuffle(baseTools).map((t) => shuffleObjectKeys(t, rng));
    assert.equal(stableStringify(canonicalizeTools(permuted)), baselineWire, `seed permutation ${i}`);
  }

  // Real catalog delta (adding/removing a tool) must change the prefix hash cleanly in PrefixCacheTracker.
  const tracker = new PrefixCacheTracker({ sessionKey: "prop-02b2db0" });
  const req1 = { model: "m1", system: "Static persona", tools: canonicalizeTools(baseTools), messages: [{ role: "user", content: "hi" }] };
  const req2 = { model: "m1", system: "Static persona", tools: canonicalizeTools(rng.shuffle(baseTools)), messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }, { role: "user", content: "next" }] };
  const req3 = { model: "m1", system: "Static persona", tools: canonicalizeTools(baseTools.slice(0, 3)), messages: req2.messages };
  const c1 = tracker.inspectRequest(req1);
  const c2 = tracker.inspectRequest(req2);
  const c3 = tracker.inspectRequest(req3);
  assert.equal(c1.staticPrefixHash, c2.staticPrefixHash, "shuffled equivalent tools keep identical staticPrefixHash");
  assert.equal(c2.staticPrefixStable, true);
  assert.notEqual(c2.staticPrefixHash, c3.staticPrefixHash, "removed tool invalidates staticPrefixHash");
  assert.equal(c3.staticPrefixStable, false);
});

test("02b2db0: spoolToolOutput persists exact bytes off C: and remains 100% retrievable across 24 seeded payloads", () => {
  const rng = makeRng(0x02b2db01);
  const alphabet = ["alpha ", "中文内容", "🚀", "\n", "0123456789", "ERROR:line\t", "—"];
  for (let i = 0; i < 24; i++) {
    const raw = Array.from({ length: 1600 + rng.int(400) }, () => alphabet[rng.int(alphabet.length)]).join("");
    assert.ok(raw.length > 2048);
    const spooled = spoolToolOutput(raw, { thresholdChars: 1024, toolName: "bash", toolCallId: `call_${i}` });
    assert.equal(spooled.clamped, true, `case ${i} clamped`);
    assert.ok(spooled.spillPath && !isCDrivePath(spooled.spillPath), `case ${i} off C:`);
    assert.ok(spooled.text.includes("<persisted-output ") && spooled.text.includes("</persisted-output>"), `case ${i} stub tag`);
    const persisted = fs.readFileSync(spooled.spillPath, "utf8");
    assert.equal(persisted, raw, `case ${i} verbatim retrievability`);
  }
});

test("8062d8a: Browser Use runtime resolution is deterministic, URL validation is strict, and authorization/kill-switch are fail-closed", async () => {
  const mgrA = new BrowserManager();
  const mgrB = new BrowserManager();
  assert.equal(mgrA.entry, mgrB.entry, "bundled @playwright/cli entry resolution is deterministic");
  assert.ok(mgrA.entry && fs.existsSync(mgrA.entry), "bundled @playwright/cli entry exists without global CLI");
  assert.equal(sanitizeSessionName("Room 01 / 中文!@#"), sanitizeSessionName("Room 01 / 中文!@#"));
  assert.ok(sanitizeSessionName("Room 01 / 中文!@#").startsWith("af-"));

  // Strict URL scheme validation
  assert.equal(validateBrowserUrl("example.com/a"), "https://example.com/a");
  assert.equal(validateBrowserUrl("http://127.0.0.1:8080/test"), "http://127.0.0.1:8080/test");
  for (const bad of ["file:///C:/Windows/win.ini", "javascript:alert(1)", "data:text/html,<h1>x</h1>", ""]) {
    assert.throws(() => validateBrowserUrl(bad), /安全限制|提供|无效/, `rejects ${bad}`);
  }

  // Fail-closed authorization and kill switch across EVERY browser tool
  let allowed = false;
  let execCalls = 0;
  const mockMgr = new BrowserManager({
    execImpl: async () => {
      execCalls++;
      return { stdout: "ok", stderr: "" };
    },
  });
  const tools = createBrowserTools({
    manager: mockMgr,
    botId: "coder",
    roomId: "r-prop",
    canUse: () => allowed,
  });
  assert.deepEqual(tools.map((t) => t.name).sort(), [...BROWSER_TOOL_NAMES].sort());

  // 1) Unauthorized -> every tool throws before executing subprocess
  for (const tool of tools) {
    await assert.rejects(() => tool.execute("c1", { url: "http://127.0.0.1:1/", ref: "e1", text: "x", key: "Enter", expression: "() => 1+1" }), /权限|开启|授权/);
  }
  assert.equal(execCalls, 0);

  // 2) Authorized but emergency stopped -> every interactive browser tool fails closed (only browser_close remains permitted for cleanup)
  allowed = true;
  mockMgr.setEmergencyStop(true);
  for (const tool of tools) {
    if (tool.name === "browser_close") continue;
    await assert.rejects(() => tool.execute("c2", { url: "http://127.0.0.1:1/", index: 0, ref: "e1", text: "x", key: "Enter", expression: "() => 1+1" }), /急停|停止|暂停/, `${tool.name} blocked under emergency stop`);
  }
  assert.equal(execCalls, 0);
});

test("ca3e040: stalled room round always reaches terminal state under watchdog timeout without hanging", async () => {
  const events = [];
  const room = new Room({
    record: { room_id: "wd_prop", owner_id: "boss", settings: { max_chatter_relays: 4, watchdog_timeout_ms: 80 } },
    events: { publish: async (e) => events.push(e) },
  });
  room.members = ["boss", "coder"];
  room.speaking_slots = ["boss", "coder"];
  room.runnerFor = () => ({
    run: ({ signal }) => new Promise((resolve) => {
      if (signal?.aborted) return resolve({ text: "", aborted: true, ms: 1 });
      signal?.addEventListener("abort", () => resolve({ text: "", aborted: true, ms: 1 }), { once: true });
    }),
  });

  const started = Date.now();
  const result = await room.runRound({ instruction: "stalled work" });
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 5000, `watchdog resolved stalled round quickly (${elapsed}ms)`);
  assert.equal(room.round_running, 0, "room exits running state cleanly");
  assert.equal(room.snapshot().round_running, false, "snapshot reports round_running=false");
  assert.ok(result && typeof result === "object", "terminal result produced");
  assert.ok(events.some((e) => e.topic === "room.wd_prop.round_completed"), "emits terminal round_completed event");
});

test("ff1a0dc & 21eb605: test isolation stays off C: and D:\\AgentFusion; C:-drive guard catches bypasses without blocking non-C or POSIX paths", () => {
  assert.equal(isCDrivePath(TEST_DATA_ROOT), false, "TEST_DATA_ROOT is off C:");
  assert.ok(!path.resolve(TEST_DATA_ROOT).toLowerCase().startsWith("d:\\agentfusion"), "TEST_DATA_ROOT never touches user D:\\AgentFusion");

  // Windows C: drive bypass vectors must all be rejected
  const cVectors = [
    "C:\\temp\\a.txt",
    "c:/users/test/db.sqlite",
    "\\\\?\\C:\\Windows\\win.ini",
    "\\\\.\\C:\\boot",
    "\\??\\C:\\secret",
    "\\\\localhost\\c$\\data",
    "\\\\127.0.0.1\\c$\\data",
    "file:///C:/tmp/a.db",
    "file:///C%3A/tmp/a.db",
    "file://localhost/c$/tmp/a.db",
  ];
  for (const vec of cVectors) {
    assert.equal(isCDrivePath(vec), true, `blocks C: bypass ${vec}`);
    assert.throws(() => assertNotC(vec, "prop"), /refusing to write to C:/i, `assertNotC throws on ${vec}`);
  }

  // Non-C: Windows paths and POSIX-style paths (when resolved under non-C cwd) must NOT be blocked
  const allowedPaths = [
    "D:\\能力测试\\temp\\ok.txt",
    "E:\\workspace\\project",
    "/tmp/agentfusion-linux-test",
    "/var/lib/agentfusion/data",
  ];
  for (const okPath of allowedPaths) {
    assert.equal(isCDrivePath(okPath), false, `allows non-C path ${okPath}`);
  }
});

test("02dffd4: gitignore ignores runtime data directories while preserving tracked source trees", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const checkIgnored = (relPath) => {
    try {
      execFileSync("git", ["check-ignore", "-q", "--no-index", relPath], { cwd: repoRoot, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  for (const tracked of ["src/api/server.js", "src/rooms/room.js", "web/js/app.js", "desktop/main.cjs", "tests/room.test.mjs", "scripts/build_portable.mjs"]) {
    assert.equal(checkIgnored(tracked), false, `source file must not be ignored: ${tracked}`);
  }
  for (const runtimeDir of ["data/fusion.db", "sessions/run.jsonl", "logs/app.log"]) {
    assert.equal(checkIgnored(runtimeDir), true, `runtime artifact stays ignored: ${runtimeDir}`);
  }
});

test("A-062 & provider metadata equivalence: wrong-owner mutations always fail independent oracle; provider normalization is idempotent", () => {
  const rng = makeRng(0x0a062);
  const golden = [
    { key: "A-061", site: "S1", order: 100, received: 100, budget: 5000, decision: "GO", incident: "none", owner: "Alice", stamp: "ST-61" },
    { key: "A-062", site: "S2", order: 200, received: 150, budget: 8000, decision: "HOLD", incident: "shortage", owner: "Bob", stamp: "ST-62" },
    { key: "A-063", site: "S3", order: 300, received: 250, budget: 9000, decision: "HOLD", incident: "damage", owner: "Carol", stamp: "ST-63" },
  ];
  const expectedSummary = { total: 3, go: 1, hold: 2 };
  const batch = "B1";
  const documents = new Map([
    ["f1", {
      name: "orders.txt",
      filename: "orders.txt",
      lines: golden.map((g) => `CURRENT | ${batch} | ${g.key} | site=${g.site} | required_units=${g.order} | reserved_cents=${g.budget} | owner=${g.owner}`),
    }],
    ["f2", {
      name: "receipts.txt",
      filename: "receipts.txt",
      lines: golden.map((g) => `CURRENT | ${batch} | ${g.key} | accepted_units=${g.received}`),
    }],
    ["f3", {
      name: "exceptions.txt",
      filename: "exceptions.txt",
      lines: golden.map((g) => `CURRENT | ${batch} | ${g.key} | evidence=${g.stamp} | blocking_exception=${g.incident} | reviewer=${g.owner}`),
    }],
  ]);

  const csv = [
    "id,site,required_units,accepted_units,reserved_cents,decision,evidence",
    ...golden.map((g, i) => `${g.key},${g.site},${g.order},${g.received},${g.budget},${g.decision},"f1:L${i + 1}, f2:L${i + 1}, f3:L${i + 1}"`),
  ].join("\n");
  const goodDecision = "A-062 HOLD owner Bob\nA-063 HOLD owner Carol\n";
  const good = auditRollout({ golden, expectedSummary, batch, documents, csv, decision: goodDecision, summary: expectedSummary });
  assert.equal(good.passed, good.total, `clean case passes all ${good.total} checks`);

  // Every wrong-owner or dual-conflicting-owner mutation MUST fail the owner check
  const wrongOwners = ["Alice", "Carol", "Bob Alice", "Carol Bob"];
  for (let i = 0; i < 16; i++) {
    const mutatedOwner = wrongOwners[rng.int(wrongOwners.length)];
    const badDecision = `A-062 HOLD owner ${mutatedOwner}\nA-063 HOLD owner Carol\n`;
    const res = auditRollout({ golden, expectedSummary, batch, documents, csv, decision: badDecision, summary: expectedSummary });
    assert.ok(res.failed.includes("owner A-062"), `mutation '${mutatedOwner}' must fail owner A-062`);
  }

  // Provider normalization idempotence across all official presets & aliases
  for (const [provider, url] of Object.entries(PROVIDER_ENDPOINTS)) {
    const once = normalizeProviderSettings({ provider, gatewayUrl: url + "/" });
    const twice = normalizeProviderSettings(once);
    assert.deepEqual(twice, once, `normalizeProviderSettings idempotent for ${provider}`);
  }
  assert.equal(normalizeProviderSettings({ provider: "zai" }).provider, "z-ai");
  assert.equal(normalizeProviderSettings({ provider: "bigmodel" }).provider, "glm");
  assert.equal(normalizeProviderSettings({ provider: "zhipu" }).provider, "glm");
  assert.equal(inferModelMeta("deepseek/deepseek-v4-pro").reasoning, true);
  assert.equal(inferModelMeta("openai/gpt-4o-mini").reasoning, false);
});
