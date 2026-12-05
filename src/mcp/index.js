/**
 * MCP Facade — singleton manager, custom tool exporter, status snapshot, and
 * lightweight HTTP route handler for `src/api/server.js` integration.
 */
import { McpClient, McpJsonRpcError, MCP_PROTOCOL_VERSION } from "./client.js";
import {
  McpManager,
  canonicalMcpToolName,
  parseMcpToolName,
  canonicalizeMcpInputSchema,
  sanitizeMcpSegment,
} from "./manager.js";
import {
  StdioMcpTransport,
  HttpMcpTransport,
  createMcpTransport,
  expandEnvString,
  expandEnvDeep,
  buildIsolatedChildEnv,
  killProcessTree,
  parseSseEvents,
} from "./transport.js";

let defaultManager = null;

/** Get (or lazily instantiate) the process-wide `McpManager` singleton. */
export function getMcpManager(options = {}) {
  if (!defaultManager) {
    defaultManager = new McpManager(options);
    defaultManager.loadConfig();
  }
  return defaultManager;
}

/** Dispose and reset the singleton (primarily for tests). */
export async function resetMcpManager() {
  if (defaultManager) {
    const prev = defaultManager;
    defaultManager = null;
    await prev.dispose();
  }
}

/**
 * Export deterministically sorted pi-coding-agent custom tools from connected MCP servers.
 */
export function getMcpCustomTools({ botId = null, allowedServers = null, projectDir = null, readOnly = false, manager = null } = {}) {
  const mgr = manager || getMcpManager();
  return mgr.getCustomTools({ botId, allowedServers, projectDir, readOnly });
}

/** Return a JSON-serializable status snapshot for UI / `/api/mcp`. */
export function getMcpStatusSnapshot(manager = null) {
  const mgr = manager || getMcpManager();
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
 * Self-contained route handler for `/api/mcp*` endpoints.
 * Returns `true` if the request matched and was handled, `false` otherwise.
 *
 * Supported routes:
 *   GET    /api/mcp                       -> full status snapshot
 *   GET    /api/mcp/status                -> full status snapshot
 *   GET    /api/mcp/servers               -> { servers }
 *   GET    /api/mcp/tools                 -> { tools }
 *   POST   /api/mcp/reload                -> hot-reload config & reconcile
 *   POST   /api/mcp/servers               -> register/update server ({ name, config, connect, persist })
 *   DELETE /api/mcp/servers/:name         -> unregister server
 *   POST   /api/mcp/servers/:name/connect -> connect server
 *   POST   /api/mcp/servers/:name/disconnect -> disconnect server
 *   POST   /api/mcp/servers/:name/toggle  -> set enabled ({ enabled, persist })
 *   PUT    /api/mcp/servers/:name/enabled -> set enabled ({ enabled, persist })
 *   POST   /api/mcp/servers/:name/ping    -> health check ping
 */
export async function handleMcpRoute(req, res, pathname, opts = {}) {
  const pathStr = String(pathname || "");
  if (pathStr !== "/api/mcp" && !pathStr.startsWith("/api/mcp/")) {
    return false;
  }

  const mgr = opts.manager || getMcpManager();
  const method = String(req?.method || "GET").toUpperCase();

  try {
    if (method === "GET" && (pathStr === "/api/mcp" || pathStr === "/api/mcp/status")) {
      sendJson(res, 200, mgr.getStatusSnapshot());
      return true;
    }

    if (method === "GET" && pathStr === "/api/mcp/servers") {
      sendJson(res, 200, { servers: mgr.listServers() });
      return true;
    }

    if (method === "GET" && pathStr === "/api/mcp/tools") {
      sendJson(res, 200, { tools: mgr.listTools() });
      return true;
    }

    if (method === "POST" && pathStr === "/api/mcp/reload") {
      const body = await readJsonBody(req);
      const snapshot = await mgr.reload({ projectDir: body?.projectDir ?? opts.projectDir });
      sendJson(res, 200, { ok: true, ...snapshot });
      return true;
    }

    if (method === "POST" && pathStr === "/api/mcp/servers") {
      const body = await readJsonBody(req);
      const name = String(body?.name || "").trim();
      const config = body?.config && typeof body.config === "object" ? body.config : body;
      if (!name) {
        sendJson(res, 400, { error: "Missing required field: name" });
        return true;
      }
      const server = await mgr.registerServer(name, config, {
        source: body?.source || "global",
        autoConnect: body?.connect !== false,
        persist: body?.persist !== false,
      });
      sendJson(res, 200, { ok: true, server });
      return true;
    }

    const serverMatch = pathStr.match(/^\/api\/mcp\/servers\/([^/]+)(?:\/([^/]+))?$/);
    if (serverMatch) {
      const name = safeDecode(serverMatch[1]);
      const action = serverMatch[2] ? safeDecode(serverMatch[2]) : null;

      if (!action && method === "GET") {
        const server = mgr.getServerSnapshot(name);
        if (!server) {
          sendJson(res, 404, { error: `Unknown MCP server: ${name}` });
          return true;
        }
        sendJson(res, 200, { server });
        return true;
      }

      if (!action && method === "DELETE") {
        const removed = await mgr.unregisterServer(name, { persist: true });
        if (!removed) {
          sendJson(res, 404, { error: `Unknown MCP server: ${name}` });
          return true;
        }
        sendJson(res, 200, { ok: true, removed: name });
        return true;
      }

      if (action === "connect" && method === "POST") {
        const server = await mgr.connect(name);
        sendJson(res, 200, { ok: true, server });
        return true;
      }

      if (action === "disconnect" && method === "POST") {
        const ok = await mgr.disconnect(name);
        if (!ok) {
          sendJson(res, 404, { error: `Unknown MCP server: ${name}` });
          return true;
        }
        sendJson(res, 200, { ok: true, server: mgr.getServerSnapshot(name) });
        return true;
      }

      if ((action === "toggle" || action === "enabled") && (method === "POST" || method === "PUT")) {
        const body = await readJsonBody(req);
        const current = mgr.getServerSnapshot(name);
        if (!current) {
          sendJson(res, 404, { error: `Unknown MCP server: ${name}` });
          return true;
        }
        const nextEnabled = body?.enabled === undefined ? !current.enabled : Boolean(body.enabled);
        const server = await mgr.setEnabled(name, nextEnabled, { persist: body?.persist !== false });
        sendJson(res, 200, { ok: true, server });
        return true;
      }

      if (action === "ping" && method === "POST") {
        const ping = await mgr.ping(name);
        sendJson(res, 200, ping);
        return true;
      }
    }

    sendJson(res, 404, { error: `Unknown MCP endpoint: ${method} ${pathStr}` });
    return true;
  } catch (err) {
    const msg = err?.message || String(err);
    const status = /unknown mcp server/i.test(msg) ? 404 : /missing|invalid|required/i.test(msg) ? 400 : 500;
    sendJson(res, status, { error: msg });
    return true;
  }
}

export {
  McpManager,
  McpClient,
  McpJsonRpcError,
  MCP_PROTOCOL_VERSION,
  StdioMcpTransport,
  HttpMcpTransport,
  createMcpTransport,
  canonicalMcpToolName,
  parseMcpToolName,
  canonicalizeMcpInputSchema,
  sanitizeMcpSegment,
  expandEnvString,
  expandEnvDeep,
  buildIsolatedChildEnv,
  killProcessTree,
  parseSseEvents,
};

export default {
  getMcpManager,
  resetMcpManager,
  getMcpCustomTools,
  getMcpStatusSnapshot,
  handleMcpRoute,
  McpManager,
  McpClient,
};
