/**
 * Comprehensive unit + integration tests for Native MCP (stdio + Streamable HTTP/SSE)
 * and the Plugin Architecture (manifest, discovery, lifecycle, fault isolation, permissions, hooks, routes).
 */
import { TEST_DATA_ROOT, testPath, onCleanup } from "./_helpers/env.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import {
  McpManager,
  McpClient,
  StdioMcpTransport,
  HttpMcpTransport,
  canonicalMcpToolName,
  parseMcpToolName,
  expandEnvString,
  handleMcpRoute,
  getMcpCustomTools,
  getMcpStatusSnapshot,
} from "../src/mcp/index.js";

import {
  PluginManager,
  validateManifest,
  PluginPermissionError,
  BUILTIN_PLUGINS_DIR,
  handlePluginRoute,
  getPluginCustomTools,
  runPluginHook,
} from "../src/plugins/index.js";

import { createHooksExtension } from "../src/hooks.js";
import { stableStringify } from "../src/engine/cache_optimizer.js";

/** Write a real local stdio MCP mock server script inside TEST_DATA_ROOT. */
function writeMockStdioMcpServer(filename = "mock-mcp-stdio.mjs") {
  const scriptPath = testPath("fixtures", filename);
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(
    scriptPath,
    `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return; // notification

  if (req.method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: "2025-03-26",
        serverInfo: { name: "mock-stdio-server", version: "1.2.3" },
        capabilities: { tools: {}, resources: {}, prompts: {} },
      },
    });
  }
  if (req.method === "ping") {
    return send({ jsonrpc: "2.0", id: req.id, result: {} });
  }
  if (req.method === "tools/list") {
    // Intentionally return unsorted tools + unsorted schema keys to verify canonical sorting!
    return send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [
          {
            name: "write_entry",
            description: "Write a value",
            annotations: { destructiveHint: true },
            inputSchema: {
              required: ["value", "key"],
              properties: { value: { type: "string" }, key: { type: "string" } },
              type: "object",
            },
          },
          {
            name: "echo_env",
            description: "Echo message and isolated env info",
            annotations: { readOnlyHint: true, idempotentHint: true },
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
          {
            name: "fail_tool",
            description: "Always returns an MCP tool error",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
  }
  if (req.method === "tools/call") {
    const { name, arguments: args } = req.params || {};
    if (name === "echo_env") {
      return send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                echo: args?.text || "",
                customToken: process.env.MOCK_TOKEN || "",
                tempDir: process.env.TEMP || "",
              }),
            },
          ],
          isError: false,
        },
      });
    }
    if (name === "write_entry") {
      return send({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "wrote:" + args?.key + "=" + args?.value }] },
      });
    }
    if (name === "fail_tool") {
      return send({
        jsonrpc: "2.0",
        id: req.id,
        result: { content: [{ type: "text", text: "boom from mcp tool" }], isError: true },
      });
    }
    return send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Unknown tool: " + name } });
  }
  if (req.method === "resources/list") {
    return send({
      jsonrpc: "2.0",
      id: req.id,
      result: { resources: [{ uri: "memo://readme", name: "Readme", mimeType: "text/plain" }] },
    });
  }
  if (req.method === "resources/read") {
    return send({
      jsonrpc: "2.0",
      id: req.id,
      result: { contents: [{ uri: req.params?.uri, text: "Hello MCP Resource!" }] },
    });
  }
  if (req.method === "prompts/list") {
    return send({
      jsonrpc: "2.0",
      id: req.id,
      result: { prompts: [{ name: "summarize", description: "Summarize text" }] },
    });
  }
  if (req.method === "prompts/get") {
    return send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        description: "Summary prompt",
        messages: [{ role: "user", content: { type: "text", text: "Summarize: " + (req.params?.arguments?.topic || "") } }],
      },
    });
  }
  send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } });
});
`,
    "utf8",
  );
  return scriptPath;
}

