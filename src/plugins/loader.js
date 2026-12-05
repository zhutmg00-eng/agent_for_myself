/**
 * Plugin Loader & Permission-Checked Activation Context.
 *
 * Responsibilities:
 *   - Safe ESM module loading (with hot-reload cache busting & path traversal guards).
 *   - Permission-enforced `ctx` object passed to `activate(ctx)`.
 *   - Error isolation around tool execution and lifecycle hook invocations so a
 *     buggy plugin can never crash the host agent.
 *   - Deterministic canonical schema normalization for registered plugin tools.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertNotC } from "../config.js";
import { createLogger } from "../log.js";
import { sortKeysDeep } from "../engine/cache_optimizer.js";
import { PLUGIN_HOOK_EVENTS, resolveInsidePluginDir } from "./manifest.js";

const HOOK_SET = new Set(PLUGIN_HOOK_EVENTS);

export class PluginPermissionError extends Error {
  constructor(pluginId, permission, detail = "") {
    super(`Plugin "${pluginId}" lacks required permission "${permission}"${detail ? `: ${detail}` : ""}`);
    this.name = "PluginPermissionError";
    this.pluginId = pluginId;
    this.permission = permission;
  }
}

/** Sanitize a plugin or tool segment for `plugin__<pluginId>__<toolName>`. */
export function sanitizePluginSegment(raw) {
  return String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "unknown";
}

/** Canonical plugin tool identifier `plugin__<pluginId>__<toolName>`. */
export function canonicalPluginToolName(pluginId, toolName) {
  const raw = String(toolName || "").trim();
  if (raw.startsWith("plugin__")) return raw;
  return `plugin__${sanitizePluginSegment(pluginId)}__${sanitizePluginSegment(raw)}`;
}

/** Parse `plugin__<pluginId>__<toolName>` -> `{ pluginId, tool }`, or null. */
export function parsePluginToolName(name) {
  const s = String(name || "").trim();
  const match = s.match(/^plugin__([^_](?:.*?[^_])?)__(.+)$/);
  if (!match) return null;
  return { pluginId: match[1], tool: match[2] };
}

