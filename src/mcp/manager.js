/**
 * McpManager — manages configured & plugin-registered MCP servers, connection
 * lifecycle, reconnect backoff, hot-reload, health checks, and KV-cache-stable
 * pi-coding-agent custom tool exports (`mcp__<server>__<tool>`).
 */
import fs from "node:fs";
import path from "node:path";
import { DATA_ROOT, assertNotC } from "../config.js";
import { createLogger } from "../log.js";
import { sortKeysDeep, stableStringify } from "../engine/cache_optimizer.js";
import { McpClient } from "./client.js";
import { expandEnvDeep } from "./transport.js";

const log = createLogger("mcp.manager");

const DEFAULT_BASE_BACKOFF_MS = 1000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_MAX_RETRIES = 5;

/** Sanitize a server or tool identifier segment for `mcp__<server>__<tool>`. */
export function sanitizeMcpSegment(raw) {
  return String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "unknown";
}

/** Build the deterministic canonical tool name `mcp__<server>__<tool>`. */
export function canonicalMcpToolName(serverName, toolName) {
  return `mcp__${sanitizeMcpSegment(serverName)}__${sanitizeMcpSegment(toolName)}`;
}

/** Parse `mcp__<server>__<tool>` back into `{ server, tool }`, or null if not an MCP tool name. */
export function parseMcpToolName(name) {
  const s = String(name || "").trim();
  const match = s.match(/^mcp__([^_](?:.*?[^_])?)__(.+)$/);
  if (!match) return null;
  return { server: match[1], tool: match[2] };
}

/** Normalize an MCP tool's `inputSchema` into a canonical, sorted JSON Schema object. */
export function canonicalizeMcpInputSchema(inputSchema) {
  const base = inputSchema && typeof inputSchema === "object" && !Array.isArray(inputSchema)
    ? { ...inputSchema }
    : {};
  delete base.$schema;
  delete base.$id;
  delete base.$comment;
  if (!base.type) base.type = "object";
  if (base.type === "object" && (!base.properties || typeof base.properties !== "object")) {
    base.properties = {};
  }
  if (Array.isArray(base.required)) {
    base.required = [...new Set(base.required.map(String))].sort();
  }
  return sortKeysDeep(base);
}

/** Convert an MCP `tools/call` content array into pi-coding-agent tool result content blocks. */
function convertMcpContent(content, structuredContent) {
  const blocks = [];
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "text" && typeof item.text === "string") {
        blocks.push({ type: "text", text: item.text });
      } else if (item.type === "image" && typeof item.data === "string") {
        blocks.push({
          type: "image",
          data: item.data,
          mimeType: item.mimeType || "image/png",
        });
      } else if (item.type === "resource" && item.resource) {
        const res = item.resource;
        const text = typeof res.text === "string"
          ? res.text
          : res.blob
            ? `[binary resource ${res.uri || ""} (${res.mimeType || "application/octet-stream"})]`
            : JSON.stringify(res);
        blocks.push({
          type: "text",
          text: res.uri ? `[resource: ${res.uri}]\n${text}` : text,
        });
      } else {
        blocks.push({ type: "text", text: JSON.stringify(item) });
      }
    }
  }
  if (!blocks.length && structuredContent !== undefined) {
    blocks.push({ type: "text", text: JSON.stringify(structuredContent, null, 2) });
  }
  if (!blocks.length) {
    blocks.push({ type: "text", text: "(empty MCP tool response)" });
  }
  return blocks;
}

/** Redact sensitive header/env values before exposing config in API status snapshots. */
function sanitizeConfigForSnapshot(config = {}) {
  const out = {
    transport: config.transport || (config.url ? "http" : "stdio"),
    enabled: config.enabled !== false,
  };
  if (config.command) out.command = config.command;
  if (Array.isArray(config.args)) out.args = [...config.args];
  if (config.url) out.url = config.url;
  if (config.cwd) out.cwd = config.cwd;
  if (config.timeoutMs) out.timeoutMs = Number(config.timeoutMs);
  if (config.env && typeof config.env === "object") {
    out.envKeys = Object.keys(config.env).sort();
  }
  if (config.headers && typeof config.headers === "object") {
    out.headerKeys = Object.keys(config.headers).sort();
  }
  return out;
}

