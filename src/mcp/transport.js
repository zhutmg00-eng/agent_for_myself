/**
 * MCP (Model Context Protocol) Transports — JSON-RPC 2.0 over stdio and Streamable HTTP / SSE.
 *
 * Design guarantees:
 *   - Zero third-party dependencies (Node built-ins only).
 *   - Safe `${ENV_VAR}` and `${ENV_VAR:-default}` expansion for config strings/headers/env.
 *   - Child-process env isolation: TEMP/TMP/TMPDIR/XDG_* always stay under D: (never C:).
 *   - Clean shutdown (stdin close -> SIGTERM -> fallback SIGKILL) and bounded stderr capture.
 *   - Full Streamable HTTP + SSE support with automatic `Mcp-Session-Id` propagation.
 */
import { spawn } from "node:child_process";
import { buildIsolatedChildEnv as buildConfigIsolatedChildEnv, DIRS, ensureDirs } from "../config.js";
import { createLogger } from "../log.js";

const log = createLogger("mcp.transport");

const MAX_STDERR_BYTES = 8192;
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 600;

/**
 * Expand `${VAR}` and `${VAR:-fallback}` safely against `env` (defaults to `process.env`).
 * Missing variables expand to `fallback` (or `""`), never throwing.
 */
export function expandEnvString(value, env = process.env) {
  if (typeof value !== "string" || !value.includes("${")) return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g, (_match, name, fallback) => {
    const val = env && Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined;
    if (val !== undefined && val !== "") return String(val);
    return fallback !== undefined ? String(fallback) : "";
  });
}

/** Recursively expand `${ENV_VAR}` across strings, arrays, and plain objects. */
export function expandEnvDeep(value, env = process.env) {
  if (typeof value === "string") return expandEnvString(value, env);
  if (Array.isArray(value)) return value.map((item) => expandEnvDeep(item, env));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = expandEnvDeep(v, env);
    }
    return out;
  }
  return value;
}

/**
 * Build an isolated child-process environment that keeps caches/temp off C: drive
 * (delegating to `src/config.js:buildIsolatedChildEnv` with safe `${ENV_VAR}` expansion).
 */
export function buildIsolatedChildEnv(extraEnv = {}, baseEnv = process.env) {
  try {
    ensureDirs();
  } catch {
    /* ignore in restricted test sandboxes */
  }
  const expandedExtra = {};
  if (extraEnv && typeof extraEnv === "object") {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined || v === null) continue;
      expandedExtra[k] = expandEnvString(String(v), baseEnv);
    }
  }
  return buildConfigIsolatedChildEnv(expandedExtra, { baseEnv, isolateAppData: true });
}

/**
 * Terminate a child process tree cleanly: on Windows uses `taskkill /PID <pid> /T /F`
 * to prevent orphaned grandchildren (e.g. npx/node/python), falling back to `child.kill()`.
 */
export function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  const pid = child.pid;
  if (process.platform === "win32" && Number.isInteger(pid) && pid > 0) {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      });
      killer.on("error", () => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      });
      killer.unref?.();
      return;
    } catch {
      /* fall through to child.kill */
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    /* ignore */
  }
}

/**
 * Newline-delimited JSON-RPC 2.0 stdio transport for local MCP server subprocesses.
 */
export class StdioMcpTransport {
  /**
   * @param {{
   *   command: string,
   *   args?: string[],
   *   env?: Record<string, string>,
   *   cwd?: string,
   *   name?: string,
   * }} config
   */
  constructor(config = {}) {
    this.type = "stdio";
    this.name = String(config.name || "mcp-stdio");
    this.command = expandEnvString(String(config.command || "").trim());
    this.args = Array.isArray(config.args) ? config.args.map((a) => expandEnvString(String(a))) : [];
    this.env = config.env && typeof config.env === "object" ? { ...config.env } : {};
    this.cwd = config.cwd ? expandEnvString(String(config.cwd)) : undefined;

    this._child = null;
    this._buffer = "";
    this._stderrChunks = [];
    this._stderrBytes = 0;
    this._closed = false;
    this._closing = false;

    this.onMessage = null;
    this.onError = null;
    this.onClose = null;
  }

  get isOpen() {
    return Boolean(this._child && !this._closed && !this._closing && this._child.exitCode === null);
  }

  get pid() {
    return this._child?.pid ?? null;
  }

  get stderrText() {
    return this._stderrChunks.join("");
  }

