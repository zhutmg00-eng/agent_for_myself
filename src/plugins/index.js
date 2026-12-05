/**
 * Plugin System Facade — singleton manager, custom tool exporter, hook runner,
 * status snapshot, and lightweight HTTP route handler for `src/api/server.js`.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PluginRegistry, PluginManager } from "./registry.js";
import {
  MANIFEST_FILENAMES,
  PLUGIN_PERMISSIONS,
  PLUGIN_HOOK_EVENTS,
  validateManifest,
  readManifestFromDir,
  resolveInsidePluginDir,
} from "./manifest.js";
import {
  PluginPermissionError,
  canonicalPluginToolName,
  parsePluginToolName,
  sanitizePluginSegment,
  loadPluginModule,
  createPluginContext,
  discoverPluginSkillDir,
} from "./loader.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BUILTIN_PLUGINS_DIR = path.join(THIS_DIR, "builtin");

let defaultManager = null;

/** Get (or lazily instantiate) the process-wide `PluginManager` singleton. */
export function getPluginManager(options = {}) {
  if (!defaultManager) {
    defaultManager = new PluginManager(options);
    defaultManager.discover();
  }
  return defaultManager;
}

/** Dispose and reset the singleton (primarily for tests). */
export async function resetPluginManager() {
  if (defaultManager) {
    const prev = defaultManager;
    defaultManager = null;
    await prev.dispose();
  }
}

/** Export deterministic, sorted pi-coding-agent custom tools from all active plugins. */
export function getPluginCustomTools(ctx = {}) {
  const mgr = ctx?.manager || getPluginManager();
  return mgr.getCustomTools({
    botId: ctx?.botId || null,
    readOnly: Boolean(ctx?.readOnly),
    allowedPlugins: ctx?.allowedPlugins || null,
  });
}

/** Execute a plugin lifecycle hook safely across all active plugins. */
export async function runPluginHook(event, payload = {}, opts = {}) {
  const mgr = opts?.manager || getPluginManager();
  return mgr.runHook(event, payload);
}

/** Return a JSON-serializable plugin status snapshot for UI / `/api/plugins`. */
export function getPluginStatusSnapshot(manager = null) {
  const mgr = manager || getPluginManager();
  return mgr.getStatusSnapshot();
}

/* ----------------------------------------------------------- HTTP Route Helper */