function readJsonFileQuiet(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    log.warn(`failed to read MCP config ${filePath}:`, err?.message || err);
    return null;
  }
}

function extractServersMap(doc) {
  if (!doc || typeof doc !== "object") return {};
  const map = doc.mcpServers || doc.servers || {};
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

function normalizeServerConfig(name, raw = {}) {
  const cfg = raw && typeof raw === "object" ? { ...raw } : {};
  const transport = String(cfg.transport || cfg.type || (cfg.url && !cfg.command ? "http" : "stdio"))
    .trim()
    .toLowerCase();
  return {
    name: String(name),
    transport: transport === "sse" || transport === "streamable-http" ? "http" : transport,
    command: cfg.command ? String(cfg.command) : undefined,
    args: Array.isArray(cfg.args) ? cfg.args.map(String) : undefined,
    env: cfg.env && typeof cfg.env === "object" ? { ...cfg.env } : undefined,
    cwd: cfg.cwd ? String(cfg.cwd) : undefined,
    url: cfg.url ? String(cfg.url) : undefined,
    headers: cfg.headers && typeof cfg.headers === "object" ? { ...cfg.headers } : undefined,
    timeoutMs: Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : undefined,
    enabled: cfg.disabled === true ? false : cfg.enabled !== false,
    readOnly: Boolean(cfg.readOnly),
    autoReconnect: cfg.autoReconnect !== false,
  };
}

export class McpManager {
  /**
   * @param {{
   *   dataRoot?: string,
   *   configPath?: string,
   *   baseBackoffMs?: number,
   *   maxBackoffMs?: number,
   *   maxRetries?: number,
   *   clientFactory?: (opts: object) => McpClient,
   * }} [options]
   */
  constructor(options = {}) {
    this.dataRoot = path.resolve(options.dataRoot || DATA_ROOT);
    this.configPath = path.resolve(options.configPath || path.join(this.dataRoot, "mcp.json"));
    this.fallbackConfigPath = path.join(this.dataRoot, ".fusion", "mcp.json");
    this.baseBackoffMs = Math.max(50, Number(options.baseBackoffMs) || DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, Number(options.maxBackoffMs) || DEFAULT_MAX_BACKOFF_MS);
    this.maxRetries = Math.max(0, Number(options.maxRetries ?? DEFAULT_MAX_RETRIES));
    this._clientFactory = typeof options.clientFactory === "function" ? options.clientFactory : (o) => new McpClient(o);

    /** @type {Map<string, object>} */
    this._entries = new Map();
    this._projectDir = null;
    this._disposed = false;
  }

  /** Load/merge server definitions from `<DATA_ROOT>/mcp.json` and optional `<projectDir>/.fusion/mcp.json`. */
  loadConfig({ projectDir = this._projectDir } = {}) {
    this._projectDir = projectDir ? path.resolve(projectDir) : null;

    const merged = new Map();

    // 1. Global config (`<DATA_ROOT>/.fusion/mcp.json` fallback -> `<DATA_ROOT>/mcp.json` primary)
    for (const file of [this.fallbackConfigPath, this.configPath]) {
      const doc = readJsonFileQuiet(file);
      const map = extractServersMap(doc);
      for (const [name, raw] of Object.entries(map)) {
        merged.set(name, { config: normalizeServerConfig(name, raw), source: "global", configFile: file });
      }
    }

    // 2. Project-local config (`<projectDir>/.fusion/mcp.json`)
    if (this._projectDir) {
      const projFile = path.join(this._projectDir, ".fusion", "mcp.json");
      const doc = readJsonFileQuiet(projFile);
      const map = extractServersMap(doc);
      for (const [name, raw] of Object.entries(map)) {
        merged.set(name, { config: normalizeServerConfig(name, raw), source: "project", configFile: projFile });
      }
    }

    // Preserve runtime/plugin-registered entries that do not come from config files
    for (const [name, existing] of this._entries.entries()) {
      if (existing.source !== "global" && existing.source !== "project") continue;
      if (!merged.has(name)) {
        this._clearReconnectTimer(existing);
        if (existing.client) {
          existing.client.close().catch(() => {});
        }
        this._entries.delete(name);
      }
    }

    for (const [name, { config, source, configFile }] of merged.entries()) {
      const existing = this._entries.get(name);
      if (existing) {
        const changed = stableStringify(existing.config) !== stableStringify(config);
        existing.config = config;
        existing.source = source;
        existing.configFile = configFile;
        existing.enabled = config.enabled;
        if (changed && existing.state === "connected") {
          existing.needsReconnect = true;
        }
      } else {
        this._entries.set(name, this._createEntry(name, config, source, configFile));
      }
    }

    return this.listServers();
  }

  _createEntry(name, config, source = "runtime", configFile = null) {
    return {
      name,
      config,
      source,
      configFile,
      enabled: config.enabled !== false,
      state: "disconnected",
      client: null,
      tools: [],
      resources: [],
      prompts: [],
      serverInfo: null,
      protocolVersion: null,
      capabilities: {},
      lastError: null,
      connectedAt: null,
      latencyMs: null,
      reconnectAttempts: 0,
      nextRetryAt: null,
      reconnectTimer: null,
      manualDisconnect: false,
      needsReconnect: false,
    };
  }

  /** Persist global MCP server definitions to `<DATA_ROOT>/mcp.json` (guarded by `assertNotC`). */
  saveGlobalConfig(mcpServers = null) {
    const target = assertNotC(this.configPath, "mcp.json");
    let serversObj = mcpServers;
    if (!serversObj) {
      serversObj = {};
      for (const [name, entry] of [...this._entries.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (entry.source !== "global") continue;
        const { name: _ignored, ...rest } = entry.config;
        serversObj[name] = { ...rest, enabled: entry.enabled };
      }
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify({ mcpServers: serversObj }, null, 2)}\n`, "utf8");
    return target;
  }

  /** Programmatically register or update an MCP server (used by plugins and API routes). */
  async registerServer(name, rawConfig, { source = "runtime", autoConnect = false, persist = false } = {}) {
    const cleanName = String(name || "").trim();
    if (!cleanName) throw new Error("MCP server name is required");
    const config = normalizeServerConfig(cleanName, rawConfig);

    const existing = this._entries.get(cleanName);
    if (existing) {
      await this.disconnect(cleanName);
      existing.config = config;
      existing.source = source;
      existing.enabled = config.enabled;
    } else {
      this._entries.set(cleanName, this._createEntry(cleanName, config, source));
    }

    if (persist && source === "global") {
      this.saveGlobalConfig();
    }

    if (autoConnect && config.enabled) {
      await this.connect(cleanName);
    }
    return this.getServerSnapshot(cleanName);
  }

  /** Unregister and cleanly disconnect a server. */
  async unregisterServer(name, { persist = false } = {}) {
    const entry = this._entries.get(name);
    if (!entry) return false;
    const wasGlobal = entry.source === "global";
    await this.disconnect(name);
    this._entries.delete(name);
    if (persist && wasGlobal) {
      this.saveGlobalConfig();
    }
    return true;
  }

  _clearReconnectTimer(entry) {
    if (entry?.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
      entry.nextRetryAt = null;
    }
  }

  _scheduleReconnect(entry) {
    if (this._disposed || entry.manualDisconnect || !entry.enabled || !entry.config.autoReconnect) return;
    if (entry.reconnectAttempts >= this.maxRetries) {
      log.warn(`[${entry.name}] reached max reconnect retries (${this.maxRetries})`);
      return;
    }
    this._clearReconnectTimer(entry);
    const delayMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, entry.reconnectAttempts));
    entry.reconnectAttempts += 1;
    entry.nextRetryAt = Date.now() + delayMs;
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      entry.nextRetryAt = null;
      if (this._disposed || entry.manualDisconnect || !entry.enabled) return;
      this.connect(entry.name).catch((err) => {
        log.warn(`[${entry.name}] reconnect attempt #${entry.reconnectAttempts} failed:`, err?.message || err);
      });
    }, delayMs);
    entry.reconnectTimer.unref?.();
  }

  /** Connect and initialize a single configured server, discovering its tools/resources/prompts. */
  async connect(name) {
    const entry = this._entries.get(name);
    if (!entry) throw new Error(`Unknown MCP server: ${name}`);
    if (!entry.enabled) {
      entry.state = "disconnected";
      return this.getServerSnapshot(name);
    }
    if (entry.state === "connected" && entry.client?.isConnected && !entry.needsReconnect) {
      return this.getServerSnapshot(name);
    }

    this._clearReconnectTimer(entry);
    entry.manualDisconnect = false;
    entry.needsReconnect = false;
    entry.state = "connecting";
    entry.lastError = null;

    if (entry.client) {
      await entry.client.close().catch(() => {});
      entry.client = null;
    }

    const expandedConfig = expandEnvDeep(entry.config, process.env);
    const client = this._clientFactory({
      name: entry.name,
      config: expandedConfig,
      requestTimeoutMs: expandedConfig.timeoutMs,
      onNotification: (msg) => {
        if (msg?.method === "notifications/tools/list_changed") {
          this._refreshServerCapabilities(entry).catch((err) => {
            log.warn(`[${entry.name}] failed to refresh tools after list_changed:`, err?.message || err);
          });
        }
      },
      onClose: (info) => {
        if (entry.client !== client) return;
        entry.client = null;
        if (entry.manualDisconnect || info?.expected) {
          entry.state = "disconnected";
        } else {
          entry.state = "error";
          entry.lastError = info?.stderr
            ? `Process exited unexpectedly (code=${info.code}): ${info.stderr.slice(0, 240)}`
            : `Disconnected unexpectedly (code=${info?.code ?? "?"})`;
          this._scheduleReconnect(entry);
        }
      },
      onError: (err) => {
        if (entry.client !== client) return;
        entry.lastError = err?.message || String(err);
      },
    });
    entry.client = client;

    try {
      const started = Date.now();
      const info = await client.connect();
      entry.protocolVersion = info.protocolVersion;
      entry.serverInfo = info.serverInfo;
      entry.capabilities = info.capabilities || {};
      entry.connectedAt = new Date().toISOString();
      entry.latencyMs = Date.now() - started;
      entry.reconnectAttempts = 0;

      await this._refreshServerCapabilities(entry);
      entry.state = "connected";
      log.info(`[${entry.name}] connected (${entry.tools.length} tools)`);
      return this.getServerSnapshot(name);
    } catch (err) {
      entry.state = "error";
      entry.lastError = err?.message || String(err);
      entry.tools = [];
      if (entry.client === client) {
        await client.close().catch(() => {});
        entry.client = null;
      }
      log.warn(`[${entry.name}] connect failed:`, entry.lastError);
      this._scheduleReconnect(entry);
      throw err;
    }
  }

  async _refreshServerCapabilities(entry) {
    if (!entry.client?.isConnected) return;
    try {
      const tools = await entry.client.listTools();
      // Deterministic sort right at discovery time
      entry.tools = [...tools].sort((a, b) => String(a?.name || "").localeCompare(String(b?.name || "")));
    } catch (err) {
      log.debug(`[${entry.name}] tools/list failed:`, err?.message || err);
      entry.tools = [];
    }

    if (entry.capabilities?.resources) {
      try {
        entry.resources = await entry.client.listResources();
      } catch {
        entry.resources = [];
      }
    }
    if (entry.capabilities?.prompts) {
      try {
        entry.prompts = await entry.client.listPrompts();
      } catch {
        entry.prompts = [];
      }
    }
  }

  /** Connect all enabled servers in parallel; isolates individual server failures. */
  async connectAll() {
    const enabled = [...this._entries.values()].filter((e) => e.enabled);
    const results = await Promise.allSettled(enabled.map((e) => this.connect(e.name)));
    return results.map((res, idx) => ({
      name: enabled[idx].name,
      ok: res.status === "fulfilled",
      error: res.status === "rejected" ? (res.reason?.message || String(res.reason)) : null,
    }));
  }

  /** Gracefully disconnect a server and suppress auto-reconnect. */
  async disconnect(name) {
    const entry = this._entries.get(name);
    if (!entry) return false;
    entry.manualDisconnect = true;
    this._clearReconnectTimer(entry);
    const client = entry.client;
    entry.client = null;
    entry.state = "disconnected";
    entry.tools = [];
    entry.resources = [];
    entry.prompts = [];
    if (client) {
      await client.close().catch(() => {});
    }
    return true;
  }

  async disconnectAll() {
    await Promise.all([...this._entries.keys()].map((name) => this.disconnect(name)));
  }

  /** Enable or disable a server (disconnecting or reconnecting immediately). */
  async setEnabled(name, enabled, { persist = false } = {}) {
    const entry = this._entries.get(name);
    if (!entry) throw new Error(`Unknown MCP server: ${name}`);
    entry.enabled = Boolean(enabled);
    entry.config.enabled = entry.enabled;
    if (persist && entry.source === "global") {
      this.saveGlobalConfig();
    }
    if (!entry.enabled) {
      await this.disconnect(name);
    } else {
      await this.connect(name);
    }
    return this.getServerSnapshot(name);
  }

  /** Hot-reload config files from disk and reconcile live connections. */
  async reload({ projectDir = this._projectDir } = {}) {
    this.loadConfig({ projectDir });
    const actions = [];
    for (const entry of this._entries.values()) {
      if (!entry.enabled && entry.state !== "disconnected") {
        actions.push(this.disconnect(entry.name));
      } else if (entry.enabled && (entry.state !== "connected" || entry.needsReconnect)) {
        actions.push(this.connect(entry.name).catch(() => {}));
      }
    }
    await Promise.all(actions);
    return this.getStatusSnapshot();
  }

  /** Run a health ping against one connected server. */
  async ping(name) {
    const entry = this._entries.get(name);
    if (!entry) throw new Error(`Unknown MCP server: ${name}`);
    if (!entry.client?.isConnected) {
      return { name, ok: false, state: entry.state, error: "Server is not connected" };
    }
    const res = await entry.client.ping();
    entry.latencyMs = res.latencyMs;
    if (!res.ok) entry.lastError = res.error;
    return { name, ...res, state: entry.state };
  }

  async healthCheck() {
    const names = [...this._entries.keys()].sort();
    return Promise.all(names.map((name) => this.ping(name)));
  }

  /** Directly call an MCP tool on a connected server. */
  async callTool(serverName, toolName, args = {}, opts = {}) {
    const entry = this._entries.get(serverName);
    if (!entry) throw new Error(`MCP server "${serverName}" is not registered`);
    if (!entry.enabled) throw new Error(`MCP server "${serverName}" is disabled`);
    if (!entry.client?.isConnected) {
      await this.connect(serverName);
    }
    return entry.client.callTool(toolName, args, opts);
  }

  /** List all discovered raw MCP tools across connected servers (canonically sorted). */
  listTools({ allowedServers = null } = {}) {
    const allowSet = Array.isArray(allowedServers) ? new Set(allowedServers.map(String)) : null;
    const out = [];
    const serverNames = [...this._entries.keys()].sort();
    for (const serverName of serverNames) {
      if (allowSet && !allowSet.has(serverName)) continue;
      const entry = this._entries.get(serverName);
      if (!entry || !entry.enabled || entry.state !== "connected") continue;
      for (const tool of entry.tools) {
        const canonicalName = canonicalMcpToolName(serverName, tool.name);
        out.push({
          name: canonicalName,
          server: serverName,
          originalTool: tool.name,
          description: String(tool.description || `MCP tool ${tool.name} from ${serverName}`),
          parameters: canonicalizeMcpInputSchema(tool.inputSchema),
          annotations: tool.annotations ? sortKeysDeep(tool.annotations) : undefined,
          readOnly: Boolean(tool.annotations?.readOnlyHint || entry.config.readOnly),
          idempotent: Boolean(tool.annotations?.idempotentHint || tool.annotations?.readOnlyHint),
        });
      }
    }
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return out;
  }

  /**
   * Export deterministic, canonically sorted pi-coding-agent custom tool definitions
   * (`mcp__<server>__<tool>`) so LLM KV-cache prefixes stay 100% byte-stable.
   *
   * Strictly read-only: never mutates manager state or reloads/evicts active servers.
   * Call `loadConfig()` / `reload()` explicitly when switching project configs.
   */
  getCustomTools({ botId = null, allowedServers = null, readOnly = false } = {}) {
    const rawTools = this.listTools({ allowedServers });
    const filtered = readOnly ? rawTools.filter((t) => t.readOnly) : rawTools;

    return filtered.map((item) => ({
      name: item.name,
      label: `[MCP:${item.server}] ${item.originalTool}`,
      description: item.description,
      parameters: item.parameters,
      metadata: {
        source: "mcp",
        server: item.server,
        originalTool: item.originalTool,
        readOnly: item.readOnly,
        idempotent: item.idempotent,
        parallelSafe: item.readOnly || item.idempotent,
        isConcurrencySafe: item.readOnly || item.idempotent,
        botId: botId || undefined,
      },
      annotations: item.annotations,
      execute: async (_toolCallId, params = {}) => {
        const result = await this.callTool(item.server, item.originalTool, params);
        const content = convertMcpContent(result.content, result.structuredContent);
        if (result.isError) {
          const errText = content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n") || `MCP tool ${item.name} returned an error`;
          const err = new Error(errText);
          err.isToolError = true;
          err.mcpServer = item.server;
          err.mcpTool = item.originalTool;
          throw err;
        }
        return {
          content,
          details: {
            mcpServer: item.server,
            mcpTool: item.originalTool,
            structuredContent: result.structuredContent,
          },
        };
      },
    }));
  }

  getServerSnapshot(name) {
    const entry = this._entries.get(name);
    if (!entry) return null;
    return {
      name: entry.name,
      source: entry.source,
      enabled: entry.enabled,
      state: entry.state,
      transport: entry.config.transport,
      config: sanitizeConfigForSnapshot(entry.config),
      serverInfo: entry.serverInfo,
      protocolVersion: entry.protocolVersion,
      toolCount: entry.tools.length,
      tools: entry.tools.map((t) => ({
        name: canonicalMcpToolName(entry.name, t.name),
        originalName: t.name,
        description: t.description || "",
      })),
      resourceCount: entry.resources.length,
      promptCount: entry.prompts.length,
      lastError: entry.lastError,
      connectedAt: entry.connectedAt,
      latencyMs: entry.latencyMs,
      reconnectAttempts: entry.reconnectAttempts,
    };
  }

  listServers() {
    return [...this._entries.keys()]
      .sort()
      .map((name) => this.getServerSnapshot(name));
  }

  getStatusSnapshot() {
    const servers = this.listServers();
    return {
      configPath: this.configPath,
      totalServers: servers.length,
      connectedServers: servers.filter((s) => s.state === "connected").length,
      totalTools: servers.reduce((sum, s) => sum + s.toolCount, 0),
      servers,
    };
  }

  async dispose() {
    this._disposed = true;
    await this.disconnectAll();
    this._entries.clear();
  }
}

export default McpManager;
