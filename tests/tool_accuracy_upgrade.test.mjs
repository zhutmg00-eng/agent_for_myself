/**
 * Tests for Tool Calling Optimizations:
 *   - MCP & Plugin tool name alias/qualified/bare resolution
 *   - Schema-aware arg coercion (objects, arrays, item coercion, booleans, unknown-param fuzzy mapping)
 *   - Pre-execution schema validation (`validateToolArguments`)
 *   - Structured schema & MCP/plugin error enrichment (`enrichToolError`)
 *   - Read-only / idempotent / parallel-safe classification (`classifyToolSafety`)
 *   - Deterministic KV-cache-friendly schema normalization (`normalizeToolSchema`, `normalizeToolDefinitions`)
 *   - Toolsets (`mcp`, `plugins`, `filterDynamicTools`), Archetypes (`extensionPolicyForBot`), Approval & Room Tools
 */
import { TEST_DATA_ROOT, TEST_DB_DIR, onCleanup } from "./_helpers/env.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import {
  resolveToolName,
  repairToolArguments,
  validateToolArguments,
  enrichToolError,
  classifyToolSafety,
  isReadOnlyTool,
  isParallelSafeTool,
  isConcurrencySafeTool,
  partitionToolCallsForBatching,
  validateSafeWindowsPath,
  wrapToolUseError,
  safeExecuteTool,
  backfillOrphanToolUses,
  normalizeToolSchema,
  normalizeToolDefinitions,
  ToolLoopGuard,
} from "../src/engine/tool_accuracy.js";
import { checkToolCall } from "../src/hooks.js";
import { stableStringify } from "../src/engine/cache_optimizer.js";
import { isKnownToolset, isDynamicToolset, filterDynamicTools } from "../src/toolsets.js";
import { buildBot, extensionPolicyForBot } from "../src/engine/archetypes.js";
import { Store } from "../src/store.js";
import { createApproval } from "../src/approval.js";
import { createRoomTools } from "../src/rooms/tools.js";