function sendJson(res, status, data) {
  if (res.writableEnded || res.headersSent) return;
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  if (req.body && typeof req.body === "object") return req.body;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function safeDecode(seg) {
  try {
    return decodeURIComponent(String(seg || ""));
  } catch {
    return String(seg || "");
  }
}

/**
 * Self-contained route handler for `/api/plugins*` endpoints.
 * Returns `true` if the request matched and was handled, `false` otherwise.
 *
 * Supported routes:
 *   GET    /api/plugins                -> full status snapshot
 *   GET    /api/plugins/status         -> full status snapshot
 *   GET    /api/plugins/:id            -> single plugin snapshot
 *   POST   /api/plugins/reload         -> re-discover & reload plugins
 *   POST   /api/plugins/install        -> install from local directory ({ sourceDir, activate })
 *   POST   /api/plugins/:id/enable     -> enable & activate plugin
 *   POST   /api/plugins/:id/disable    -> disable & deactivate plugin
 *   POST   /api/plugins/:id/toggle     -> toggle enabled state ({ enabled? })
 *   DELETE /api/plugins/:id            -> uninstall global plugin
 */
export async function handlePluginRoute(req, res, pathname, opts = {}) {
  const pathStr = String(pathname || "");
  if (pathStr !== "/api/plugins" && !pathStr.startsWith("/api/plugins/")) {
    return false;
  }

  const mgr = opts.manager || getPluginManager();
  const method = String(req?.method || "GET").toUpperCase();

  try {
    if (method === "GET" && (pathStr === "/api/plugins" || pathStr === "/api/plugins/status")) {
      sendJson(res, 200, mgr.getStatusSnapshot());
      return true;
    }

    if (method === "POST" && pathStr === "/api/plugins/reload") {
      const body = await readJsonBody(req);
      const snapshot = await mgr.reload({
        projectDir: body?.projectDir ?? opts.projectDir,
        autoConnectMcp: Boolean(body?.autoConnectMcp),
      });
      sendJson(res, 200, { ok: true, ...snapshot });
      return true;
    }

    if (method === "POST" && pathStr === "/api/plugins/install") {
      const body = await readJsonBody(req);
      const sourceDir = String(body?.sourceDir || body?.path || "").trim();
      if (!sourceDir) {
        sendJson(res, 400, { error: "Missing required field: sourceDir" });
        return true;
      }
      const plugin = await mgr.installFromDir(sourceDir, {
        activate: body?.activate !== false,
        overwrite: body?.overwrite !== false,
      });
      sendJson(res, 200, { ok: true, plugin });
      return true;
    }

    const pluginMatch = pathStr.match(/^\/api\/plugins\/([^/]+)(?:\/([^/]+))?$/);
    if (pluginMatch) {
      const id = safeDecode(pluginMatch[1]);
      const action = pluginMatch[2] ? safeDecode(pluginMatch[2]) : null;

      if (!action && method === "GET") {
        const plugin = mgr.getPluginSnapshot(id);
        if (!plugin) {
          sendJson(res, 404, { error: `Unknown plugin: ${id}` });
          return true;
        }
        sendJson(res, 200, { plugin });
        return true;
      }

      if (!action && method === "DELETE") {
        const removed = await mgr.uninstall(id);
        if (!removed) {
          sendJson(res, 404, { error: `Unknown plugin: ${id}` });
          return true;
        }
        sendJson(res, 200, { ok: true, removed: id });
        return true;
      }

      if (action === "enable" && method === "POST") {
        const plugin = await mgr.setEnabled(id, true, { persist: true });
        sendJson(res, 200, { ok: true, plugin });
        return true;
      }

      if (action === "disable" && method === "POST") {
        const plugin = await mgr.setEnabled(id, false, { persist: true });
        sendJson(res, 200, { ok: true, plugin });
        return true;
      }

      if (action === "toggle" && (method === "POST" || method === "PUT")) {
        const body = await readJsonBody(req);
        const current = mgr.getPluginSnapshot(id);
        if (!current) {
          sendJson(res, 404, { error: `Unknown plugin: ${id}` });
          return true;
        }
        const nextEnabled = body?.enabled === undefined ? !current.enabled : Boolean(body.enabled);
        const plugin = await mgr.setEnabled(id, nextEnabled, { persist: body?.persist !== false });
        sendJson(res, 200, { ok: true, plugin });
        return true;
      }
    }

    sendJson(res, 404, { error: `Unknown plugin endpoint: ${method} ${pathStr}` });
    return true;
  } catch (err) {
    const msg = err?.message || String(err);
    const status = /unknown plugin/i.test(msg) ? 404 : /invalid|missing|cannot|required/i.test(msg) ? 400 : 500;
    sendJson(res, status, { error: msg });
    return true;
  }
}

export {
  PluginRegistry,
  PluginManager,
  MANIFEST_FILENAMES,
  PLUGIN_PERMISSIONS,
  PLUGIN_HOOK_EVENTS,
  validateManifest,
  readManifestFromDir,
  resolveInsidePluginDir,
  PluginPermissionError,
  canonicalPluginToolName,
  parsePluginToolName,
  sanitizePluginSegment,
  loadPluginModule,
  createPluginContext,
  discoverPluginSkillDir,
};

export default {
  getPluginManager,
  resetPluginManager,
  getPluginCustomTools,
  runPluginHook,
  getPluginStatusSnapshot,
  handlePluginRoute,
  BUILTIN_PLUGINS_DIR,
  PluginManager,
  PluginRegistry,
};