  async start() {
    if (!this.command) {
      throw new Error(`MCP stdio transport (${this.name}) requires a non-empty command`);
    }
    if (this._child && !this._closed) return;

    this._closed = false;
    this._closing = false;
    this._buffer = "";
    this._stderrChunks = [];
    this._stderrBytes = 0;

    const childEnv = buildIsolatedChildEnv(this.env, process.env);

    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      let child;
      try {
        child = spawn(this.command, this.args, {
          cwd: this.cwd || undefined,
          env: childEnv,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          shell: false,
        });
      } catch (err) {
        done(err);
        return;
      }

      this._child = child;
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");

      // Prevent uncaught EPIPE if the child exits while stdin.write() is in flight
      child.stdin?.on("error", (err) => {
        if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED" || this._closing) {
          log.debug(`[${this.name}] stdin closed (${err?.code || err?.message})`);
          return;
        }
        log.warn(`[${this.name}] stdin error:`, err?.message || err);
        this.onError?.(err);
      });

      child.once("spawn", () => done(null));

      child.once("error", (err) => {
        if (!settled) {
          this._closed = true;
          done(err);
          return;
        }
        log.warn(`[${this.name}] process error:`, err?.message || err);
        this.onError?.(err);
      });

      child.stdout?.on("data", (chunk) => {
        this._buffer += String(chunk);
        this._drainBuffer();
      });

      child.stderr?.on("data", (chunk) => {
        const text = String(chunk);
        this._stderrChunks.push(text);
        this._stderrBytes += Buffer.byteLength(text, "utf8");
        while (this._stderrBytes > MAX_STDERR_BYTES && this._stderrChunks.length > 1) {
          const removed = this._stderrChunks.shift();
          this._stderrBytes -= Buffer.byteLength(removed, "utf8");
        }
      });

      child.once("close", (code, signal) => {
        this._drainBuffer();
        const wasClosing = this._closing;
        this._closed = true;
        this._child = null;
        if (!settled) {
          done(new Error(`MCP process exited before ready (code=${code}, signal=${signal})${this.stderrText ? `: ${this.stderrText.trim().slice(0, 300)}` : ""}`));
          return;
        }
        this.onClose?.({ code, signal, expected: wasClosing, stderr: this.stderrText.trim() });
      });
    });
  }

  _drainBuffer() {
    let newlineIdx = this._buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = this._buffer.slice(0, newlineIdx).replace(/\r$/, "").trim();
      this._buffer = this._buffer.slice(newlineIdx + 1);
      if (line) {
        try {
          const msg = JSON.parse(line);
          this.onMessage?.(msg);
        } catch (err) {
          log.debug(`[${this.name}] ignoring non-JSON stdout line:`, line.slice(0, 160));
          this.onError?.(new Error(`Invalid JSON-RPC frame from ${this.name}: ${err?.message || err}`));
        }
      }
      newlineIdx = this._buffer.indexOf("\n");
    }
  }

  async send(message) {
    if (!this.isOpen || !this._child?.stdin || this._child.stdin.destroyed) {
      throw new Error(`MCP stdio transport (${this.name}) is not open`);
    }
    const payload = `${JSON.stringify(message)}\n`;
    await new Promise((resolve, reject) => {
      this._child.stdin.write(payload, "utf8", (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async close() {
    if (this._closed || !this._child) {
      this._closed = true;
      return;
    }
    this._closing = true;
    const child = this._child;

    await new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        clearTimeout(hardTimer);
        this._closed = true;
        this._child = null;
        resolve();
      };

      child.once("close", done);

      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }

      const killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }, 150);
      killTimer.unref?.();

      const hardTimer = setTimeout(() => {
        killProcessTree(child);
        done();
      }, CLOSE_GRACE_MS);
      hardTimer.unref?.();
    });
  }
}

/**
 * Parse a Server-Sent Events (SSE) payload into individual `data` strings.
 * Handles both `\r\n` and `\n`, multi-line `data:` fields, and comment lines (`:`).
 */
export function parseSseEvents(text) {
  const events = [];
  const raw = String(text ?? "").replace(/\r\n/g, "\n");
  const blocks = raw.split(/\n\n+/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines = [];
    let eventName = "message";
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim() || "message";
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).replace(/^ /, ""));
      }
    }
    if (dataLines.length) {
      events.push({ event: eventName, data: dataLines.join("\n") });
    }
  }
  return events;
}

/**
 * Streamable HTTP / SSE JSON-RPC 2.0 transport for remote or local HTTP MCP servers.
 */
export class HttpMcpTransport {
  /**
   * @param {{
   *   url: string,
   *   headers?: Record<string, string>,
   *   timeoutMs?: number,
   *   name?: string,
   *   fetchImpl?: typeof fetch,
   * }} config
   */
  constructor(config = {}) {
    this.type = "http";
    this.name = String(config.name || "mcp-http");
    this.url = expandEnvString(String(config.url || "").trim());
    this.headers = expandEnvDeep(config.headers && typeof config.headers === "object" ? config.headers : {});
    this.timeoutMs = Math.max(500, Number(config.timeoutMs) || DEFAULT_HTTP_TIMEOUT_MS);
    this._fetch = typeof config.fetchImpl === "function" ? config.fetchImpl : globalThis.fetch;

    this.sessionId = null;
    this._open = false;

    this.onMessage = null;
    this.onError = null;
    this.onClose = null;
  }