describe("Tool Calling Upgrade — MCP/Plugin Resolution, Schema Coercion & Validation", () => {
  it("resolves MCP and plugin qualified names and unique bare names without guessing ambiguous ones", () => {
    const active = [
      "read",
      "mcp__github__list_issues",
      "mcp__github__search",
      "mcp__docs__search",
      "plugin__notes__save_note",
    ];

    assert.equal(resolveToolName("github.list_issues", active).name, "mcp__github__list_issues");
    assert.equal(resolveToolName("mcp:github:list_issues", active).name, "mcp__github__list_issues");
    assert.equal(resolveToolName("github/list_issues", active).name, "mcp__github__list_issues");
    assert.equal(resolveToolName("list_issues", active).name, "mcp__github__list_issues");
    assert.equal(resolveToolName("list_issues", active).strategy, "mcp_bare_unique");

    assert.equal(resolveToolName("plugin:notes:save_note", active).name, "plugin__notes__save_note");
    assert.equal(resolveToolName("notes.save_note", active).name, "plugin__notes__save_note");
    assert.equal(resolveToolName("save_note", active).name, "plugin__notes__save_note");
    assert.equal(resolveToolName("save_note", active).strategy, "plugin_bare_unique");

    // Ambiguous bare `search` matches both github & docs -> MUST NOT auto-repair blindly!
    const ambig = resolveToolName("search", active);
    assert.equal(ambig.repaired, false);
    assert.deepEqual(ambig.candidates, ["mcp__docs__search", "mcp__github__search"]);
  });

  it("coerces stringified JSON objects/arrays, item types, booleans, and fuzzy-maps unknown parameter keys", () => {
    const schema = {
      type: "object",
      required: ["server_name", "filters", "ids", "dry_run"],
      properties: {
        server_name: { type: "string" },
        filters: {
          type: "object",
          properties: {
            limit: { type: "integer" },
            active: { type: "boolean" },
          },
        },
        ids: {
          type: "array",
          items: { type: "integer" },
        },
        dry_run: { type: "boolean" },
        output_format: { type: "string", enum: ["json", "markdown"] },
      },
      additionalProperties: false,
    };

    const repaired = repairToolArguments(
      "mcp__api__query",
      {
        serverName: "prod-1", // camelCase -> snake_case
        fitlers: '{"limit": "25", "active": "yes"}', // typo + stringified JSON object + nested coercion
        ids: '["10", "20", "30"]', // stringified JSON array + integer items
        dryRun: "no", // camelCase + yes/no boolean
        output_format: "json",
      },
      schema,
    );

    assert.equal(repaired.repaired, true);
    assert.equal(repaired.args.server_name, "prod-1");
    assert.deepEqual(repaired.args.filters, { limit: 25, active: true });
    assert.deepEqual(repaired.args.ids, [10, 20, 30]);
    assert.equal(repaired.args.dry_run, false);

    const check = validateToolArguments("mcp__api__query", repaired.args, schema);
    assert.equal(check.valid, true);
    assert.deepEqual(check.errors, []);
  });

  it("validates arguments pre-execution and enriches schema / MCP / plugin errors for 1-turn self-correction", () => {
    const schema = {
      type: "object",
      required: ["action", "key"],
      properties: {
        action: { type: "string", enum: ["set", "get", "delete"] },
        key: { type: "string" },
        value: { type: "string" },
      },
      additionalProperties: false,
    };

    const v = validateToolArguments("plugin__notes__note", { action: "SET", ky: "a", extraBad: 1 }, schema);
    assert.equal(v.valid, false);
    assert.deepEqual(v.missingRequired, ["key"]);
    assert.equal(v.suggestions.action, "set");
    assert.equal(v.suggestions.ky, "key");

    const enrichedSchema = enrichToolError({
      toolName: "plugin__notes__note",
      args: { action: "SET" },
      errorText: "Validation failed: invalid arguments",
      toolSchema: schema,
    });
    assert.ok(enrichedSchema.includes("Missing required parameter \"key\""));
    assert.ok(enrichedSchema.includes("action*:string=set|get|delete"));
    assert.ok(enrichedSchema.includes("<tool_recovery_hint>"));

    // Ambiguous bare MCP tool error enrichment
    const enrichedAmbig = enrichToolError({
      toolName: "search",
      errorText: "Tool search not found",
      activeTools: ["mcp__docs__search", "mcp__github__search"],
    });
    assert.ok(enrichedAmbig.includes("mcp__docs__search"));
    assert.ok(enrichedAmbig.includes("mcp__github__search"));

    // MCP disconnect hint
    const enrichedMcp = enrichToolError({
      toolName: "mcp__db__query",
      errorText: "MCP server \"db\" disconnected",
    });
    assert.ok(enrichedMcp.includes("MCP"));

    // Loop guard gives external-tool-specific hint for MCP tools
    const guard = new ToolLoopGuard({ maxConsecutive: 2 });
    assert.equal(guard.check("mcp__db__query", { sql: "SELECT 1" }).blocked, false);
    const second = guard.check("mcp__db__query", { sql: "SELECT 1" });
    assert.equal(second.blocked, true);
    assert.ok(second.reason.includes("外部扩展"));
  });

  it("classifies read-only/idempotent/parallel-safe tools and normalizes schemas deterministically for KV-cache stability", () => {
    assert.equal(isReadOnlyTool("read"), true);
    assert.equal(isParallelSafeTool("grep"), true);
    assert.equal(isReadOnlyTool("write"), false);
    assert.equal(isParallelSafeTool("bash"), false);

    // MCP annotations
    const mcpRo = classifyToolSafety("mcp__docs__get", { annotations: { readOnlyHint: true } });
    assert.deepEqual(mcpRo, {
      readOnly: true,
      idempotent: true,
      parallelSafe: true,
      isConcurrencySafe: true,
      category: "mcp",
    });
    assert.equal(isConcurrencySafeTool("mcp__docs__get", { annotations: { readOnlyHint: true } }), true);

    const mcpDestructive = classifyToolSafety("mcp__db__drop", { annotations: { destructiveHint: true } });
    assert.equal(mcpDestructive.readOnly, false);
    assert.equal(mcpDestructive.parallelSafe, false);

    // Unannotated MCP tool defaults conservatively
    const mcpDefault = classifyToolSafety("mcp__db__exec");
    assert.equal(mcpDefault.readOnly, false);
    assert.equal(mcpDefault.parallelSafe, false);

    // Deterministic KV-cache normalization
    const a = normalizeToolDefinitions([
      {
        name: "zeta",
        description: "Run   zeta\n\n\nwith   spaces  ",
        parameters: {
          $schema: "http://json-schema.org/draft-07/schema#",
          examples: [{ b: 1 }],
          required: ["z", "a"],
          properties: {
            z: { description: "  Z   prop ", type: "string" },
            a: { type: "number" },
          },
          type: "object",
        },
      },
      {
        name: "alpha",
        description: "Alpha tool",
        parameters: { properties: { x: { type: "boolean" } } },
      },
    ]);

    const b = normalizeToolDefinitions([
      {
        name: "alpha",
        description: "Alpha tool",
        parameters: { type: "object", properties: { x: { type: "boolean" } } },
      },
      {
        name: "zeta",
        description: "Run zeta\n\nwith spaces",
        parameters: {
          type: "object",
          properties: {
            a: { type: "number" },
            z: { type: "string", description: "Z prop" },
          },
          required: ["a", "z"],
        },
      },
    ]);

    assert.deepEqual(a.map((t) => t.name), ["alpha", "zeta"]);
    assert.equal(stableStringify(a), stableStringify(b));
    assert.equal(a[1].parameters.$schema, undefined);
    assert.equal(a[1].parameters.examples, undefined);
    assert.deepEqual(a[1].parameters.required, ["a", "z"]);

    const norm = normalizeToolSchema({ $id: "tmp", properties: { b: { type: "string" }, a: { type: "string" } } });
    assert.deepEqual(Object.keys(norm.properties), ["a", "b"]);
    assert.equal(norm.$id, undefined);
  });

  it("integrates MCP & Plugins cleanly into toolsets, archetypes, approval, and createRoomTools", () => {
    // Toolsets
    assert.equal(isKnownToolset("mcp"), true);
    assert.equal(isKnownToolset("plugins"), true);
    assert.equal(isDynamicToolset("mcp"), true);
    assert.equal(isDynamicToolset("plugins"), true);

    const mockTools = [
      { name: "mcp__srv__read", metadata: { source: "mcp", readOnly: true } },
      { name: "mcp__srv__write", metadata: { source: "mcp", readOnly: false } },
      { name: "plugin__p1__note", metadata: { source: "plugin", readOnly: false } },
    ];
    assert.deepEqual(
      filterDynamicTools(mockTools, { disabledToolsets: ["mcp"] }).map((t) => t.name),
      ["plugin__p1__note"],
    );
    assert.deepEqual(
      filterDynamicTools(mockTools, { readOnly: true }).map((t) => t.name),
      ["mcp__srv__read"],
    );

    // Archetypes extension policy
    const coder = buildBot("coder");
    assert.equal(extensionPolicyForBot(coder).mcp, true);
    assert.equal(extensionPolicyForBot({ ...coder, disabled_toolsets: ["mcp"] }).mcp, false);
    const boss = buildBot("boss");
    assert.equal(extensionPolicyForBot(boss).mcp, false);
    assert.equal(extensionPolicyForBot(boss, { can_use_mcp: true }).mcp, true);

    // Approval classification for MCP & Plugin tools
    const store = new Store(path.join(TEST_DB_DIR, "approval-mcp.db"));
    onCleanup(() => store.close());
    const approval = createApproval({ store });
    approval.setMode("smart");

    const mutMcp = approval.evaluate({ tool: "mcp__github__create_issue", input: { title: "bug" } });
    assert.equal(mutMcp.decision, "ask");
    assert.equal(mutMcp.patternKey, "mcp:github:create_issue");

    const roMcp = approval.evaluate({
      tool: "mcp__github__list_issues",
      input: {},
      ctx: { toolMeta: { readOnly: true } },
    });
    assert.equal(roMcp.decision, "allow");

    const roPlugin = approval.evaluate({
      tool: "plugin__notes__list",
      input: {},
      ctx: { toolMeta: { readOnly: true } },
    });
    assert.equal(roPlugin.decision, "allow");
    assert.equal(roPlugin.patternKey, "plugin:notes:list");

    // createRoomTools mounts MCP + Plugin tools when passed
    const fakeRoom = {
      room_id: "r-ext",
      owner_id: "boss",
      isOwner: () => false,
      listMembers: () => [],
      botArchetype: () => "coder",
    };
    const fakeMcp = {
      getCustomTools: () => [
        { name: "mcp__demo__ping", description: "Ping", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
      ],
    };
    const fakePlug = {
      getCustomTools: () => [
        { name: "plugin__demo__hello", description: "Hello", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "hi" }] }) },
      ],
    };
    const roomTools = createRoomTools({
      room: fakeRoom,
      botId: "coder",
      permissions: { can_use_mcp: true, can_use_plugins: true },
      mcpManager: fakeMcp,
      pluginManager: fakePlug,
    });
    assert.ok(roomTools.some((t) => t.name === "mcp__demo__ping"));
    assert.ok(roomTools.some((t) => t.name === "plugin__demo__hello"));
  });

  it("supports self-healing <tool_use_error> wrapping, orphan tool_use backfill, concurrency batching, and Windows DOS/ADS path guards", async () => {
    // 1. Self-healing <tool_use_error> wrapping (never crashes loop)
    const crashingTool = {
      name: "mcp__db__query",
      parameters: { type: "object", required: ["sql"], properties: { sql: { type: "string" } } },
      execute: async () => {
        throw new Error('MCP server "db" disconnected');
      },
    };
    const healed = await safeExecuteTool(crashingTool, "tc-err", {});
    assert.equal(healed.isError, true);
    assert.equal(healed.details.selfHealed, true);
    assert.ok(healed.content[0].text.startsWith("<tool_use_error>"));
    assert.ok(healed.content[0].text.includes("</tool_use_error>"));
    assert.ok(healed.content[0].text.includes("<tool_recovery_hint>"));

    const wrappedDirect = wrapToolUseError(new Error("boom"), { toolName: "read" });
    assert.equal(wrappedDirect.isError, true);
    assert.ok(wrappedDirect.content[0].text.includes("<tool_use_error>boom</tool_use_error>"));

    // 2. Orphan tool_use backfill (OpenAI + Anthropic + pi styles)
    const history = [
      { role: "user", content: "Check files" },
      {
        role: "assistant",
        tool_calls: [
          { id: "call_ok", type: "function", function: { name: "read", arguments: "{}" } },
          { id: "call_orphan", type: "function", function: { name: "bash", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_ok", content: "ok" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_orphan", name: "mcp__docs__search", input: {} }],
      },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "pi_orphan", name: "grep", arguments: {} }],
      },
    ];
    const fixed = backfillOrphanToolUses(history);
    assert.equal(fixed.backfilledCount, 3);
    assert.deepEqual(fixed.orphanIds, ["call_orphan", "tu_orphan", "pi_orphan"]);
    assert.ok(fixed.messages.some((m) => m.role === "tool" && m.tool_call_id === "call_orphan" && m.content.includes("<tool_use_error>")));
    assert.ok(
      fixed.messages.some(
        (m) => m.role === "user" && Array.isArray(m.content) && m.content[0]?.tool_use_id === "tu_orphan" && m.content[0]?.is_error === true,
      ),
    );
    assert.ok(fixed.messages.some((m) => m.role === "toolResult" && m.toolCallId === "pi_orphan" && m.isError === true));

    // Re-running backfill on already-repaired history is idempotent (0 new orphans)
    const secondPass = backfillOrphanToolUses(fixed.messages);
    assert.equal(secondPass.backfilledCount, 0);

    // 3. Concurrency-safe batch partitioning
    const registry = new Map([
      ["mcp__docs__get", { name: "mcp__docs__get", annotations: { readOnlyHint: true } }],
      ["mcp__docs__write", { name: "mcp__docs__write", annotations: { destructiveHint: true } }],
    ]);
    const batches = partitionToolCallsForBatching(
      [
        { id: "1", name: "read" },
        { id: "2", name: "grep" },
        { id: "3", name: "mcp__docs__get" },
        { id: "4", name: "edit" },
        { id: "5", name: "ls" },
        { id: "6", name: "mcp__docs__write" },
      ],
      registry,
    );
    assert.equal(batches.length, 4);
    assert.equal(batches[0].parallel, true);
    assert.deepEqual(batches[0].calls.map((c) => c.id), ["1", "2", "3"]);
    assert.equal(batches[1].parallel, false);
    assert.deepEqual(batches[1].calls.map((c) => c.id), ["4"]);
    assert.equal(batches[2].parallel, true);
    assert.deepEqual(batches[2].calls.map((c) => c.id), ["5"]);
    assert.equal(batches[3].parallel, false);
    assert.deepEqual(batches[3].calls.map((c) => c.id), ["6"]);

    // 4. Windows DOS reserved name & NTFS ADS path guard (+ hooks.js enforcement)
    assert.equal(validateSafeWindowsPath("D:\\work\\app.js").safe, true);
    assert.equal(validateSafeWindowsPath("D:\\work\\NUL").code, "DOS_RESERVED");
    assert.equal(validateSafeWindowsPath("src/con.txt").code, "DOS_RESERVED");
    assert.equal(validateSafeWindowsPath("D:\\work\\COM1\\file.js").code, "DOS_RESERVED");
    assert.equal(validateSafeWindowsPath("D:\\work\\notes.txt:hidden").code, "NTFS_ADS");
    assert.equal(validateSafeWindowsPath("D:\\work\\notes.txt::$DATA").code, "NTFS_ADS");
    assert.equal(validateSafeWindowsPath("D:\\work\\trail.").code, "INVALID_SEGMENT");

    const blockedDos = checkToolCall({ toolName: "write", input: { path: "D:\\work\\CON.txt" } }, []);
    assert.equal(blockedDos?.block, true);
    assert.match(blockedDos.reason, /DOS 保留设备名/);

    const blockedAds = checkToolCall({ toolName: "edit", input: { path: "D:\\work\\a.js:stream" } }, []);
    assert.equal(blockedAds?.block, true);
    assert.match(blockedAds.reason, /NTFS 备用数据流/);

    // Extended / UNC C: bypass paths blocked at hooks layer via isCDrivePath
    const blockedExtC = checkToolCall({ toolName: "write", input: { path: "\\\\?\\C:\\Windows\\evil.txt" } }, []);
    assert.equal(blockedExtC?.block, true);
    assert.match(blockedExtC.reason, /C 盘/);

    const blockedUncC = checkToolCall({ toolName: "edit", input: { path: "\\\\localhost\\c$\\evil.txt" } }, []);
    assert.equal(blockedUncC?.block, true);
    assert.match(blockedUncC.reason, /C 盘/);
  });
});
