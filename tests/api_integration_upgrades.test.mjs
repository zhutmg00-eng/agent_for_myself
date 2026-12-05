/**
 * Live HTTP API integration tests for the Wave 2 upgrades:
 *   - GET / POST /api/mcp/* (status, servers, tools, reload)
 *   - GET / POST /api/plugins/* (status, builtin workspace-notes plugin, toggle, reload)
 *   - GET /api/system/cdrive-audit (C: drive isolation report)
 *   - GET /api/health & GET /api/perf (cdrive_isolation + DeepSeek KV-cache telemetry fields)
 *   - Graceful shutdown disposing MCP & Plugin managers cleanly
 */
import { TEST_DATA_ROOT, testPath, onCleanup } from "./_helpers/env.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { bootstrapEnv } from "../src/config.js";
import { startServer } from "../src/api/server.js";
import { resetMcpManager } from "../src/mcp/index.js";
import { resetPluginManager } from "../src/plugins/index.js";

bootstrapEnv();

async function getJson(url) {
  const res = await fetch(url);
  const json = await res.json();
  return { status: res.status, json };
}

async function postJson(url, body = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
}

describe("HTTP API Integration — MCP, Plugins, C-Drive Audit & DeepSeek Cache Telemetry", () => {
  it("serves live /api/mcp/status, /api/plugins/status, /api/system/cdrive-audit, /api/health, and /api/perf", async () => {
    await resetMcpManager();
    await resetPluginManager();

    // Write a mock stdio MCP server config into TEST_DATA_ROOT/mcp.json (disabled by default so startup is instant)
    const mockScript = testPath("api-mock-mcp.mjs");
    fs.writeFileSync(
      mockScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    return send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-03-26", serverInfo: { name: "api-mock", version: "1.0.0" }, capabilities: { tools: {} } } });
  }
  if (req.method === "tools/list") {
    return send({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "ping_api", description: "API ping", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } }] } });
  }
  if (req.method === "ping") {
    return send({ jsonrpc: "2.0", id: req.id, result: {} });
  }
});
`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(TEST_DATA_ROOT, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          apimock: {
            command: process.execPath,
            args: [mockScript],
            enabled: true,
          },
        },
      }),
      "utf8",
    );

    const server = await startServer({ port: 0, host: "127.0.0.1" });
    onCleanup(async () => {
      await server.close();
      await resetPluginManager();
      await resetMcpManager();
    });

    const base = server.url;

    // 1. /api/health reports mcp + plugins wired and cdrive_isolation summary
    const health = await getJson(`${base}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.json.status, "ok");
    assert.equal(health.json.wiring.mcp, "ok");
    assert.equal(health.json.wiring.plugins, "ok");
    assert.equal(health.json.cdrive_isolation.ok, true);
    assert.equal(health.json.cdrive_isolation.violationCount, 0);

    // DI check: app.mcp & app.plugins initialized BEFORE RoomManager & DirectChatManager and injected into both
    assert.equal(server.app.dm.mcpManager, server.app.mcp);
    assert.equal(server.app.dm.pluginManager, server.app.plugins);
    assert.ok(server.app.rooms);

    // 2. /api/mcp/status, connect live stdio server, inspect tools, ping
    const mcpStatus = await getJson(`${base}/api/mcp/status`);
    assert.equal(mcpStatus.status, 200);
    assert.equal(mcpStatus.json.totalServers, 1);
    assert.equal(mcpStatus.json.servers[0].name, "apimock");

    const connRes = await postJson(`${base}/api/mcp/servers/apimock/connect`);
    assert.equal(connRes.status, 200);
    assert.equal(connRes.json.server.state, "connected");

    const mcpTools = await getJson(`${base}/api/mcp/tools`);
    assert.equal(mcpTools.status, 200);
    assert.ok(mcpTools.json.tools.some((t) => t.name === "mcp__apimock__ping_api"));

    const pingRes = await postJson(`${base}/api/mcp/servers/apimock/ping`);
    assert.equal(pingRes.status, 200);
    assert.equal(pingRes.json.ok, true);

    // 3. /api/plugins/status includes built-in workspace-notes plugin + toggle works
    const plugStatus = await getJson(`${base}/api/plugins/status`);
    assert.equal(plugStatus.status, 200);
    assert.ok(plugStatus.json.activePlugins >= 1);
    const notes = plugStatus.json.plugins.find((p) => p.id === "workspace-notes");
    assert.ok(notes, "builtin workspace-notes plugin should be loaded");
    assert.equal(notes.state, "active");

    const toggledOff = await postJson(`${base}/api/plugins/workspace-notes/toggle`, { enabled: false });
    assert.equal(toggledOff.status, 200);
    assert.equal(toggledOff.json.plugin.state, "disabled");

    const toggledOn = await postJson(`${base}/api/plugins/workspace-notes/toggle`, { enabled: true });
    assert.equal(toggledOn.status, 200);
    assert.equal(toggledOn.json.plugin.state, "active");

    // 4. /api/system/cdrive-audit returns structured C: isolation report
    const audit = await getJson(`${base}/api/system/cdrive-audit`);
    assert.equal(audit.status, 200);
    assert.equal(audit.json.ok, true);
    assert.equal(audit.json.violationCount, 0);
    assert.equal(audit.json.score, 100);
    assert.ok(audit.json.totalChecks > 0);
    assert.ok(audit.json.checkedAt);

    // 5. /api/perf includes cdrive_isolation AND DeepSeek KV-cache telemetry fields
    server.app.perfMonitor.recordTurnTelemetry({
      tps: 64,
      ttft_ms: 150,
      input_tokens: 1000,
      output_tokens: 120,
      prompt_cache_hit_tokens: 950,
      prompt_cache_miss_tokens: 50,
    });
    server.app.perfMonitor.recordCacheCheck({ prefixStable: true, simulatedHitRatePct: 95 });

    const perf = await getJson(`${base}/api/perf`);
    assert.equal(perf.status, 200);
    assert.equal(perf.json.cdrive_isolation.ok, true);
    const opt = perf.json.optimization;
    assert.ok(opt, "/api/perf must expose optimization block");
    assert.equal(opt.cache_hit_tokens, 950);
    assert.equal(opt.cache_miss_tokens, 50);
    assert.equal(opt.cache_hit_rate_pct, 95);
    assert.equal(opt.prefix_stability_pct, 100);
    assert.equal(opt.static_prefix_stable, true);
    assert.equal(opt.prefix_breaks, 0);
    assert.ok(typeof opt.estimated_cost_savings_pct === "number");
    assert.ok(typeof opt.simulated_cache_hit_rate_pct === "number");

    // 6. Server close cleanly disconnects stdio MCP server & deactivates plugins
    await server.close();
    assert.equal(server.app.mcp.getStatusSnapshot().connectedServers, 0);
    assert.equal(server.app.plugins.getStatusSnapshot().activePlugins, 0);
  });
});