/** Start a local Streamable HTTP / SSE mock MCP server on an ephemeral 127.0.0.1 port. */
async function startMockHttpMcpServer() {
  const seenSessions = [];
  const seenAuth = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    seenAuth.push(req.headers["authorization"] || "");
    const incomingSid = req.headers["mcp-session-id"] || null;
    if (incomingSid) seenSessions.push(incomingSid);

    let msg;
    try {
      msg = JSON.parse(bodyText);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "bad json" }));
      return;
    }

    if (msg.id === undefined) {
      // Notification -> 202 Accepted
      res.writeHead(202, { "Mcp-Session-Id": "sess-http-42" });
      res.end();
      return;
    }

    if (msg.method === "initialize") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Mcp-Session-Id": "sess-http-42",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2025-03-26",
            serverInfo: { name: "mock-http-server", version: "2.0.0" },
            capabilities: { tools: {} },
          },
        }),
      );
      return;
    }

    if (msg.method === "ping") {
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sess-http-42" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      return;
    }

    if (msg.method === "tools/list") {
      // Respond via SSE (text/event-stream) to verify Streamable HTTP SSE frame parsing!
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Mcp-Session-Id": "sess-http-42",
      });
      const notif = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } });
      const reply = JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "search_docs",
              description: "Search remote docs via SSE",
              annotations: { readOnlyHint: true },
              inputSchema: {
                type: "object",
                required: ["query"],
                properties: { query: { type: "string" } },
              },
            },
          ],
        },
      });
      res.end(`event: message\ndata: ${notif}\n\nevent: message\ndata: ${reply}\n\n`);
      return;
    }

    if (msg.method === "tools/call") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Mcp-Session-Id": "sess-http-42" });
      const reply = JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: `doc-hit:${msg.params?.arguments?.query || ""}` }],
        },
      });
      res.end(`data: ${reply}\n\n`);
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/mcp`;
  return {
    url,
    seenSessions,
    seenAuth,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Invoke an HTTP route handler in-process against a tiny ephemeral server. */
async function callRoute(routeHandler, method, reqPath, body = null) {
  const srv = http.createServer(async (req, res) => {
    const handled = await routeHandler(req, res, new URL(req.url, "http://127.0.0.1").pathname);
    if (!handled) {
      res.writeHead(404);
      res.end("not handled");
    }
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
      method,
      headers: body !== null ? { "Content-Type": "application/json" } : {},
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: res.status, json, text };
  } finally {
    await new Promise((resolve) => srv.close(() => resolve()));
  }
}

describe("Native MCP Client & Manager (stdio + Streamable HTTP/SSE)", () => {
  it("runs full MCP lifecycle over real local stdio subprocess with D: env isolation & canonical tool ordering", async () => {
    const scriptPath = writeMockStdioMcpServer();
    process.env.TEST_MCP_SECRET = "tok-xyz-99";
    onCleanup(() => { delete process.env.TEST_MCP_SECRET; });

    assert.equal(expandEnvString("Bearer ${TEST_MCP_SECRET}"), "Bearer tok-xyz-99");
    assert.equal(expandEnvString("${MISSING_VAR_ABC:-fallback}"), "fallback");
    assert.equal(canonicalMcpToolName("my-server", "echo.env"), "mcp__my-server__echo_env");
    assert.deepEqual(parseMcpToolName("mcp__my-server__echo_env"), { server: "my-server", tool: "echo_env" });

    // Direct McpClient lifecycle check (resources, prompts, ping, tools)
    const client = new McpClient({
      name: "direct-stdio",
      config: {
        transport: "stdio",
        command: process.execPath,
        args: [scriptPath],
        env: { MOCK_TOKEN: "${TEST_MCP_SECRET}" },
      },
    });
    try {
      const init = await client.connect();
      assert.equal(init.serverInfo.name, "mock-stdio-server");

      const ping = await client.ping();
      assert.equal(ping.ok, true);

      const resources = await client.listResources();
      assert.equal(resources.length, 1);
      const readRes = await client.readResource("memo://readme");
      assert.equal(readRes.contents[0].text, "Hello MCP Resource!");

      const prompts = await client.listPrompts();
      assert.equal(prompts[0].name, "summarize");
      const gotPrompt = await client.getPrompt("summarize", { topic: "MCP" });
      assert.ok(gotPrompt.messages[0].content.text.includes("MCP"));
    } finally {
      await client.close();
    }

    // McpManager config loading (global + project override) + deterministic custom tools + toggle/reload
    const dataRoot = testPath("mcp-stdio-root");
    const projectDir = testPath("mcp-stdio-proj");
    fs.mkdirSync(path.join(projectDir, ".fusion"), { recursive: true });
    fs.mkdirSync(dataRoot, { recursive: true });

    fs.writeFileSync(
      path.join(dataRoot, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          localfs: {
            command: process.execPath,
            args: [scriptPath],
            env: { MOCK_TOKEN: "${TEST_MCP_SECRET}" },
          },
        },
      }),
      "utf8",
    );

    const mgr = new McpManager({ dataRoot });
    onCleanup(() => mgr.dispose());

    mgr.loadConfig({ projectDir });
    const connResults = await mgr.connectAll();
    assert.equal(connResults.length, 1);
    assert.equal(connResults[0].ok, true);

    const tools = getMcpCustomTools({ manager: mgr, botId: "coder" });
    // Must be deterministically sorted by canonical name
    assert.deepEqual(
      tools.map((t) => t.name),
      ["mcp__localfs__echo_env", "mcp__localfs__fail_tool", "mcp__localfs__write_entry"],
    );

    // Schema keys must be recursively sorted for KV-cache stability
    const writeTool = tools.find((t) => t.name === "mcp__localfs__write_entry");
    assert.deepEqual(writeTool.parameters.required, ["key", "value"]);
    assert.deepEqual(Object.keys(writeTool.parameters.properties), ["key", "value"]);

    // Execute read-only tool and verify D: env isolation (never C: TEMP!)
    const echoTool = tools.find((t) => t.name === "mcp__localfs__echo_env");
    const echoRes = await echoTool.execute("tc-1", { text: "hello" });
    const parsed = JSON.parse(echoRes.content[0].text);
    assert.equal(parsed.echo, "hello");
    assert.equal(parsed.customToken, "tok-xyz-99");
    assert.ok(!/^c:/i.test(parsed.tempDir), `MCP child TEMP must not be on C:, got ${parsed.tempDir}`);

    // readOnly filtering must exclude destructive tools
    const roTools = getMcpCustomTools({ manager: mgr, readOnly: true });
    assert.deepEqual(roTools.map((t) => t.name), ["mcp__localfs__echo_env"]);

    // MCP isError: true should throw an Error with isToolError
    const failTool = tools.find((t) => t.name === "mcp__localfs__fail_tool");
    await assert.rejects(() => failTool.execute("tc-2", {}), /boom from mcp tool/);

    // Disable -> disconnects and removes tools; Re-enable -> reconnects
    await mgr.setEnabled("localfs", false);
    assert.equal(getMcpCustomTools({ manager: mgr }).length, 0);
    assert.equal(getMcpStatusSnapshot(mgr).connectedServers, 0);

    await mgr.setEnabled("localfs", true);
    assert.equal(getMcpCustomTools({ manager: mgr }).length, 3);
    assert.equal(getMcpStatusSnapshot(mgr).connectedServers, 1);

    // Regression: getCustomTools({ projectDir }) MUST be strictly read-only and never evict project MCP servers
    const projOnlyDir = testPath("mcp-proj-only");
    fs.mkdirSync(path.join(projOnlyDir, ".fusion"), { recursive: true });
    fs.writeFileSync(
      path.join(projOnlyDir, ".fusion", "mcp.json"),
      JSON.stringify({ mcpServers: { projonly: { command: process.execPath, args: [scriptPath] } } }),
      "utf8",
    );
    mgr.loadConfig({ projectDir: projOnlyDir });
    await mgr.connect("projonly");
    assert.equal(mgr.getServerSnapshot("projonly")?.state, "connected");
    // Calling getCustomTools with a different projectDir must NOT evict or disconnect projonly
    const afterOtherProj = mgr.getCustomTools({ projectDir: testPath("some-other-project") });
    assert.ok(afterOtherProj.some((t) => t.name === "mcp__projonly__echo_env"));
    assert.equal(mgr.getServerSnapshot("projonly")?.state, "connected");

    await mgr.dispose();
  });

  it("handles SSE CRLF split across chunk boundaries cleanly in HttpMcpTransport", async () => {
    const encoder = new TextEncoder();
    const received = [];
    const transport = new HttpMcpTransport({
      url: "http://127.0.0.1:9999/mcp",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "text/event-stream", "mcp-session-id": "split-sid" }),
        body: new ReadableStream({
          start(controller) {
            // Split \r\n\r\n right across chunk boundaries
            controller.enqueue(encoder.encode('data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\r'));
            controller.enqueue(encoder.encode("\n\r"));
            controller.enqueue(encoder.encode('\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}\r\n\r\n'));
            controller.close();
          },
        }),
      }),
    });
    transport.onMessage = (m) => received.push(m);
    await transport.start();
    await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(received.length, 2);
    assert.equal(received[0].id, 1);
    assert.equal(received[1].id, 2);
    assert.equal(transport.sessionId, "split-sid");
  });

  it("supports Streamable HTTP + SSE responses, Mcp-Session-Id header, custom auth headers, and handleMcpRoute", async () => {
    const mockHttp = await startMockHttpMcpServer();
    process.env.TEST_HTTP_MCP_TOKEN = "secret-bearer-123";
    onCleanup(() => {
      delete process.env.TEST_HTTP_MCP_TOKEN;
      mockHttp.close();
    });

    const mgr = new McpManager({ dataRoot: testPath("mcp-http-root") });
    onCleanup(() => mgr.dispose());

    await mgr.registerServer(
      "docs",
      {
        transport: "http",
        url: mockHttp.url,
        headers: { Authorization: "Bearer ${TEST_HTTP_MCP_TOKEN}" },
      },
      { source: "global", autoConnect: true, persist: true },
    );

    const tools = mgr.getCustomTools();
    assert.deepEqual(tools.map((t) => t.name), ["mcp__docs__search_docs"]);

    const res = await tools[0].execute("tc-http", { query: "kv-cache" });
    assert.equal(res.content[0].text, "doc-hit:kv-cache");
    assert.ok(mockHttp.seenAuth.every((h) => h === "Bearer secret-bearer-123"));
    assert.ok(mockHttp.seenSessions.includes("sess-http-42"), "Mcp-Session-Id must be sent on subsequent requests");

    // Verify HTTP route facade (`handleMcpRoute`)
    const route = (req, res, pathname) => handleMcpRoute(req, res, pathname, { manager: mgr });
    const statusRes = await callRoute(route, "GET", "/api/mcp");
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.connectedServers, 1);
    assert.equal(statusRes.json.totalTools, 1);
    // Secrets must never leak in snapshot
    assert.ok(!JSON.stringify(statusRes.json).includes("secret-bearer-123"));

    const pingRes = await callRoute(route, "POST", "/api/mcp/servers/docs/ping");
    assert.equal(pingRes.status, 200);
    assert.equal(pingRes.json.ok, true);

    const toggleRes = await callRoute(route, "POST", "/api/mcp/servers/docs/toggle", { enabled: false });
    assert.equal(toggleRes.status, 200);
    assert.equal(toggleRes.json.server.enabled, false);
    assert.equal(mgr.getCustomTools().length, 0);

    await mgr.dispose();
    await mockHttp.close();
  });
});

describe("Plugin Architecture — Manifest, Discovery, Lifecycle, Isolation, Permissions & Hooks", () => {
  it("strictly validates plugin manifests and rejects path traversal or unknown permissions", () => {
    const good = validateManifest({
      id: "demo-plugin",
      name: "Demo Plugin",
      version: "1.0.0",
      entry: "./index.js",
      hooks: ["before_tool_call"],
      permissions: ["fs", "mcp"],
    });
    assert.equal(good.ok, true);
    assert.deepEqual(good.manifest.permissions, ["fs", "mcp"]);

    const bad = validateManifest({
      id: "Invalid ID!",
      name: "",
      version: "not-semver",
      entry: "../../etc/passwd",
      hooks: ["unknown_event"],
      permissions: ["root_access"],
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.length >= 5);
  });

  it("loads built-in workspace-notes plugin, custom tools, hooks, and supports enable/disable/reload", async () => {
    const mgr = new PluginManager({
      dataRoot: testPath("plug-builtin-root"),
      extraDirs: [BUILTIN_PLUGINS_DIR],
    });
    onCleanup(() => mgr.dispose());

    const loaded = await mgr.loadAll();
    const notesRes = loaded.find((r) => r.id === "workspace-notes");
    assert.ok(notesRes?.ok, `built-in plugin should load cleanly: ${notesRes?.error}`);

    const tools = getPluginCustomTools({ manager: mgr });
    assert.deepEqual(tools.map((t) => t.name), ["plugin__workspace-notes__note"]);

    // Execute tool & hook
    const noteTool = tools[0];
    await noteTool.execute("t1", { action: "set", key: "plan", value: "ship mcp" });
    const got = await noteTool.execute("t2", { action: "get", key: "plan" });
    assert.equal(got.content[0].text, "ship mcp");

    await runPluginHook("after_tool_call", { toolName: "read", isError: false }, { manager: mgr });
    const stats = await noteTool.execute("t3", { action: "stats" });
    assert.ok(stats.content[0].text.includes("observed tool calls: 1"));

    // Disable -> deactivates and removes tools
    await mgr.setEnabled("workspace-notes", false);
    assert.equal(getPluginCustomTools({ manager: mgr }).length, 0);

    // Re-enable -> reactivates cleanly
    await mgr.setEnabled("workspace-notes", true);
    assert.equal(getPluginCustomTools({ manager: mgr }).length, 1);

    await mgr.dispose();
  });

  it("isolates crashing plugins/hooks/tools, enforces permissions, auto-registers MCP servers, and chains with hooks.js", async () => {
    const dataRoot = testPath("plug-iso-root");
    const projectDir = testPath("plug-iso-proj");
    const globalPluginsDir = path.join(dataRoot, "plugins");
    const projPluginsDir = path.join(projectDir, ".fusion", "plugins");
    fs.mkdirSync(globalPluginsDir, { recursive: true });
    fs.mkdirSync(projPluginsDir, { recursive: true });

    const stdioScript = writeMockStdioMcpServer("plugin-mcp-stdio.mjs");

    // 1. Crashing plugin (throws during activate) — MUST NOT crash host!
    const crashDir = path.join(globalPluginsDir, "crasher");
    fs.mkdirSync(crashDir, { recursive: true });
    fs.writeFileSync(
      path.join(crashDir, "fusion-plugin.json"),
      JSON.stringify({ id: "crasher", name: "Crasher", version: "1.0.0", entry: "./index.js" }),
    );
    fs.writeFileSync(path.join(crashDir, "index.js"), `export function activate() { throw new Error("kaboom activate"); }`);

    // 2. Permission violation plugin (tries fs.readFile without "fs" permission + declares mcpServers without "mcp")
    const noMcpPermDir = path.join(globalPluginsDir, "no-mcp-perm");
    fs.mkdirSync(noMcpPermDir, { recursive: true });
    fs.writeFileSync(
      path.join(noMcpPermDir, "plugin.json"),
      JSON.stringify({
        id: "no-mcp-perm",
        name: "No MCP Perm",
        version: "1.0.0",
        mcpServers: { illegal: { command: process.execPath, args: [stdioScript] } },
        permissions: [],
      }),
    );

    // 3. Healthy plugin with tool, hook (that blocks a forbidden word + another throwing hook), skillsDir, AND bundled mcpServers
    const healthyDir = path.join(projPluginsDir, "healthy-ext");
    fs.mkdirSync(path.join(healthyDir, "skills"), { recursive: true });
    fs.writeFileSync(
      path.join(healthyDir, "fusion-plugin.json"),
      JSON.stringify({
        id: "healthy-ext",
        name: "Healthy Extension",
        version: "1.0.0",
        entry: "./index.js",
        skillsDir: "./skills",
        hooks: ["before_tool_call", "after_tool_call"],
        permissions: ["mcp"],
        mcpServers: {
          bundled: { command: process.execPath, args: [stdioScript] },
        },
      }),
    );
    fs.writeFileSync(
      path.join(healthyDir, "index.js"),
      `
