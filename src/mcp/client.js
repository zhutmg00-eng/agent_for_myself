/**
 * Native MCP (Model Context Protocol) JSON-RPC 2.0 Client.
 *
 * Implements the full MCP client lifecycle over any transport (stdio or Streamable HTTP/SSE):
 *   - initialize handshake + notifications/initialized
 *   - tools/list (paginated) + tools/call
 *   - resources/list + resources/read
 *   - prompts/list + prompts/get
 *   - ping / health checks
 *   - server notifications (e.g. notifications/tools/list_changed)
 */
import { createLogger } from "../log.js";
import { createMcpTransport } from "./transport.js";

const log = createLogger("mcp.client");

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_PAGES = 20;

export class McpJsonRpcError extends Error {
  constructor(message, { code = -32000, data = undefined, method = null } = {}) {
    super(message);
    this.name = "McpJsonRpcError";
    this.code = code;
    this.data = data;
    this.method = method;
  }
}

export class McpClient {
  /**
   * @param {{
   *   name?: string,
   *   transport?: object,
   *   config?: object,
   *   clientInfo?: { name: string, version: string },
   *   requestTimeoutMs?: number,
   *   onNotification?: (msg: object) => void,
   *   onClose?: (info: object) => void,
   *   onError?: (err: Error) => void,
   * }} [options]
   */
  constructor(options = {}) {
    this.name = String(options.name || options.config?.name || "mcp");
    this.transport = options.transport || createMcpTransport({ ...(options.config || {}), name: this.name });
    this.clientInfo = options.clientInfo || { name: "AgentFusion", version: "1.0.0" };
    this.requestTimeoutMs = Math.max(500, Number(options.requestTimeoutMs || options.config?.timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);

    this._nextId = 1;
    /** @type {Map<number|string, { resolve: Function, reject: Function, timer: any, method: string }>} */
    this._pending = new Map();
    this._notificationHandlers = new Set();
    if (typeof options.onNotification === "function") {
      this._notificationHandlers.add(options.onNotification);
    }
    this._onClose = typeof options.onClose === "function" ? options.onClose : null;
    this._onError = typeof options.onError === "function" ? options.onError : null;

    this.initialized = false;
    this.protocolVersion = null;
    this.serverInfo = null;
    this.serverCapabilities = {};

    this._bindTransport();
  }

  _bindTransport() {
    this.transport.onMessage = (msg) => this._handleMessage(msg);
    this.transport.onError = (err) => {
      log.debug(`[${this.name}] transport error:`, err?.message || err);
      this._onError?.(err);
    };
    this.transport.onClose = (info) => {
      this.initialized = false;
      this._rejectAllPending(
        new Error(`MCP server "${this.name}" disconnected${info?.stderr ? `: ${info.stderr.slice(0, 240)}` : ""}`),
      );
      this._onClose?.(info);
    };
  }

  get isConnected() {
    return Boolean(this.initialized && this.transport?.isOpen);
  }

  onNotification(handler) {
    if (typeof handler === "function") this._notificationHandlers.add(handler);
    return () => this._notificationHandlers.delete(handler);
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    // JSON-RPC Response (has id and either result or error)
    if (msg.id !== undefined && msg.id !== null && ("result" in msg || "error" in msg)) {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(
          new McpJsonRpcError(
            msg.error.message || `MCP JSON-RPC error (${msg.error.code ?? "unknown"})`,
            { code: msg.error.code, data: msg.error.data, method: pending.method },
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server-initiated request (e.g. ping from server) -> respond politely
    if (msg.id !== undefined && msg.id !== null && typeof msg.method === "string") {
      if (msg.method === "ping") {
        this.transport.send({ jsonrpc: "2.0", id: msg.id, result: {} }).catch(() => {});
      } else {
        this.transport
          .send({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Client method not supported: ${msg.method}` },
          })
          .catch(() => {});
      }
      return;
    }

    // Server notification (method without id)
    if (typeof msg.method === "string") {
      for (const handler of this._notificationHandlers) {
        try {
          handler(msg);
        } catch (err) {
          log.warn(`[${this.name}] notification handler error:`, err?.message || err);
        }
      }
    }
  }

  _rejectAllPending(err) {
    for (const [id, entry] of this._pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this._pending.delete(id);
    }
  }

  /**
   * Send a JSON-RPC 2.0 request and await the correlated response.
   */
  async request(method, params = undefined, opts = {}) {
    const id = this._nextId++;
    const timeoutMs = Math.max(500, Number(opts.timeoutMs) || this.requestTimeoutMs);
    const frame = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        reject(new Error(`MCP request "${method}" to "${this.name}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this._pending.set(id, { resolve, reject, timer, method });

      Promise.resolve(this.transport.send(frame, { timeoutMs })).catch((err) => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  /** Send a JSON-RPC 2.0 notification (no response expected). */
  async notify(method, params = undefined) {
    const frame = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    };
    await this.transport.send(frame);
  }

  /** Start transport and perform MCP `initialize` + `notifications/initialized` handshake. */
  async connect() {
    await this.transport.start();
    const res = await this.request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        roots: { listChanged: false },
      },
      clientInfo: this.clientInfo,
    });

    this.protocolVersion = res?.protocolVersion || MCP_PROTOCOL_VERSION;
    this.serverInfo = res?.serverInfo || null;
    this.serverCapabilities = res?.capabilities || {};
    this.initialized = true;

    try {
      await this.notify("notifications/initialized");
    } catch (err) {
      log.debug(`[${this.name}] notifications/initialized warning:`, err?.message || err);
    }

    return {
      protocolVersion: this.protocolVersion,
      serverInfo: this.serverInfo,
      capabilities: this.serverCapabilities,
    };
  }

  /** Alias for `connect()`. */
  async initialize() {
    return this.connect();
  }

  /** Lightweight health check ping. */
  async ping(opts = {}) {
    const started = Date.now();
    try {
      await this.request("ping", {}, { timeoutMs: opts.timeoutMs || 5000 });
      return { ok: true, latencyMs: Date.now() - started };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, error: err?.message || String(err) };
    }
  }

  /** List all tools exposed by this server (follows pagination cursors safely). */
  async listTools({ cursor } = {}) {
    const all = [];
    let nextCursor = cursor;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const params = nextCursor ? { cursor: nextCursor } : {};
      const res = await this.request("tools/list", params);
      if (Array.isArray(res?.tools)) {
        all.push(...res.tools);
      }
      if (!res?.nextCursor || res.nextCursor === nextCursor) break;
      nextCursor = res.nextCursor;
    }
    return all;
  }

  /** Invoke an MCP tool by name with JSON arguments. */
  async callTool(name, args = {}, opts = {}) {
    const res = await this.request(
      "tools/call",
      {
        name: String(name),
        arguments: args && typeof args === "object" ? args : {},
      },
      opts,
    );
    return {
      content: Array.isArray(res?.content) ? res.content : [],
      isError: Boolean(res?.isError),
      structuredContent: res?.structuredContent,
    };
  }

  /** List resources exposed by this server. */
  async listResources({ cursor } = {}) {
    const all = [];
    let nextCursor = cursor;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const params = nextCursor ? { cursor: nextCursor } : {};
      const res = await this.request("resources/list", params);
      if (Array.isArray(res?.resources)) {
        all.push(...res.resources);
      }
      if (!res?.nextCursor || res.nextCursor === nextCursor) break;
      nextCursor = res.nextCursor;
    }
    return all;
  }

  /** Read a resource by URI. */
  async readResource(uri) {
    const res = await this.request("resources/read", { uri: String(uri) });
    return {
      contents: Array.isArray(res?.contents) ? res.contents : [],
    };
  }

  /** List prompts exposed by this server. */
  async listPrompts({ cursor } = {}) {
    const all = [];
    let nextCursor = cursor;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const params = nextCursor ? { cursor: nextCursor } : {};
      const res = await this.request("prompts/list", params);
      if (Array.isArray(res?.prompts)) {
        all.push(...res.prompts);
      }
      if (!res?.nextCursor || res.nextCursor === nextCursor) break;
      nextCursor = res.nextCursor;
    }
    return all;
  }

  /** Render / fetch a prompt by name and arguments. */
  async getPrompt(name, args = {}) {
    const res = await this.request("prompts/get", {
      name: String(name),
      arguments: args && typeof args === "object" ? args : {},
    });
    return {
      description: res?.description || "",
      messages: Array.isArray(res?.messages) ? res.messages : [],
    };
  }

  /** Cleanly close transport and cancel pending requests. */
  async close() {
    this.initialized = false;
    this._rejectAllPending(new Error(`MCP client "${this.name}" closed`));
    await this.transport.close();
  }
}

export default McpClient;