  get isOpen() {
    return this._open;
  }

  async start() {
    if (!this.url) {
      throw new Error(`MCP HTTP transport (${this.name}) requires a non-empty url`);
    }
    try {
      new URL(this.url);
    } catch {
      throw new Error(`MCP HTTP transport (${this.name}) received invalid url: ${this.url}`);
    }
    if (typeof this._fetch !== "function") {
      throw new Error("Global fetch API is not available for MCP HTTP transport");
    }
    this._open = true;
  }

  _buildHeaders() {
    const out = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.headers,
    };
    if (this.sessionId) {
      out["Mcp-Session-Id"] = this.sessionId;
    }
    return out;
  }

  async send(message, { timeoutMs } = {}) {
    if (!this._open) {
      throw new Error(`MCP HTTP transport (${this.name}) is not open`);
    }

    const effectiveTimeout = Math.max(500, Number(timeoutMs) || this.timeoutMs);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`MCP HTTP request timed out after ${effectiveTimeout}ms`)), effectiveTimeout);
    timer.unref?.();

    try {
      const response = await this._fetch(this.url, {
        method: "POST",
        headers: this._buildHeaders(),
        body: JSON.stringify(message),
        signal: controller.signal,
      });

      const returnedSessionId = response.headers?.get?.("mcp-session-id");
      if (returnedSessionId) {
        this.sessionId = returnedSessionId;
      }

      // 202 Accepted / 204 No Content: normal for JSON-RPC notifications
      if (response.status === 202 || response.status === 204) {
        return;
      }

      if (!response.ok) {
        const errBody = await response.text().catch(() => "");
        throw new Error(`MCP HTTP ${response.status} ${response.statusText || ""}${errBody ? `: ${errBody.slice(0, 300)}` : ""}`.trim());
      }

      const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase();
      if (contentType.includes("text/event-stream")) {
        await this._consumeSseResponse(response);
        return;
      }

      const text = await response.text();
      if (!text || !text.trim()) return;

      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        for (const item of parsed) this.onMessage?.(item);
      } else {
        this.onMessage?.(parsed);
      }
    } catch (err) {
      const error = err?.name === "AbortError"
        ? new Error(`MCP HTTP request to ${this.name} timed out after ${effectiveTimeout}ms`)
        : err;
      this.onError?.(error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async _consumeSseResponse(response) {
    if (!response.body || typeof response.body.getReader !== "function") {
      const text = await response.text();
      for (const ev of parseSseEvents(text)) {
        this._dispatchSseData(ev.data);
      }
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");

        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const ev of parseSseEvents(block)) {
            this._dispatchSseData(ev.data);
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
      buffer = (buffer + decoder.decode()).replace(/\r\n/g, "\n");
      if (buffer.trim()) {
        for (const ev of parseSseEvents(buffer)) {
          this._dispatchSseData(ev.data);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
  }

  _dispatchSseData(data) {
    const trimmed = String(data ?? "").trim();
    if (!trimmed || trimmed === "[DONE]") return;
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        for (const item of parsed) this.onMessage?.(item);
      } else {
        this.onMessage?.(parsed);
      }
    } catch (err) {
      log.debug(`[${this.name}] ignoring non-JSON SSE data:`, trimmed.slice(0, 120));
    }
  }

  async close() {
    if (!this._open) return;
    this._open = false;
    const sid = this.sessionId;
    this.sessionId = null;

    // Best-effort Streamable HTTP session termination (MCP 2025-03-26 spec)
    if (sid && typeof this._fetch === "function") {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1500);
        timer.unref?.();
        await this._fetch(this.url, {
          method: "DELETE",
          headers: { ...this.headers, "Mcp-Session-Id": sid },
          signal: controller.signal,
        }).catch(() => {});
        clearTimeout(timer);
      } catch {
        /* best effort */
      }
    }
    this.onClose?.({ code: 0, signal: null, expected: true, stderr: "" });
  }
}

/**
 * Instantiate the appropriate transport from a normalized server config.
 */
export function createMcpTransport(config = {}) {
  const transportKind = String(config.transport || config.type || "").trim().toLowerCase();
  if (transportKind === "http" || transportKind === "sse" || transportKind === "streamable-http" || (!config.command && config.url)) {
    return new HttpMcpTransport(config);
  }
  return new StdioMcpTransport(config);
}

export default {
  StdioMcpTransport,
  HttpMcpTransport,
  createMcpTransport,
  expandEnvString,
  expandEnvDeep,
  buildIsolatedChildEnv,
  killProcessTree,
  parseSseEvents,
};