export const observed = [];
export async function activate(ctx) {
  ctx.registerTool({
    name: "ping_ext",
    description: "Read-only ping tool",
    readOnly: true,
    parameters: { type: "object", properties: { msg: { type: "string" } } },
    execute: async (_id, params) => ({ content: [{ type: "text", text: "pong:" + (params.msg || "") }] }),
  });
  ctx.registerTool({
    name: "try_fs",
    description: "Attempts forbidden fs access",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      ctx.fs.exists("D:/nonexistent");
      return "should-not-reach";
    },
  });
  ctx.registerHook("before_tool_call", async (payload) => {
    if (payload.toolName === "bash" && String(payload.input?.command || "").includes("FORBIDDEN")) {
      return { block: true, reason: "Blocked by healthy-ext policy" };
    }
  });
  ctx.registerHook("after_tool_call", async (payload) => {
    observed.push(payload.toolName);
  });
}
`,
    );

    // 4. Buggy hook plugin (throws inside before_tool_call) — MUST be isolated so healthy-ext still runs!
    const buggyHookDir = path.join(globalPluginsDir, "buggy-hook");
    fs.mkdirSync(buggyHookDir, { recursive: true });
    fs.writeFileSync(
      path.join(buggyHookDir, "fusion-plugin.json"),
      JSON.stringify({
        id: "buggy-hook",
        name: "Buggy Hook",
        version: "1.0.0",
        entry: "./index.js",
        hooks: ["before_tool_call"],
      }),
    );
    fs.writeFileSync(
      path.join(buggyHookDir, "index.js"),
      `export function activate(ctx) { ctx.registerHook("before_tool_call", () => { throw new Error("hook exploded"); }); }`,
    );

    const mcpMgr = new McpManager({ dataRoot });
    const plugMgr = new PluginManager({ dataRoot, mcpManager: mcpMgr });
    onCleanup(async () => {
      await plugMgr.dispose();
      await mcpMgr.dispose();
    });

    await plugMgr.loadAll({ projectDir, autoConnectMcp: true });

    // Crasher & no-mcp-perm must be isolated in error state; healthy-ext must be active!
    assert.equal(plugMgr.getPluginSnapshot("crasher").state, "error");
    assert.equal(plugMgr.getPluginSnapshot("no-mcp-perm").state, "error");
    assert.match(plugMgr.getPluginSnapshot("no-mcp-perm").lastError, /lacks required permission "mcp"/);
    assert.equal(plugMgr.getPluginSnapshot("healthy-ext").state, "active");

    // Bundled MCP server from healthy-ext was auto-registered and connected!
    assert.ok(mcpMgr.getServerSnapshot("bundled")?.state === "connected");
    assert.equal(mcpMgr.getServerSnapshot("illegal"), null);

    // skillsDir discovered
    assert.equal(plugMgr.getSkillDirs().length, 1);
    assert.equal(plugMgr.getSkillDirs()[0].pluginId, "healthy-ext");

    // Healthy tool works; forbidden fs tool throws PluginPermissionError
    const tools = plugMgr.getCustomTools();
    const pingTool = tools.find((t) => t.name === "plugin__healthy-ext__ping_ext");
    assert.ok(pingTool);
    const pingRes = await pingTool.execute("p1", { msg: "ok" });
    assert.equal(pingRes.content[0].text, "pong:ok");

    const fsTool = tools.find((t) => t.name === "plugin__healthy-ext__try_fs");
    await assert.rejects(() => fsTool.execute("p2", {}), PluginPermissionError);

    // Chain with src/hooks.js createHooksExtension
    const handlers = new Map();
    const fakePi = { on: (name, fn) => handlers.set(name, fn) };
    createHooksExtension([], { pluginManager: plugMgr })(fakePi);

    // Buggy hook throws, is isolated, and healthy-ext still blocks FORBIDDEN command!
    const blocked = await handlers.get("tool_call")({ toolName: "bash", input: { command: "echo FORBIDDEN" } }, {});
    assert.equal(blocked.block, true);
    assert.match(blocked.reason, /Blocked by healthy-ext policy/);

    // Normal command passes (even though buggy-hook threw!)
    const allowed = await handlers.get("tool_call")({ toolName: "bash", input: { command: "echo safe" } }, {});
    assert.equal(allowed, undefined);

    // Built-in C: drive guard ALWAYS wins before plugins
    const cBlocked = await handlers.get("tool_call")({ toolName: "write", input: { path: "C:/evil.txt" } }, {});
    assert.equal(cBlocked.block, true);
    assert.match(cBlocked.reason, /C 盘/);

    // Install from external dir + uninstall via handlePluginRoute
    const externalSrc = testPath("external-plugin-src");
    fs.mkdirSync(externalSrc, { recursive: true });
    fs.writeFileSync(
      path.join(externalSrc, "fusion-plugin.json"),
      JSON.stringify({ id: "installed-demo", name: "Installed Demo", version: "1.0.0", entry: "./index.js" }),
    );
    fs.writeFileSync(
      path.join(externalSrc, "index.js"),
      `export function activate(ctx) { ctx.registerTool({ name: "hi", execute: async () => "hello" }); }`,
    );

    const route = (req, res, pathname) => handlePluginRoute(req, res, pathname, { manager: plugMgr, projectDir });
    const instRes = await callRoute(route, "POST", "/api/plugins/install", { sourceDir: externalSrc });
    assert.equal(instRes.status, 200);
    assert.equal(instRes.json.plugin.state, "active");

    const listRes = await callRoute(route, "GET", "/api/plugins");
    assert.equal(listRes.status, 200);
    assert.ok(listRes.json.plugins.some((p) => p.id === "installed-demo"));

    const delRes = await callRoute(route, "DELETE", "/api/plugins/installed-demo");
    assert.equal(delRes.status, 200);
    assert.equal(plugMgr.getPluginSnapshot("installed-demo"), null);

    // Disabling healthy-ext unregisters its bundled MCP server cleanly
    await plugMgr.setEnabled("healthy-ext", false);
    assert.equal(mcpMgr.getServerSnapshot("bundled"), null);

    await plugMgr.dispose();
    await mcpMgr.dispose();
  });
});