/** Canonicalize a plugin tool's JSON Schema for byte-stable KV-cache prefixes. */
function canonicalizePluginSchema(schema) {
  const base = schema && typeof schema === "object" && !Array.isArray(schema) ? { ...schema } : {};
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

/**
 * Dynamically import a plugin's ESM entry file with cache-busting query string
 * so hot reloads pick up edits cleanly.
 */
export async function loadPluginModule(manifest, pluginDir, { cacheBuster = Date.now() } = {}) {
  if (!manifest?.entry) return null;
  const check = resolveInsidePluginDir(pluginDir, manifest.entry, "entry");
  if (!check.ok) throw new Error(check.error);
  if (!fs.existsSync(check.absPath)) {
    throw new Error(`Plugin entry file does not exist: ${check.absPath}`);
  }
  const url = `${pathToFileURL(check.absPath).href}?v=${encodeURIComponent(String(cacheBuster))}`;
  const mod = await import(url);
  // Support both named exports (`export function activate`) and `export default { activate, deactivate }`
  const exported = mod?.default && typeof mod.default === "object" ? { ...mod.default, ...mod } : mod;
  return {
    entryPath: check.absPath,
    activate: typeof exported?.activate === "function" ? exported.activate : null,
    deactivate: typeof exported?.deactivate === "function" ? exported.deactivate : null,
    tools: exported?.tools,
    hooks: exported?.hooks,
  };
}

/**
 * Discover existing skill directory path declared by `manifest.skillsDir`.
 */
export function discoverPluginSkillDir(manifest, pluginDir) {
  if (!manifest?.skillsDir) return null;
  const check = resolveInsidePluginDir(pluginDir, manifest.skillsDir, "skillsDir");
  if (!check.ok) return null;
  try {
    if (fs.existsSync(check.absPath) && fs.statSync(check.absPath).isDirectory()) {
      return check.absPath;
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Normalize a plugin-registered tool definition into pi-coding-agent custom tool format
 * with permission enforcement and error isolation.
 */
export function wrapPluginTool(pluginId, toolDef, { permissions, onError }) {
  if (!toolDef || typeof toolDef !== "object") {
    throw new Error(`Plugin "${pluginId}" registerTool requires a tool definition object`);
  }
  const rawName = String(toolDef.name || "").trim();
  if (!rawName) {
    throw new Error(`Plugin "${pluginId}" registerTool requires a non-empty "name"`);
  }
  if (typeof toolDef.execute !== "function") {
    throw new Error(`Plugin "${pluginId}" tool "${rawName}" requires an execute() function`);
  }

  const requiredPerms = Array.isArray(toolDef.requiredPermissions)
    ? toolDef.requiredPermissions
    : toolDef.permission
      ? [toolDef.permission]
      : [];
  const permSet = new Set(permissions || []);

  const canonicalName = toolDef.preserveName === true ? rawName : canonicalPluginToolName(pluginId, rawName);
  const readOnly = Boolean(toolDef.readOnly || toolDef.metadata?.readOnly || toolDef.annotations?.readOnlyHint);
  const idempotent = Boolean(toolDef.idempotent || toolDef.metadata?.idempotent || readOnly);

  return {
    name: canonicalName,
    label: String(toolDef.label || `[Plugin:${pluginId}] ${rawName}`),
    description: String(toolDef.description || `Plugin tool ${rawName} from ${pluginId}`).trim(),
    parameters: canonicalizePluginSchema(toolDef.parameters || toolDef.inputSchema),
    metadata: {
      source: "plugin",
      pluginId,
      originalTool: rawName,
      readOnly,
      idempotent,
      parallelSafe: Boolean(toolDef.parallelSafe ?? (readOnly || idempotent)),
      isConcurrencySafe: Boolean(toolDef.isConcurrencySafe ?? toolDef.parallelSafe ?? (readOnly || idempotent)),
      requiredPermissions: [...requiredPerms],
    },
    execute: async (toolCallId, params = {}, signal, onUpdate, ctx) => {
      for (const perm of requiredPerms) {
        if (!permSet.has(perm)) {
          throw new PluginPermissionError(pluginId, perm, `required by tool "${rawName}"`);
        }
      }
      try {
        const res = await toolDef.execute(toolCallId, params, signal, onUpdate, ctx);
        if (res && typeof res === "object" && Array.isArray(res.content)) {
          return res;
        }
        if (typeof res === "string") {
          return { content: [{ type: "text", text: res }], details: { pluginId, tool: rawName } };
        }
        return {
          content: [{ type: "text", text: res === undefined ? "ok" : JSON.stringify(res, null, 2) }],
          details: { pluginId, tool: rawName },
        };
      } catch (err) {
        onError?.(err, `tool:${rawName}`);
        if (err instanceof PluginPermissionError) throw err;
        const wrapped = new Error(`Plugin "${pluginId}" tool "${rawName}" failed: ${err?.message || err}`);
        wrapped.isToolError = true;
        wrapped.pluginId = pluginId;
        wrapped.cause = err;
        throw wrapped;
      }
    },
  };
}

/**
 * Create the permission-checked activation context passed to a plugin's `activate(ctx)`.
 */
export function createPluginContext({
  manifest,
  pluginDir,
  mcpManager = null,
  registerTool,
  registerHook,
  onError,
}) {
  const pluginId = manifest.id;
  const permSet = new Set(manifest.permissions || []);
  const declaredHooks = new Set(manifest.hooks || []);
  const scopedLog = createLogger(`plugin.${pluginId}`);

  const hasPermission = (perm) => permSet.has(String(perm));
  const requirePermission = (perm, detail = "") => {
    if (!hasPermission(perm)) {
      throw new PluginPermissionError(pluginId, perm, detail);
    }
  };

  // Guarded filesystem helper: requires "fs" permission and enforces D:-only writes
  const guardedFs = Object.freeze({
    readFile: (targetPath, encoding = "utf8") => {
      requirePermission("fs", "fs.readFile");
      return fs.readFileSync(path.resolve(targetPath), encoding);
    },
    writeFile: (targetPath, content, encoding = "utf8") => {
      requirePermission("fs", "fs.writeFile");
      const safe = assertNotC(targetPath, `plugin:${pluginId}:writeFile`);
      fs.mkdirSync(path.dirname(safe), { recursive: true });
      fs.writeFileSync(safe, content, encoding);
      return safe;
    },
    exists: (targetPath) => {
      requirePermission("fs", "fs.exists");
      return fs.existsSync(path.resolve(targetPath));
    },
    readdir: (targetPath) => {
      requirePermission("fs", "fs.readdir");
      return fs.readdirSync(path.resolve(targetPath));
    },
  });

  // Guarded network helper: requires "network" permission
  const guardedFetch = async (url, init) => {
    requirePermission("network", "fetch");
    return globalThis.fetch(url, init);
  };

  // Guarded MCP helper: requires "mcp" permission
  const guardedMcp = Object.freeze({
    getStatus: () => {
      requirePermission("mcp", "mcp.getStatus");
      return mcpManager ? mcpManager.getStatusSnapshot() : { servers: [], totalServers: 0, connectedServers: 0, totalTools: 0 };
    },
    callTool: async (serverName, toolName, args = {}) => {
      requirePermission("mcp", "mcp.callTool");
      if (!mcpManager) throw new Error("MCP manager is not available");
      return mcpManager.callTool(serverName, toolName, args);
    },
  });

  return Object.freeze({
    pluginId,
    pluginDir: path.resolve(pluginDir),
    manifest: Object.freeze({ ...manifest }),
    permissions: Object.freeze([...permSet]),
    log: scopedLog,
    hasPermission,
    requirePermission,
    fs: guardedFs,
    fetch: guardedFetch,
    mcp: guardedMcp,
    registerTool: (toolDef) => {
      const wrapped = wrapPluginTool(pluginId, toolDef, { permissions: permSet, onError });
      registerTool(wrapped);
      return wrapped.name;
    },
    registerHook: (event, handler) => {
      const ev = String(event || "").trim();
      if (!HOOK_SET.has(ev)) {
        throw new Error(`Plugin "${pluginId}" attempted to register unknown hook event "${ev}"`);
      }
      if (declaredHooks.size > 0 && !declaredHooks.has(ev)) {
        throw new Error(`Plugin "${pluginId}" must declare "${ev}" in manifest.hooks before registering it`);
      }
      if (typeof handler !== "function") {
        throw new Error(`Plugin "${pluginId}" hook "${ev}" handler must be a function`);
      }
      registerHook(ev, handler);
    },
  });
}

export default {
  PluginPermissionError,
  sanitizePluginSegment,
  canonicalPluginToolName,
  parsePluginToolName,
  loadPluginModule,
  discoverPluginSkillDir,
  wrapPluginTool,
  createPluginContext,
};
