/* tests/ui_visual_polish.test.mjs
 *
 * Verification suite for Task 3 Frontend Beautification & Visual Polish:
 *   - MCP & Plugin tool source badge detection + JSON syntax highlighting
 *   - KV-Cache micro-badge rendering in chat messages
 *   - Settings MCP & Plugins sections (graceful 404 readiness + live servers/plugins)
 *   - C-Drive Isolation compliance banner resolver
 *   - Splash screen light/dark & reduced-motion support
 *   - Porcelain Atelier & Obsidian Studio CSS token & Recharts overflow-fix integrity
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { setupHeadlessDOM } = await import("./_helpers/headless_dom.mjs");
setupHeadlessDOM();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const { state, newActivity } = await import("../web/js/store.js");
const { GroupView, parseToolSource, toolCardHTML, formatToolParams, formatToolOutput } = await import("../web/js/views/group.js");
const {
  NAV, openSettings, closeSettings,
  renderMcpSectionHTML, renderPluginsSectionHTML, resolveCDriveIsolation,
} = await import("../web/js/views/settings.js");

describe("Visual Polish: Tool Call Source Badges & JSON Highlighting", () => {
  it("detects MCP and Plugin tool sources from canonical names and metadata", () => {
    const mcp = parseToolSource({ name: "mcp__github__list_issues" });
    assert.equal(mcp.kind, "mcp");
    assert.equal(mcp.sourceLabel, "github");
    assert.equal(mcp.displayName, "list_issues");

    const plugin = parseToolSource({ name: "plugin__linter__check_style" });
    assert.equal(plugin.kind, "plugin");
    assert.equal(plugin.sourceLabel, "linter");
    assert.equal(plugin.displayName, "check_style");

    const builtin = parseToolSource({ name: "read" });
    assert.equal(builtin.kind, "builtin");
    assert.equal(builtin.displayName, "read");
  });

  it("renders MCP/Plugin badges and syntax-highlighted JSON args/output in toolCardHTML", () => {
    const html = toolCardHTML({
      id: "tc_mcp_1",
      name: "mcp__filesystem__read_file",
      status: "success",
      duration: 42,
      params: { path: "D:/repo/a.js", encoding: "utf8", nested: { a: 1 }, extra1: true, extra2: 5 },
      output: JSON.stringify({ ok: true, lines: 120 }, null, 2),
    }, { forceExpanded: true });

    assert.ok(html.includes("tool-source-badge is-mcp"), "MCP source pill rendered");
    assert.ok(html.includes("MCP · filesystem"), "MCP server label rendered");
    assert.ok(html.includes("read_file"), "Short tool name rendered");
    assert.ok(html.includes("42ms"), "Duration pill rendered");
    assert.ok(html.includes("tok-t") || html.includes("tok-s"), "JSON syntax tokens highlighted");
  });

  it("highlights JSON objects in formatToolParams and formatToolOutput", () => {
    const paramsHtml = formatToolParams({ a: { nested: true } });
    assert.ok(paramsHtml.includes("tok-t"), "JSON key token highlighted in params");
    const out = formatToolOutput({ status: "ok", count: 3 });
    assert.ok(out.html.includes("tok-s"), "JSON string token highlighted in output");
    assert.ok(out.html.includes("tok-n"), "JSON number token highlighted in output");
  });
});

describe("Visual Polish: KV-Cache Telemetry Pill & Settings Readiness", () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="modal-root"></div><div id="toast-root"></div>';
    state.botsById = {
      coder: { id: "coder", name: "Coder", role: "工程师" },
    };
  });

  afterEach(() => {
    closeSettings();
    document.body.innerHTML = "";
  });

  it("renders KV-Cache hit micro-badge on assistant messages when telemetry includes cache hit rate", () => {
    const rid = "room_kv_pill";
    state.roomById[rid] = { room_id: rid, title: "KV", members: ["coder"], owner_id: "coder", context_policy: "shared" };
    state.activity[rid] = newActivity();
    state.files[rid] = [];
    state.messages[rid] = [{
      id: "m_kv_1",
      type: "msg",
      speaker: "coder",
      content: "已完成缓存前缀优化。",
      ts: new Date().toISOString(),
      telemetry: { tps: 84.2, ttft_ms: 190, cache_hit_rate: 0.964, cache_read_tokens: 18400 },
    }];
    const root = document.createElement("div");
    const gv = new GroupView(root);
    gv.mount(rid);
    const pill = root.querySelector(".msg-cache-pill");
    assert.ok(pill, "KV-Cache micro-badge present");
    assert.ok(pill.textContent.includes("KV 96%"), `Expected KV 96%, got: ${pill.textContent}`);
    gv.destroy();
  });

  it("resolves C-Drive Isolation status accurately from audit reports and fallback paths", () => {
    const passFallback = resolveCDriveIsolation({}, { data_root: "D:\\AgentFusion" }, {});
    assert.equal(passFallback.ok, true);
    assert.ok(passFallback.label.includes("已隔离"));

    const warnFallback = resolveCDriveIsolation({}, { data_root: "C:\\Users\\test\\data" }, {});
    assert.equal(warnFallback.ok, false);

    const passReport = resolveCDriveIsolation({
      cdrive_isolation: {
        ok: true,
        score: 100,
        totalChecks: 73,
        passedChecks: 73,
        violationCount: 0,
        roots: { dataRoot: { path: "D:\\AgentFusion", onC: false } },
      },
    }, {}, {});
    assert.equal(passReport.ok, true);
    assert.equal(passReport.score, "100%");
    assert.ok(passReport.detail.includes("D:\\AgentFusion"), "Extracts roots.dataRoot.path without [object Object]");
    assert.ok(!passReport.detail.includes("[object Object]"), "Never renders [object Object]");
    assert.ok(passReport.detail.includes("73/73"), "Shows passedChecks/totalChecks");
  });

  it("renders MCP & Plugins sections gracefully when backend endpoints are 404 or live", () => {
    const unmountedMcp = renderMcpSectionHTML(false, []);
    assert.ok(unmountedMcp.includes('data-ext-state="unmounted"'));
    assert.ok(unmountedMcp.includes("/api/mcp"));

    const liveMcp = renderMcpSectionHTML(true, [
      { name: "filesystem", transport: "stdio", status: "connected", tool_count: 6, enabled: true, config: { command: "npx fs-mcp" } },
      { name: "broken-http", transport: "http", status: "error", tool_count: 0, enabled: true, lastError: "ECONNREFUSED", config: { url: "http://127.0.0.1:9999" } },
    ]);
    assert.ok(liveMcp.includes('data-mcp-server="filesystem"'));
    assert.ok(liveMcp.includes("npx fs-mcp"), "Reads config.command from McpManager snapshot");
    assert.ok(liveMcp.includes("ECONNREFUSED"), "Reads lastError from McpManager snapshot");
    assert.ok(liveMcp.includes("已连接"));
    assert.ok(liveMcp.includes("6 工具"));

    const unmountedPlug = renderPluginsSectionHTML(false, []);
    assert.ok(unmountedPlug.includes('data-ext-state="unmounted"'));
    assert.ok(unmountedPlug.includes("/api/plugins"));

    const livePlug = renderPluginsSectionHTML(true, [
      { id: "git-helper", name: "Git Helper", version: "1.2.0", description: "Git shortcuts", permissions: ["fs"], tool_count: 3, hook_count: 1, enabled: true, state: "active" },
      { id: "bad-plug", name: "Broken Plugin", version: "0.1.0", state: "error", lastError: "activate failed", enabled: true, tool_count: 0, hook_count: 0 },
    ]);
    assert.ok(livePlug.includes('data-plugin-id="git-helper"'));
    assert.ok(livePlug.includes("v1.2.0"));
    assert.ok(livePlug.includes("3 工具"));
    assert.ok(livePlug.includes("1/2 已启用"), "Excludes errored plugin from active count");
    assert.ok(livePlug.includes("is-error"), "Errored plugin renders error status dot");
    assert.ok(livePlug.includes("activate failed"), "Displays plugin lastError");
  });

  it("preserves 8-tab NAV contract while supporting mcp/plugins/extensions aliases", () => {
    assert.equal(NAV.length, 8);
    for (const alias of ["mcp", "plugins", "extensions"]) {
      openSettings({ tab: alias });
      const active = document.querySelector(".settings-nav button.is-on");
      assert.equal(active?.dataset?.tab, "skills", `alias ${alias} maps to skills`);
      closeSettings();
    }
  });
});

describe("Visual Polish: CSS & Splash Integrity", () => {
  it("fixes Recharts X-axis clipping and defines theme-balanced code surfaces", () => {
    const css = fs.readFileSync(path.join(ROOT, "web", "app.css"), "utf8");
    assert.ok(css.includes(".perf-chart-canvas svg.recharts-surface"), "Recharts SVG overflow rule present");
    assert.ok(css.includes("overflow: visible"), "Recharts overflow visible rule present");
    assert.ok(css.includes("--code-head-bg:"), "Code header surface token defined");
    assert.ok(css.includes(".opt-kpi-grid"), "KV-Cache optimization KPI grid defined");
    assert.ok(css.includes(".iso-banner"), "C-Drive isolation banner styles defined");
    assert.ok(css.includes(".ext-card"), "MCP/Plugin extension card styles defined");
  });

  it("updates desktop/splash.html with dark-mode media query and reduced-motion support", () => {
    const splash = fs.readFileSync(path.join(ROOT, "desktop", "splash.html"), "utf8");
    assert.ok(splash.includes("prefers-color-scheme: dark"), "Splash supports dark color scheme");
    assert.ok(splash.includes("prefers-reduced-motion: reduce"), "Splash respects reduced motion");
    assert.ok(splash.includes("window.__splashStatus"), "Splash status hook preserved");
    assert.ok(splash.includes("window.__splashError"), "Splash error hook preserved");
  });
});
