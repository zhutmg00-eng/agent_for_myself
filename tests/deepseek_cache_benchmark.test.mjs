import "./_helpers/env.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { assertNotC } from "../src/config.js";
import {
  canonicalizeTools,
  freezeToolCatalog,
  detectVolatileSystemPatterns,
  buildDeferredContextReminder,
  appendDeferredReminderToPrompt,
  normalizeWireMessages,
  optimizeProviderPayload,
  extractUsageCacheStats,
  computeCacheHitRate,
  PrefixCacheTracker,
  PrefixReusingCompactor,
  buildStableRoomAppendix,
  createCacheOptimizerExtension,
} from "../src/engine/cache_optimizer.js";
import {
  spoolToolOutput,
  HysteresisToolResultPruner,
  TIER0_SPOOL_DEFAULTS,
} from "../src/engine/clamp.js";
import { computeTurnTelemetry } from "../src/engine/telemetry.js";
import { PerfMonitor } from "../src/perf_monitor.js";
import { createEngine } from "../src/engine/runtime.js";
import { BotRunner, normalizeUsage } from "../src/engine/bot.js";
import { ChiefRunner } from "../src/engine/chief.js";
import { buildBot } from "../src/engine/archetypes.js";
import { DirectChatManager } from "../src/dm/manager.js";
import { McpManager } from "../src/mcp/index.js";
import { PluginManager, BUILTIN_PLUGINS_DIR } from "../src/plugins/index.js";
import { createHooksExtension } from "../src/hooks.js";

/** Realistic static system prompt + 10 canonical tools matching a coding agent session. */
function buildRealisticStaticZoneA() {
  const systemPrompt = [
    "You are Coder, an autonomous software engineering agent inside AgentFusion.",
    "Follow strict engineering discipline: read before edit, run targeted tests, never fabricate tool output.",
    "Core coding conventions:",
    "- Keep changes minimal, modular, and well-tested.",
    "- Preserve backwards compatibility unless explicitly instructed otherwise.",
    "- Use canonical deterministic JSON for structured outputs.",
    "- Verify every modified file before reporting completion.",
    buildStableRoomAppendix({ roomId: "bench-room", roomTitle: "DeepSeek Cache Benchmark", readOnly: false }),
    // Realistic instruction budget (~10KB static persona + rules + schemas, typical of dsh / Claude Code)
    "Architecture reference guidelines:\n" +
      Array.from({ length: 64 }, (_, i) =>
        `Rule ${i + 1}: Maintain strict append-only session history, enforce workspace isolation, preserve reasoning_content on tool turns, and route dynamic runtime deltas to trailing reminders.`
      ).join("\n"),
  ].join("\n\n");

  const rawTools = [
    {
      type: "function",
      function: {
        name: "write",
        description: "Write complete file contents to disk inside the authorized workspace.",
        parameters: {
          required: ["path", "content"],
          type: "object",
          properties: {
            content: { description: "Full UTF-8 file content", type: "string" },
            path: { description: "Workspace-relative file path", type: "string" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read",
        description: "Read a file or line slice from the workspace.",
        parameters: {
          type: "object",
          required: ["path"],
          properties: {
            limit: { type: "integer", description: "Max lines to read" },
            offset: { type: "integer", description: "1-based starting line" },
            path: { type: "string", description: "File path to read" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "edit",
        description: "Apply exact or multi-block text replacements to an existing file.",
        parameters: {
          type: "object",
          required: ["path", "edits"],
          properties: {
            edits: {
              type: "array",
              items: {
                type: "object",
                required: ["oldText", "newText"],
                properties: { newText: { type: "string" }, oldText: { type: "string" } },
              },
            },
            path: { type: "string" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "bash",
        description: "Execute a shell command inside the workspace with timeout protection.",
        parameters: {
          type: "object",
          required: ["command"],
          properties: {
            timeout: { type: "number", description: "Timeout in seconds" },
            command: { type: "string", description: "Command string to execute" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "grep",
        description: "Search file contents with regex patterns across the workspace.",
        parameters: {
          type: "object",
          required: ["pattern"],
          properties: {
            path: { type: "string" },
            pattern: { type: "string" },
            glob: { type: "string" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "find",
        description: "Find files matching a glob pattern.",
        parameters: {
          type: "object",
          required: ["pattern"],
          properties: { path: { type: "string" }, pattern: { type: "string" } },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "ls",
        description: "List directory entries.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "mcp__github__list_issues",
        description: "List repository issues via MCP.",
        parameters: {
          type: "object",
          required: ["repo"],
          properties: { state: { type: "string" }, repo: { type: "string" } },
        },
      },
    },
  ];

  return { systemPrompt, rawTools };
}

describe("DeepSeek Harness (`dsh`) KV-Cache Benchmark Suite", () => {
  it("achieves 100% static-prefix invariance, 0 prefix breaks, >=95% multi-turn hit rate, and >=90% cumulative hit rate across a 12-turn tool loop", () => {
    const { systemPrompt, rawTools } = buildRealisticStaticZoneA();
    assert.equal(detectVolatileSystemPatterns(systemPrompt).clean, true, "Zone A system prompt must have zero volatile timestamps/UUIDs");

    const frozen = freezeToolCatalog(rawTools);
    const tracker = new PrefixCacheTracker({ sessionKey: "bench:deepseek:12t" });
    const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-ds-bench-spool-"));

    try {
      const messages = [{ role: "system", content: systemPrompt }];
      const staticHashes = new Set();
      const perTurnHitRates = [];
      let prevPrefixHash = null;
      let prevSystemHash = null;
      let prevToolsHash = null;

      // Simulate 12 realistic turns with:
      // - advancing clock timestamps (routed to Zone B reminder, NEVER Zone A)
      // - mid-session memory & skill updates (Zone B reminder)
      // - plan <-> exec mode switches (frozen tools[] unchanged!)
      // - large >20KB tool output spooled at Tier 0 BEFORE entering history
      // - room message arrivals
      // - DeepSeek `reasoning_content` preserved verbatim on assistant tool-call turns
      // - shuffled wire tool input order & shuffled JSON key order on every turn
      let simClock = Date.parse("2026-12-05T10:00:00.000Z");

      for (let turn = 1; turn <= 12; turn += 1) {
        simClock += 15 * 60 * 1000; // +15 min per turn
        const deferred = [];

        if (turn === 1) {
          deferred.push({ kind: "workspace", content: "Project: AgentFusion (branch: main)" });
        }
        if (turn === 3) {
          deferred.push({ kind: "memory-delta", content: "Pinned fact: API port is 8720; tests run with node --test." });
        }
        if (turn === 5) {
          // Mode switch: exec -> plan WITHOUT changing tools[]
          deferred.push({ kind: "mode-transition", content: "exec -> plan. Read-only planning active; tool catalog unchanged." });
        }
        if (turn === 6) {
          deferred.push({ kind: "mode-transition", content: "plan -> exec. Full tool execution restored." });
        }
        if (turn === 8) {
          deferred.push({ kind: "date-change", content: `Clock advanced to ${new Date(simClock).toISOString()}` });
        }
        if (turn === 10) {
          deferred.push({ kind: "room-delta", content: "[reviewer] Please verify telemetry denominator for DeepSeek & Anthropic." });
        }

        const userBody = appendDeferredReminderToPrompt(
          `Turn ${turn}: Inspect module_${turn}.js, verify cache invariants, and summarize findings.`,
          deferred,
        );
        messages.push({ role: "user", content: userBody });

        // Shuffle tools order on every turn to prove canonicalization keeps Zone A byte-identical
        const shuffledTools = turn % 2 === 0 ? [...rawTools].reverse() : [...rawTools];
        const reqPayload = {
          model: "workbuddy/deepseek-v4.1-flash",
          messages: [...messages],
          tools: shuffledTools,
        };

        const opt = optimizeProviderPayload(reqPayload, {
          sessionKey: "bench:deepseek:12t",
          modelId: "workbuddy/deepseek-v4.1-flash",
          prevPrefixHash,
          prevSystemHash,
          prevToolsHash,
          frozenTools: frozen.tools,
          tracker,
        });

        assert.equal(opt.prefixStable, true, `Turn ${turn} static prefix must remain stable`);
        assert.equal(opt.unexpectedPrefixBreak, false, `Turn ${turn} must have 0 unexpected prefix breaks`);
        staticHashes.add(opt.prefixHash);

        prevPrefixHash = opt.prefixHash;
        prevSystemHash = opt.systemHash;
        prevToolsHash = opt.toolsHash;

        if (turn >= 2) {
          perTurnHitRates.push(opt.simulatedHitRatePct);
        }

        // Simulate assistant response with DeepSeek `reasoning_content` + tool_call (unsorted JSON args)
        const callId = `call_turn_${turn}`;
        const assistantMsg = {
          role: "assistant",
          content: null,
          reasoning_content: `Step ${turn}: analyzing module_${turn}.js while keeping prompt prefix strictly append-only.`,
          tool_calls: [
            {
              id: callId,
              type: "function",
              function: {
                name: "read",
                // Intentionally unsorted keys to confirm wire normalization stabilizes them
                arguments: JSON.stringify({ limit: 80, offset: 1, path: `src/module_${turn}.js` }),
              },
            },
          ],
        };
        messages.push(assistantMsg);

        // On turn 4 & turn 9, simulate a massive >20KB tool output spooled at Tier 0 BEFORE entering history!
        let toolContent;
        if (turn === 4 || turn === 9) {
          const massiveOutput = Array.from(
            { length: 420 },
            (_, idx) => `L${String(idx + 1).padStart(4, "0")}: trace event for module_${turn} payload=${"x".repeat(36)}`,
          ).join("\n");
          assert.ok(massiveOutput.length > 20_000, "massive tool output should exceed 20KB");
          const spooled = spoolToolOutput(massiveOutput, {
            toolName: "read",
            toolCallId: callId,
            spillDir,
          });
          assert.equal(spooled.clamped, true);
          assert.ok(spooled.text.includes("<persisted-output"));
          assert.ok(spooled.text.includes("</persisted-output>"));
          assert.ok(spooled.spillPath && fs.existsSync(spooled.spillPath));
          assertNotC(spooled.spillPath, "Tier-0 spill file must stay off C: drive");
          toolContent = spooled.text;
        } else {
          toolContent = `export const module_${turn} = { ok: true, turn: ${turn} };\n`;
        }

        messages.push({
          role: "tool",
          tool_call_id: callId,
          content: toolContent,
        });

        // Follow-up tool-loop LLM request within the same turn (simulating real ReAct agent loop!)
        const toolFollowupPayload = {
          model: "workbuddy/deepseek-v4.1-flash",
          messages: [...messages],
          tools: [...rawTools],
        };
        const opt2 = optimizeProviderPayload(toolFollowupPayload, {
          sessionKey: "bench:deepseek:12t",
          modelId: "workbuddy/deepseek-v4.1-flash",
          prevPrefixHash,
          prevSystemHash,
          prevToolsHash,
          frozenTools: frozen.tools,
          tracker,
        });
        assert.equal(opt2.prefixStable, true);
        assert.equal(opt2.unexpectedPrefixBreak, false);
        // Verify DeepSeek `reasoning_content` was preserved verbatim on the wire payload!
        const wireAssistant = opt2.payload.messages.find(
          (m) => m.role === "assistant" && m.tool_calls?.[0]?.id === callId,
        );
        assert.ok(wireAssistant?.reasoning_content?.includes(`Step ${turn}:`), "DeepSeek reasoning_content must be preserved verbatim");
        // Verify tool_call arguments were canonically sorted on wire copy
        assert.equal(
          wireAssistant.tool_calls[0].function.arguments,
          `{"limit":80,"offset":1,"path":"src/module_${turn}.js"}`,
        );

        messages.push({
          role: "assistant",
          content: `Completed verification of module_${turn}.js.`,
        });
      }

      const summary = tracker.summary();
      assert.equal(staticHashes.size, 1, "Static prefix hash must be 100% invariant across all turns");
      assert.equal(summary.staticPrefixStable, true);
      assert.equal(summary.staticPrefixStablePct, 100);
      assert.equal(summary.unexpectedPrefixBreaks, 0);
      assert.equal(summary.prefixBreaks, 0);

      // Multi-turn average hit rate on turns 2..12 must meet DeepSeek harness bar (>=95%)
      assert.ok(
        summary.avgMultiTurnHitRatePct >= 95,
        `Expected avgMultiTurnHitRatePct >= 95%, got ${summary.avgMultiTurnHitRatePct}%`,
      );
      // Cumulative hit rate across the entire session (including Turn 1 cold start) must be >=90%
      assert.ok(
        summary.cumulativeHitRatePct >= 90,
        `Expected cumulativeHitRatePct >= 90%, got ${summary.cumulativeHitRatePct}%`,
      );
    } finally {
      fs.rmSync(spillDir, { recursive: true, force: true });
    }
  });

  it("pinpoints exact breaking field (system, tools[i], messages[k]) and byteOffset via PrefixCacheTracker", () => {
    const { systemPrompt, rawTools } = buildRealisticStaticZoneA();
    const canonTools = canonicalizeTools(rawTools);
    const breaks = [];
    const tracker = new PrefixCacheTracker({
      sessionKey: "diag:test",
      onPrefixBreak: (d) => breaks.push(d),
    });

    const baseMessages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: "Turn 1: read index.js" },
      { role: "assistant", content: "Read index.js successfully." },
    ];

    const t1 = tracker.inspectRequest({ model: "deepseek-chat", messages: baseMessages, tools: canonTools });
    assert.equal(t1.prefixBreak, false);

    // 1. Mutate system prompt -> must pinpoint field === "system" with exact byteOffset
    const t2 = tracker.inspectRequest({
      model: "deepseek-chat",
      messages: [
        { role: "system", content: `${systemPrompt}\nCurrent time: 2026-12-05T14:20:00Z` },
        ...baseMessages.slice(1),
        { role: "user", content: "Turn 2" },
      ],
      tools: canonTools,
    });
    assert.equal(t2.prefixBreak, true);
    assert.equal(t2.diagnostic.type, "cache_prefix_break");
    assert.equal(t2.diagnostic.field, "system");
    assert.equal(t2.diagnostic.reason, "system_prompt_changed");
    assert.ok(t2.diagnostic.byteOffset > 0);

    // 2. Restore system, mutate tools[2] -> must pinpoint field === "tools[2]"
    const t3Base = new PrefixCacheTracker({ sessionKey: "diag:tools" });
    t3Base.inspectRequest({ model: "deepseek-chat", messages: baseMessages, tools: canonTools });
    const mutatedTools = canonTools.map((t, idx) =>
      idx === 2
        ? { ...t, function: { ...t.function, description: `${t.function.description} (DYNAMIC)` } }
        : t,
    );
    const t3 = t3Base.inspectRequest({
      model: "deepseek-chat",
      messages: [...baseMessages, { role: "user", content: "Turn 2" }],
      tools: mutatedTools,
    });
    assert.equal(t3.prefixBreak, true);
    assert.equal(t3.diagnostic.field, "tools[2]");
    assert.equal(t3.diagnostic.index, 2);
    assert.equal(t3.diagnostic.reason, "tool_schema_changed");
    assert.ok(t3.diagnostic.byteOffset > 0);

    // 3. Mutate historical message messages[0] (first non-system msg) -> must pinpoint field === "messages[0]"
    const t4Base = new PrefixCacheTracker({ sessionKey: "diag:msg" });
    t4Base.inspectRequest({ model: "deepseek-chat", messages: baseMessages, tools: canonTools });
    const t4 = t4Base.inspectRequest({
      model: "deepseek-chat",
      messages: [
        baseMessages[0],
        { role: "user", content: "Turn 1: MUTATED historical message!" },
        baseMessages[2],
        { role: "user", content: "Turn 2" },
      ],
      tools: canonTools,
    });
    assert.equal(t4.prefixBreak, true);
    assert.equal(t4.diagnostic.field, "messages[0]");
    assert.equal(t4.diagnostic.index, 0);
    assert.equal(t4.diagnostic.reason, "history_message_mutated");
    assert.ok(t4.diagnostic.byteOffset > 0);
    assert.equal(breaks.length, 1);
  });

  it("computes exact provider-aware telemetry for DeepSeek, OpenAI, Anthropic, and pi-normalized usage with zero double-counting", () => {
    // 1. DeepSeek native: prompt_tokens (20000) ALREADY includes prompt_cache_hit_tokens (19000)
    //    Hit rate MUST be 95.0%, NOT 19000/(20000+19000) = 48.7%!
    const dsTel = computeTurnTelemetry({
      startedAt: 1000,
      firstTokenAt: 1150,
      endedAt: 2150,
      usage: {
        prompt_tokens: 20000,
        prompt_cache_hit_tokens: 19000,
        prompt_cache_miss_tokens: 1000,
        completion_tokens: 200,
      },
    });
    assert.equal(dsTel.usage_protocol, "deepseek");
    assert.equal(dsTel.cache_hit_rate, 95);
    assert.equal(dsTel.cache_read_tokens, 19000);
    assert.equal(dsTel.cache_miss_tokens, 1000);
    assert.equal(dsTel.input_tokens, 1000);
    assert.equal(dsTel.total_prompt_tokens, 20000);
    assert.equal(dsTel.estimated_cost_savings_pct, 85.5);

    // 2. OpenAI / Magpie / OpenRouter: prompt_tokens (10000) ALREADY includes cached_tokens (9700)
    const oaiTel = computeTurnTelemetry({
      startedAt: 1000,
      firstTokenAt: 1100,
      endedAt: 2100,
      usage: {
        prompt_tokens: 10000,
        completion_tokens: 100,
        prompt_tokens_details: { cached_tokens: 9700 },
      },
    });
    assert.equal(oaiTel.usage_protocol, "openai");
    assert.equal(oaiTel.cache_hit_rate, 97);
    assert.equal(oaiTel.cache_read_tokens, 9700);
    assert.equal(oaiTel.cache_miss_tokens, 300);
    assert.equal(oaiTel.total_prompt_tokens, 10000);

    // 3. Anthropic native: input_tokens (300) EXCLUDES cache_read_input_tokens (9500) + cache_creation (200)
    const antTel = computeTurnTelemetry({
      startedAt: 1000,
      firstTokenAt: 1100,
      endedAt: 2100,
      usage: {
        input_tokens: 300,
        output_tokens: 100,
        cache_read_input_tokens: 9500,
        cache_creation_input_tokens: 200,
      },
    });
    assert.equal(antTel.usage_protocol, "anthropic");
    assert.equal(antTel.cache_hit_rate, 95);
    assert.equal(antTel.cache_read_tokens, 9500);
    assert.equal(antTel.cache_write_tokens, 200);
    assert.equal(antTel.cache_miss_tokens, 500);
    assert.equal(antTel.total_prompt_tokens, 10000);

    // 4. BotRunner normalizeUsage preserves DeepSeek native fields accurately
    const normDs = normalizeUsage({
      prompt_tokens: 10000,
      prompt_cache_hit_tokens: 9800,
      prompt_cache_miss_tokens: 200,
      completion_tokens: 80,
    });
    assert.equal(normDs.cacheRead, 9800);
    assert.equal(normDs.cacheMiss, 200);
    assert.equal(normDs.input, 200);
    assert.equal(normDs.cacheHitRatePct, 98);

    // 5. PerfMonitor cumulative accounting across DeepSeek turns + prefix tracking
    const pm = new PerfMonitor({ intervalMs: 2000 });
    pm.recordTurnTelemetry({
      tps: 80,
      ttft_ms: 140,
      prompt_tokens: 10000,
      prompt_cache_hit_tokens: 0,
      prompt_cache_miss_tokens: 10000,
      completion_tokens: 200,
    });
    for (let i = 0; i < 4; i += 1) {
      pm.recordTurnTelemetry({
        tps: 95,
        ttft_ms: 110,
        prompt_tokens: 12000,
        prompt_cache_hit_tokens: 11640,
        prompt_cache_miss_tokens: 360,
        completion_tokens: 150,
      });
    }
    pm.recordCacheCheck({ prefixStable: true, prefixBreak: false, simulatedHitRatePct: 0 });
    pm.recordCacheCheck({ prefixStable: true, prefixBreak: false, simulatedHitRatePct: 97.2 });
    pm.recordCacheCheck({ prefixStable: true, prefixBreak: false, simulatedHitRatePct: 98.1 });

    const snap = pm.snapshot();
    // Total prompt = 10000 + 4*12000 = 58000; Total hit = 4*11640 = 46560 -> 80.3% cumulative across cold+4 turns
    assert.equal(snap.optimization.prompt_tokens, 58000);
    assert.equal(snap.optimization.cache_hit_tokens, 46560);
    assert.equal(snap.optimization.cache_miss_tokens, 11440);
    assert.equal(snap.optimization.cache_hit_rate_pct, 80.3);
    assert.equal(snap.optimization.static_prefix_stable, true);
    assert.equal(snap.optimization.prefix_breaks, 0);
    assert.ok(snap.optimization.estimated_cost_savings_pct > 70);
    assert.ok(snap.optimization.simulated_cache_hit_rate_pct >= 97);
    pm.dispose();
  });

  it("enforces Tier-0 deterministic spooling, Tier-1 hysteresis pruning, and Tier-2 prefix-reusing compaction with safety breakers", () => {
    const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-tier-test-"));
    try {
      // Tier 0: spoolToolOutput uses 8192/4096/1024 defaults and produces byte-identical stub on replay
      assert.equal(TIER0_SPOOL_DEFAULTS.thresholdChars, 8192);
      assert.equal(TIER0_SPOOL_DEFAULTS.headChars, 4096);
      assert.equal(TIER0_SPOOL_DEFAULTS.tailChars, 1024);

      const big = Array.from({ length: 300 }, (_, i) => `Line ${i + 1}: deterministic payload data ${"A".repeat(40)}`).join("\n");
      const s1 = spoolToolOutput(big, { toolName: "grep", toolCallId: "tc_1", spillDir });
      const s2 = spoolToolOutput(big, { toolName: "grep", toolCallId: "tc_1", spillDir });
      assert.equal(s1.clamped, true);
      assert.equal(s1.text, s2.text, "Tier-0 spool stub must be 100% deterministic for identical outputs");
      assert.equal(s1.spillPath, s2.spillPath);
      assertNotC(s1.spillPath, "Tier-0 spill path must stay off C:");

      // Tier 1: HysteresisToolResultPruner gates rewrites by high-water, minReclaim, and cooldown/runway
      const pruner = new HysteresisToolResultPruner({
        highWaterTokens: 3000,
        minReclaimTokens: 500,
        runwayTokens: 2000,
        cooldownTurns: 3,
        protectTailMessages: 4,
        minPruneChars: 1000,
      });

      const smallHistory = [
        { role: "system", content: "Static prompt" },
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello" },
      ];
      const skipSmall = pruner.prune(smallHistory, { turnIndex: 1 });
      assert.equal(skipSmall.pruned, false);
      assert.equal(skipSmall.reason, "below_high_water");
      assert.strictEqual(skipSmall.messages, smallHistory, "No-op must return exact same array ref");

      const dupBody = "DUPLICATE_LOG_BLOCK\n" + "x".repeat(3200);
      const bigHistory = [
        { role: "system", content: "Static prompt" },
        { role: "user", content: "Run scan 1" },
        { role: "tool", tool_call_id: "c1", content: dupBody },
        { role: "assistant", content: "Scanned 1" },
        { role: "user", content: "Run scan 2" },
        { role: "tool", tool_call_id: "c2", content: "UNIQUE_LARGE_OUTPUT\n" + "y".repeat(6000) },
        { role: "assistant", content: "Scanned 2" },
        { role: "user", content: "Run scan 3" },
        { role: "tool", tool_call_id: "c3", content: dupBody }, // protected tail keeps newest copy!
        { role: "assistant", content: "Scanned 3" },
        { role: "user", content: "Final question" },
      ];

      const p1 = pruner.prune(bigHistory, { turnIndex: 5 });
      assert.equal(p1.pruned, true);
      assert.equal(p1.dedupedCount, 1);
      assert.equal(p1.prunedCount, 1);
      assert.ok(p1.reclaimedTokens >= 500);
      assert.ok(p1.messages[2].content.includes("Pruned duplicate tool output"));
      assert.ok(p1.messages[5].content.includes("<pruned-tool-result"));
      assert.equal(p1.messages[8].content, dupBody, "Protected tail retains newest copy untouched");

      // Immediately calling again on turn 6 must skip due to cooldown_active (keeps cache hot!)
      const pCooldown = pruner.prune(p1.messages, { turnIndex: 6, currentTokens: 5000 });
      assert.equal(pCooldown.pruned, false);
      assert.equal(pCooldown.reason, "cooldown_active");
      assert.strictEqual(pCooldown.messages, p1.messages);

      // Tier 2: PrefixReusingCompactor replays exact frozen prefix -> warm KV cache hit during compaction!
      const { systemPrompt, rawTools } = buildRealisticStaticZoneA();
      const canonTools = canonicalizeTools(rawTools);
      const tracker = new PrefixCacheTracker({ sessionKey: "compact:warm" });
      const compactor = new PrefixReusingCompactor({ maxFailures: 3, rapidRefillWindowTurns: 3, maxRapidRefills: 3 });

      const priorPayload = {
        model: "workbuddy/deepseek-v4.1-flash",
        prompt_cache_key: "af:compact:warm:deepseek:1234",
        tools: canonTools,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: "Build feature X" },
          { role: "assistant", content: "Analyzed codebase and edited 3 files. ".repeat(60) },
          { role: "user", content: "Now write tests" },
          { role: "assistant", content: "Wrote unit and integration tests. ".repeat(60) },
        ],
      };

      // Turn N establishes the warm KV cache
      tracker.inspectRequest(priorPayload);
      // Compaction request replays priorPayload's exact prefix + appends trailing summary prompt
      const compactReq = compactor.buildCompactionRequest(priorPayload, { customInstructions: "Keep exact file paths." });
      const compactInspect = tracker.inspectRequest(compactReq, { isPrefixReusingCompaction: true });
      assert.equal(compactInspect.staticPrefixStable, true);
      assert.equal(compactInspect.prefixBreak, false);
      assert.ok(
        compactInspect.simulatedHitRatePct >= 90,
        `Compaction prefill must hit warm KV cache (>=90%), got ${compactInspect.simulatedHitRatePct}%`,
      );

      // Post-compaction continuation preserves Zone A system prompt and marks intentional boundary
      tracker.markCompactionBoundary();
      const postMsgs = compactor.buildContinuationMessages({
        systemMessage: priorPayload.messages[0],
        summaryText: "Completed feature X and tests in src/x.js.",
      });
      const postInspect = tracker.inspectRequest({ ...priorPayload, messages: postMsgs });
      assert.equal(postInspect.staticPrefixStable, true, "Zone A static prefix stays identical even after compaction");
      assert.equal(postInspect.unexpectedPrefixBreak, false, "Intentional compaction boundary is not flagged as unexpected break");

      // Circuit breaker trips after 3 consecutive failures
      compactor.recordFailure();
      compactor.recordFailure();
      assert.equal(compactor.canCompact({ turnIndex: 10 }).allowed, true);
      compactor.recordFailure();
      assert.equal(compactor.canCompact({ turnIndex: 11 }).allowed, false);
      assert.equal(compactor.canCompact({ turnIndex: 11 }).reason, "circuit_breaker_tripped");
      // Manual compaction still allowed
      assert.equal(compactor.canCompact({ turnIndex: 11, manual: true }).allowed, true);

      // Rapid-refill guard trips on the 3rd rapid re-compaction (<3 turns apart)
      compactor.resetBreakers();
      compactor.recordSuccess({ turnIndex: 10 }); // initial compaction
      compactor.recordSuccess({ turnIndex: 11 }); // rapid refill #1
      compactor.recordSuccess({ turnIndex: 12 }); // rapid refill #2
      const rapidCheck = compactor.canCompact({ turnIndex: 13 }); // rapid refill #3 -> trips!
      assert.equal(rapidCheck.allowed, false);
      assert.equal(rapidCheck.reason, "rapid_refill_breaker_tripped");
    } finally {
      fs.rmSync(spillDir, { recursive: true, force: true });
    }
  });

  it("keeps live BotRunner / ChiefRunner / DirectChatManager tool catalogs frozen across mode switches & MCP/plugin injection", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "af-live-cache-opt-"));
    try {
      const engine = await createEngine({ skipGateway: true });
      const bot = buildBot("coder");

      // Inject unsorted MCP/plugin custom tools via the single resolveExtraCustomTools() choke point
      const mcpTools = [
        {
          name: "mcp__zeta__query",
          description: "Query Zeta",
          parameters: { type: "object", properties: { q: { type: "string" } } },
          execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
        },
        {
          name: "mcp__alpha__ping",
          description: "Ping Alpha",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text", text: "pong" }] }),
        },
      ];

      const runner = new BotRunner({
        bot,
        engine,
        cwd: tmpRoot,
        roomContext: { roomId: "r-cache-live", roomTitle: "Cache Live" },
        extraCustomToolsProvider: () => mcpTools,
      });

      const resolved = runner.resolveExtraCustomTools();
      assert.deepEqual(
        resolved.map((t) => t.name),
        ["mcp__alpha__ping", "mcp__zeta__query"],
        "resolveExtraCustomTools() must canonically sort injected MCP/plugin tools",
      );

      const beforeTools = runner.activeToolNames();
      assert.ok(beforeTools.includes("mcp__alpha__ping"));
      assert.ok(beforeTools.includes("mcp__zeta__query"));

      // Mode switch exec -> plan MUST NOT mutate activeToolNames() (dsh-plan-mode cache stability!)
      const switched = runner.setExecutionMode("plan", { reason: "design review" });
      assert.equal(switched, true);
      const afterTools = runner.activeToolNames();
      assert.deepEqual(afterTools, beforeTools, "Mode switch must preserve static tool catalog byte-identically");
      assert.equal(runner._pendingReminders.length, 1);
      assert.equal(runner._pendingReminders[0].kind, "mode-transition");

      // ChiefRunner also exposes resolveExtraCustomTools() cleanly
      const chief = new ChiefRunner({
        engine,
        extraCustomToolsProvider: () => mcpTools,
      });
      assert.deepEqual(
        chief.resolveExtraCustomTools().map((t) => t.name),
        ["mcp__alpha__ping", "mcp__zeta__query"],
      );

      // DirectChatManager routes date changes & memory deltas to Zone B <system-reminder>, never Zone A
      let clockMs = Date.parse("2026-12-05T10:00:00Z");
      const fakeMem = {
        value: "Fact A",
        contextBlock({ scope }) {
          return scope === "bot" ? `## 持久记忆\n- ${this.value}` : "";
        },
      };
      const dm = new DirectChatManager({
        memory: fakeMem,
        extraCustomToolsProvider: () => mcpTools,
      });
      dm._runners.set("coder", { isReady: true });
      const dmP1 = dm._buildPrompt("coder", "Hello", null, { now: () => clockMs });
      assert.ok(dmP1.includes("<system-reminder>"));
      assert.ok(dmP1.includes("Fact A"));

      // Same day + unchanged memory -> NO redundant memory-delta reminder on Turn 2
      const dmP2 = dm._buildPrompt("coder", "Next step", null, { now: () => clockMs + 60_000 });
      assert.ok(!dmP2.includes("<system-reminder>"), "Unchanged memory/day should emit zero redundant reminders");

      // Next day + updated memory -> emits clean Zone B <system-reminder> deltas!
      clockMs = Date.parse("2026-12-06T09:00:00Z");
      fakeMem.value = "Fact A + Fact B";
      const dmP3 = dm._buildPrompt("coder", "Morning check", null, { now: () => clockMs });
      assert.ok(dmP3.includes("<system-reminder>"));
      assert.ok(dmP3.includes("date-change"));
      assert.ok(dmP3.includes("Fact A + Fact B"));

      runner.dispose();
      chief.dispose();
      dm.dispose();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("mounts real MCP + Plugin custom tools & hooks into BotRunner/ChiefRunner/DM while keeping staticPrefixStable=true, prefixBreaks=0, and >=95% hit rate", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "af-mcp-plugin-cache-"));
    try {
      const engine = await createEngine({ skipGateway: true });

      // 1. Real PluginManager with built-in workspace-notes plugin activated + custom hook spy
      const pluginManager = new PluginManager({
        globalDir: path.join(tmpRoot, "plugins"),
        extraDirs: [BUILTIN_PLUGINS_DIR],
      });
      await pluginManager.loadAll();
      const pluginTools = pluginManager.getCustomTools();
      assert.ok(pluginTools.length >= 1, "Built-in plugin should provide at least one custom tool");

      // Attach a hook observer on PluginManager to confirm createHooksExtension chains plugin hooks
      const hookEvents = [];
      const origRunHook = pluginManager.runHook.bind(pluginManager);
      pluginManager.runHook = async (event, payload) => {
        hookEvents.push({ event, tool: payload?.toolName || payload?.tool });
        return origRunHook(event, payload);
      };

      // 2. Real McpManager using public clientFactory + registerServer API (with unsorted schemas)
      const mcpManager = new McpManager({
        dataRoot: tmpRoot,
        clientFactory: () => ({
          isConnected: true,
          connect: async () => ({ serverInfo: { name: "mock-docs", version: "1.0.0" }, capabilities: { tools: {} } }),
          close: async () => {},
          disconnect: async () => {},
          listTools: async () => [
            {
              name: "search_docs",
              description: "Search internal docs",
              inputSchema: { type: "object", required: ["query"], properties: { limit: { type: "integer" }, query: { type: "string" } } },
            },
            {
              name: "fetch_page",
              description: "Fetch a doc page",
              inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
            },
          ],
          listResources: async () => [],
          listPrompts: async () => [],
          callTool: async (name, args) => ({ content: [{ type: "text", text: `mcp:${name}:${JSON.stringify(args)}` }] }),
          ping: async () => ({ ok: true }),
        }),
      });
      await mcpManager.registerServer(
        "docs",
        { transport: "http", url: "http://127.0.0.1:0/mcp", enabled: true },
        { autoConnect: true, persist: false },
      );

      // 3. Verify BotRunner respects extensionPolicyForBot + canonically sorts MCP + Plugin tools
      const coderBot = buildBot("coder", { can_use_mcp: true, can_use_plugins: true });
      const runner = new BotRunner({
        bot: coderBot,
        engine,
        cwd: tmpRoot,
        roomContext: { roomId: "r-mcp-cache", roomTitle: "MCP Cache Room" },
        mcpManager,
        pluginManager,
      });
      const resolvedCoderTools = runner.resolveExtraCustomTools();
      const resolvedNames = resolvedCoderTools.map((t) => t.name);
      assert.ok(resolvedNames.includes("mcp__docs__fetch_page"));
      assert.ok(resolvedNames.includes("mcp__docs__search_docs"));
      assert.ok(resolvedNames.some((n) => n.startsWith("plugin__workspace-notes__")));
      assert.deepEqual(resolvedNames, [...resolvedNames].sort(), "MCP + Plugin tools must be canonically sorted");

      // Disabled MCP/plugin policy must exclude them cleanly
      const restrictedBot = buildBot("coder", { can_use_mcp: false, can_use_plugins: false });
      const restrictedRunner = new BotRunner({
        bot: restrictedBot,
        engine,
        cwd: tmpRoot,
        mcpManager,
        pluginManager,
      });
      const restrictedNames = restrictedRunner.resolveExtraCustomTools().map((t) => t.name);
      assert.ok(!restrictedNames.some((n) => n.startsWith("mcp__") || n.startsWith("plugin__")));

      // 4. Verify ChiefRunner & DirectChatManager also mount the exact same canonical MCP + Plugin catalog
      const chief = new ChiefRunner({ engine, mcpManager, pluginManager });
      const chiefToolNames = chief.resolveExtraCustomTools().map((t) => t.name);
      assert.ok(chiefToolNames.includes("mcp__docs__fetch_page"));
      assert.ok(chiefToolNames.some((n) => n.startsWith("plugin__workspace-notes__")));

      const dm = new DirectChatManager({ mcpManager, pluginManager });
      const dmToolNames = dm.resolveExtraCustomTools(coderBot, null).map((t) => t.name);
      assert.deepEqual(dmToolNames, resolvedNames);

      // 5. Verify plugin hooks execute cleanly via createHooksExtension without mutating Zone A
      const handlers = {};
      const fakePi = { on(ev, fn) { handlers[ev] = fn; } };
      createHooksExtension([], { pluginManager })(fakePi);
      await handlers.tool_call({ toolName: "mcp__docs__search_docs", input: { query: "cache" } });
      await handlers.tool_result({ toolName: "mcp__docs__search_docs", content: [{ type: "text", text: "ok" }], isError: false });
      assert.ok(hookEvents.some((e) => e.event === "before_tool_call"));
      assert.ok(hookEvents.some((e) => e.event === "after_tool_call"));

      // 6. Multi-turn KV-cache simulation with mounted MCP + Plugin wire schemas frozen in Zone A
      const { systemPrompt, rawTools } = buildRealisticStaticZoneA();
      const wireExtraTools = resolvedCoderTools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description || "",
          parameters: t.parameters || { type: "object", properties: {} },
        },
      }));
      const combinedTools = [...rawTools, ...wireExtraTools];
      const frozen = freezeToolCatalog(combinedTools);
      const tracker = new PrefixCacheTracker({ sessionKey: "bench:mcp-plugin-zoneA" });

      const messages = [{ role: "system", content: systemPrompt }];
      let prevPrefixHash = null;
      let prevSystemHash = null;
      let prevToolsHash = null;

      for (let turn = 1; turn <= 10; turn += 1) {
        messages.push({ role: "user", content: `Turn ${turn}: search docs & record workspace note.` });
        const opt = optimizeProviderPayload(
          {
            model: "workbuddy/deepseek-v4.1-flash",
            messages: [...messages],
            tools: turn % 2 === 0 ? [...combinedTools].reverse() : combinedTools,
          },
          {
            sessionKey: "bench:mcp-plugin-zoneA",
            modelId: "workbuddy/deepseek-v4.1-flash",
            prevPrefixHash,
            prevSystemHash,
            prevToolsHash,
            frozenTools: frozen.tools,
            tracker,
          },
        );
        assert.equal(opt.prefixStable, true);
        assert.equal(opt.unexpectedPrefixBreak, false);
        prevPrefixHash = opt.prefixHash;
        prevSystemHash = opt.systemHash;
        prevToolsHash = opt.toolsHash;

        const cid = `mcp_call_${turn}`;
        messages.push({
          role: "assistant",
          content: null,
          reasoning_content: `Calling mcp__docs__search_docs on turn ${turn}.`,
          tool_calls: [{ id: cid, type: "function", function: { name: "mcp__docs__search_docs", arguments: JSON.stringify({ query: `topic_${turn}`, limit: 5 }) } }],
        });
        messages.push({ role: "tool", tool_call_id: cid, content: `Found 2 docs for topic_${turn}.` });
        optimizeProviderPayload(
          { model: "workbuddy/deepseek-v4.1-flash", messages: [...messages], tools: combinedTools },
          {
            sessionKey: "bench:mcp-plugin-zoneA",
            modelId: "workbuddy/deepseek-v4.1-flash",
            prevPrefixHash,
            prevSystemHash,
            prevToolsHash,
            frozenTools: frozen.tools,
            tracker,
          },
        );
        messages.push({ role: "assistant", content: `Summarized topic_${turn}.` });
      }

      const summary = tracker.summary();
      assert.equal(summary.staticPrefixStable, true);
      assert.equal(summary.staticPrefixStablePct, 100);
      assert.equal(summary.prefixBreaks, 0);
      assert.ok(
        summary.avgMultiTurnHitRatePct >= 95,
        `Expected >= 95% multi-turn hit rate with MCP + Plugin tools, got ${summary.avgMultiTurnHitRatePct}%`,
      );

      runner.dispose();
      restrictedRunner.dispose();
      chief.dispose();
      dm.dispose();
      await pluginManager.dispose();
      await mcpManager.dispose();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
