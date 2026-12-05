/**
 * PluginRegistry / PluginManager — discovers, validates, activates, isolates,
 * and manages AgentFusion plugins from `<DATA_ROOT>/plugins` and `<projectDir>/.fusion/plugins`.
 *
 * Guarantees:
 *   - Strict manifest validation (`fusion-plugin.json` or `plugin.json`).
 *   - Fault isolation: a crashing plugin (bad manifest, syntax error, throwing activate/hook/tool)
 *     never crashes the host agent or other plugins.
 *   - Permission enforcement (`fs`, `network`, `shell`, `mcp`, `browser`), including requiring
 *     `"mcp"` permission before auto-registering bundled `mcpServers` into `McpManager`.
 *   - Deterministic sorted tool and hook ordering so LLM KV-cache prefixes stay byte-stable.
 */
import fs from "node:fs";
import path from "node:path";
import { DATA_ROOT, assertNotC } from "../config.js";
import { createLogger } from "../log.js";
import { PLUGIN_HOOK_EVENTS, readManifestFromDir } from "./manifest.js";
import {
  createPluginContext,
  discoverPluginSkillDir,
  loadPluginModule,
  PluginPermissionError,
} from "./loader.js";

const log = createLogger("plugins.registry");

function readStateFile(statePath) {
  try {
    if (!fs.existsSync(statePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeStateFile(statePath, data) {
  const safe = assertNotC(statePath, "plugins-state.json");
  fs.mkdirSync(path.dirname(safe), { recursive: true });
  fs.writeFileSync(safe, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function listImmediateSubdirs(rootDir) {
  try {
    if (!rootDir || !fs.existsSync(rootDir)) return [];
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => path.join(rootDir, e.name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function copyDirRecursive(src, dest) {
  assertNotC(dest, "plugin install dir");
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export class PluginRegistry {
  /**
   * @param {{
   *   dataRoot?: string,
   *   pluginsDir?: string,
   *   stateFile?: string,
   *   mcpManager?: object|null,
   *   extraDirs?: string[],
   * }} [options]
   */
  constructor(options = {}) {
    this.dataRoot = path.resolve(options.dataRoot || DATA_ROOT);
    this.pluginsDir = path.resolve(options.pluginsDir || path.join(this.dataRoot, "plugins"));
    this.stateFile = path.resolve(options.stateFile || path.join(this.dataRoot, ".fusion", "plugins-state.json"));
    this.mcpManager = options.mcpManager || null;
    this.extraDirs = Array.isArray(options.extraDirs) ? options.extraDirs.map((d) => path.resolve(d)) : [];

    /** @type {Map<string, object>} */
    this._plugins = new Map();
    this._projectDir = null;
    this._reloadSeq = 0;
  }

  /** Attach or swap the `McpManager` used for bundled plugin `mcpServers`. */
  setMcpManager(mcpManager) {
    this.mcpManager = mcpManager || null;
  }

  /**
   * Discover all plugin directories from `<DATA_ROOT>/plugins`, `<projectDir>/.fusion/plugins`,
   * and any configured `extraDirs`. Validates manifests without throwing.
   */
  discover({ projectDir = this._projectDir, extraDirs = this.extraDirs } = {}) {
    this._projectDir = projectDir ? path.resolve(projectDir) : null;
    if (Array.isArray(extraDirs)) {
      this.extraDirs = extraDirs.map((d) => path.resolve(d));
    }

    const persistedState = readStateFile(this.stateFile);
    const roots = [
      ...this.extraDirs.map((dir) => ({ dir, source: "builtin" })),
      { dir: this.pluginsDir, source: "global" },
      ...(this._projectDir ? [{ dir: path.join(this._projectDir, ".fusion", "plugins"), source: "project" }] : []),
    ];

    const discovered = new Map();

    for (const root of roots) {
      for (const pluginDir of listImmediateSubdirs(root.dir)) {
        const res = readManifestFromDir(pluginDir);
        const fallbackId = path.basename(pluginDir);
        const id = res.ok ? res.manifest.id : `invalid:${fallbackId}`;

        const override = persistedState[id];
        const enabled = res.ok
          ? (override && typeof override.enabled === "boolean" ? override.enabled : res.manifest.enabled)
          : false;

        const existing = this._plugins.get(id);
        discovered.set(id, {
          id,
          dir: pluginDir,
          source: root.source,
          manifestPath: res.manifestPath,
          manifest: res.manifest,
          valid: res.ok,
          errors: res.errors || [],
          enabled,
          state: res.ok ? (existing?.state === "active" && enabled ? "active" : enabled ? "discovered" : "disabled") : "error",
          module: existing?.dir === pluginDir ? existing.module : null,
          tools: existing?.dir === pluginDir ? existing.tools : [],
          hooks: existing?.dir === pluginDir ? existing.hooks : new Map(),
          registeredMcpServers: existing?.dir === pluginDir ? existing.registeredMcpServers : [],
          skillDir: res.ok ? discoverPluginSkillDir(res.manifest, pluginDir) : null,
          lastError: res.ok ? (existing?.lastError || null) : (res.errors?.join("; ") || "Invalid manifest"),
          errorCount: existing?.errorCount || (res.ok ? 0 : 1),
          activatedAt: existing?.activatedAt || null,
        });
      }
    }

    // Replace registry map cleanly
    this._plugins = discovered;
    return this.listPlugins();
  }

  /** Discover and activate all valid, enabled plugins (isolating any individual plugin error). */
  async loadAll({ projectDir = this._projectDir, extraDirs = this.extraDirs, autoConnectMcp = false } = {}) {
    this.discover({ projectDir, extraDirs });
    const ids = [...this._plugins.keys()].sort();
    const results = [];
    for (const id of ids) {
      const entry = this._plugins.get(id);
      if (!entry.valid) {
        results.push({ id, ok: false, state: "error", error: entry.lastError });
        continue;
      }
      if (!entry.enabled) {
        entry.state = "disabled";
        results.push({ id, ok: true, state: "disabled", error: null });
        continue;
      }
      const res = await this.activate(id, { autoConnectMcp });
      results.push(res);
    }
    return results;
  }

  /** Activate a single discovered plugin with full fault isolation. */
  async activate(pluginId, { autoConnectMcp = false } = {}) {
    const entry = this._plugins.get(pluginId);
    if (!entry) return { id: pluginId, ok: false, state: "error", error: `Unknown plugin: ${pluginId}` };
    if (!entry.valid) {
      entry.state = "error";
      return { id: pluginId, ok: false, state: "error", error: entry.lastError };
    }
    if (entry.state === "active") {
      return { id: pluginId, ok: true, state: "active", error: null };
    }

    entry.state = "loading";
    entry.lastError = null;
    entry.tools = [];
    entry.hooks = new Map();
    entry.registeredMcpServers = [];

    const recordPluginError = (err, where) => {
      entry.errorCount += 1;
      entry.lastError = `${where}: ${err?.message || err}`;
      log.warn(`[plugin:${pluginId}] ${where} error:`, err?.message || err);
    };

    try {
      // 1. Auto-register bundled MCP servers if declared
      const mcpServers = entry.manifest.mcpServers || {};
      const serverNames = Object.keys(mcpServers).sort();
      if (serverNames.length > 0) {
        if (!entry.manifest.permissions.includes("mcp")) {
          throw new PluginPermissionError(
            pluginId,
            "mcp",
            `declares mcpServers (${serverNames.join(", ")}) without "mcp" permission`,
          );
        }
        if (this.mcpManager) {
          for (const srvName of serverNames) {
            await this.mcpManager.registerServer(srvName, mcpServers[srvName], {
              source: `plugin:${pluginId}`,
              autoConnect: Boolean(autoConnectMcp),
              persist: false,
            });
            entry.registeredMcpServers.push(srvName);
          }
        }
      }

      // 2. Load & activate ESM entry if present
      if (entry.manifest.entry) {
        this._reloadSeq += 1;
        const mod = await loadPluginModule(entry.manifest, entry.dir, {
          cacheBuster: `${Date.now()}-${this._reloadSeq}`,
        });
        entry.module = mod;

        const ctx = createPluginContext({
          manifest: entry.manifest,
          pluginDir: entry.dir,
          mcpManager: this.mcpManager,
          registerTool: (toolDef) => {
            entry.tools.push(toolDef);
          },
          registerHook: (event, handler) => {
            if (!entry.hooks.has(event)) entry.hooks.set(event, []);
            entry.hooks.get(event).push(handler);
          },
          onError: recordPluginError,
        });

        // Support static exported tools/hooks arrays/maps in addition to activate(ctx)
        if (Array.isArray(mod?.tools)) {
          for (const t of mod.tools) ctx.registerTool(t);
        }
        if (mod?.hooks && typeof mod.hooks === "object") {
          for (const [ev, handler] of Object.entries(mod.hooks)) {
            if (typeof handler === "function") ctx.registerHook(ev, handler);
          }
        }

        if (typeof mod?.activate === "function") {
          await mod.activate(ctx);
        }
      }

      // Sort plugin's own tools deterministically
      entry.tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      entry.skillDir = discoverPluginSkillDir(entry.manifest, entry.dir);
      entry.state = "active";
      entry.activatedAt = new Date().toISOString();
      log.info(`[plugin:${pluginId}] activated (${entry.tools.length} tools, ${entry.registeredMcpServers.length} mcpServers)`);
      return { id: pluginId, ok: true, state: "active", error: null };
    } catch (err) {
      // Clean up any partial MCP server registrations on failed activation
      if (this.mcpManager && entry.registeredMcpServers.length) {
        for (const srvName of entry.registeredMcpServers) {
          await this.mcpManager.unregisterServer(srvName).catch(() => {});
        }
        entry.registeredMcpServers = [];
      }
      entry.tools = [];
      entry.hooks = new Map();
      entry.state = "error";
      entry.errorCount += 1;
      entry.lastError = err?.message || String(err);
      log.warn(`[plugin:${pluginId}] activation failed (isolated):`, entry.lastError);
      return { id: pluginId, ok: false, state: "error", error: entry.lastError };
    }
  }

  /** Cleanly deactivate a single plugin (isolating any deactivate() errors). */
  async deactivate(pluginId) {
    const entry = this._plugins.get(pluginId);
    if (!entry) return false;

    if (entry.module && typeof entry.module.deactivate === "function") {
      try {
        await entry.module.deactivate();
      } catch (err) {
        entry.errorCount += 1;
        entry.lastError = `deactivate: ${err?.message || err}`;
        log.warn(`[plugin:${pluginId}] deactivate error (isolated):`, entry.lastError);
      }
    }

    if (this.mcpManager && entry.registeredMcpServers.length) {
      for (const srvName of entry.registeredMcpServers) {
        await this.mcpManager.unregisterServer(srvName).catch(() => {});
      }
    }

    entry.registeredMcpServers = [];
    entry.tools = [];
    entry.hooks = new Map();
    entry.module = null;
    entry.activatedAt = null;
    if (entry.valid) {
      entry.state = entry.enabled ? "discovered" : "disabled";
    }
    return true;
  }

  /** Enable or disable a plugin and persist the override in `<DATA_ROOT>/.fusion/plugins-state.json`. */
  async setEnabled(pluginId, enabled, { persist = true, autoConnectMcp = false } = {}) {
    const entry = this._plugins.get(pluginId);
    if (!entry) throw new Error(`Unknown plugin: ${pluginId}`);
    if (!entry.valid && enabled) {
      throw new Error(`Cannot enable invalid plugin "${pluginId}": ${entry.lastError}`);
    }

    entry.enabled = Boolean(enabled);
    if (persist) {
      const state = readStateFile(this.stateFile);
      state[pluginId] = { enabled: entry.enabled, updatedAt: new Date().toISOString() };
      writeStateFile(this.stateFile, state);
    }

    if (!entry.enabled) {
      await this.deactivate(pluginId);
      entry.state = "disabled";
    } else {
      await this.activate(pluginId, { autoConnectMcp });
    }
    return this.getPluginSnapshot(pluginId);
  }

  /** Deactivate all active plugins, re-discover directories, and re-activate enabled plugins. */
  async reload({ projectDir = this._projectDir, extraDirs = this.extraDirs, autoConnectMcp = false } = {}) {
    for (const id of [...this._plugins.keys()]) {
      await this.deactivate(id);
    }
    await this.loadAll({ projectDir, extraDirs, autoConnectMcp });
    return this.getStatusSnapshot();
  }

  /**
   * Install a plugin from a local directory into `<DATA_ROOT>/plugins/<id>`.
   * Strictly validates the manifest BEFORE copying any files.
   */
  async installFromDir(sourceDir, { targetRoot = this.pluginsDir, activate = true, overwrite = true } = {}) {
    const src = path.resolve(String(sourceDir || ""));
    if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
      throw new Error(`Plugin source directory does not exist: ${src}`);
    }
    const validation = readManifestFromDir(src);
    if (!validation.ok) {
      throw new Error(`Invalid plugin manifest: ${validation.errors.join("; ")}`);
    }

    const pluginId = validation.manifest.id;
    const dest = assertNotC(path.join(path.resolve(targetRoot), pluginId), `plugin install ${pluginId}`);
    if (fs.existsSync(dest)) {
      if (!overwrite) {
        throw new Error(`Plugin "${pluginId}" is already installed at ${dest}`);
      }
      if (this._plugins.has(pluginId)) {
        await this.deactivate(pluginId);
      }
      fs.rmSync(dest, { recursive: true, force: true });
    }

    copyDirRecursive(src, dest);
    this.discover({ projectDir: this._projectDir, extraDirs: this.extraDirs });
    if (activate && validation.manifest.enabled) {
      await this.activate(pluginId);
    }
    return this.getPluginSnapshot(pluginId);
  }

  /** Uninstall a global plugin from `<DATA_ROOT>/plugins/<id>`. */
  async uninstall(pluginId) {
    const entry = this._plugins.get(pluginId);
    if (!entry) return false;
    if (entry.source !== "global") {
      throw new Error(`Cannot uninstall non-global plugin "${pluginId}" (source=${entry.source})`);
    }
    await this.deactivate(pluginId);
    const safeDir = assertNotC(entry.dir, `plugin uninstall ${pluginId}`);
    const rel = path.relative(this.pluginsDir, safeDir);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Refusing to delete path outside pluginsDir: ${safeDir}`);
    }
    fs.rmSync(safeDir, { recursive: true, force: true });
    this._plugins.delete(pluginId);
    return true;
  }

  /**
   * Export deterministic, canonically sorted pi-coding-agent custom tools from all active plugins.
   */
  getCustomTools({ botId = null, readOnly = false, allowedPlugins = null } = {}) {
    const allowSet = Array.isArray(allowedPlugins) ? new Set(allowedPlugins.map(String)) : null;
    const out = [];
    for (const id of [...this._plugins.keys()].sort()) {
      if (allowSet && !allowSet.has(id)) continue;
      const entry = this._plugins.get(id);
      if (!entry || entry.state !== "active" || !entry.enabled) continue;
      for (const tool of entry.tools) {
        if (readOnly && !tool.metadata?.readOnly) continue;
        out.push(
          botId
            ? { ...tool, metadata: { ...tool.metadata, botId } }
            : tool,
        );
      }
    }
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return out;
  }

  /**
   * Run a lifecycle hook across all active plugins in deterministic pluginId order.
   * Fault-isolated: any plugin exception is caught, logged, and returned in `errors[]`
   * without breaking other plugins or the host agent.
   *
   * Supported events: `before_tool_call`, `after_tool_call`, `on_turn_start`, `on_turn_end`, `on_message`.
   *
   * @returns {Promise<{
   *   event: string,
   *   blocked: boolean,
   *   reason: string|null,
   *   blockedBy: string|null,
   *   payload: object,
   *   results: Array<{ pluginId: string, result: any }>,
   *   errors: Array<{ pluginId: string, error: string }>,
   * }>}
   */
  async runHook(event, payload = {}) {
    const ev = String(event || "").trim();
    if (!PLUGIN_HOOK_EVENTS.includes(ev)) {
      return { event: ev, blocked: false, reason: null, blockedBy: null, payload, results: [], errors: [] };
    }

    let currentPayload = payload && typeof payload === "object" ? { ...payload } : {};
    const results = [];
    const errors = [];

    for (const id of [...this._plugins.keys()].sort()) {
      const entry = this._plugins.get(id);
      if (!entry || entry.state !== "active" || !entry.enabled) continue;
      const handlers = entry.hooks.get(ev);
      if (!handlers || !handlers.length) continue;

      for (const handler of handlers) {
        try {
          const res = await handler(currentPayload, { pluginId: id, event: ev });
          results.push({ pluginId: id, result: res });

          if (res && typeof res === "object") {
            if (ev === "before_tool_call" && res.block === true) {
              return {
                event: ev,
                blocked: true,
                reason: String(res.reason || `Blocked by plugin "${id}"`),
                blockedBy: id,
                payload: currentPayload,
                results,
                errors,
              };
            }
            if (ev === "before_tool_call" && res.input && typeof res.input === "object") {
              currentPayload = { ...currentPayload, input: res.input };
            }
          }
        } catch (err) {
          const msg = err?.message || String(err);
          entry.errorCount += 1;
          entry.lastError = `hook:${ev}: ${msg}`;
          errors.push({ pluginId: id, error: msg });
          log.warn(`[plugin:${id}] hook "${ev}" threw (isolated):`, msg);
        }
      }
    }

    return {
      event: ev,
      blocked: false,
      reason: null,
      blockedBy: null,
      payload: currentPayload,
      results,
      errors,
    };
  }

  /** Return all discovered skill directories from active plugins (sorted). */
  getSkillDirs() {
    const dirs = [];
    for (const id of [...this._plugins.keys()].sort()) {
      const entry = this._plugins.get(id);
      if (entry?.state === "active" && entry.enabled && entry.skillDir) {
        dirs.push({ pluginId: id, dir: entry.skillDir });
      }
    }
    return dirs;
  }

  getPluginSnapshot(id) {
    const entry = this._plugins.get(id);
    if (!entry) return null;
    const hookEvents = [...entry.hooks.keys()].sort();
    return {
      id: entry.id,
      name: entry.manifest?.name || entry.id,
      version: entry.manifest?.version || "0.0.0",
      description: entry.manifest?.description || "",
      source: entry.source,
      dir: entry.dir,
      valid: entry.valid,
      enabled: entry.enabled,
      state: entry.state,
      permissions: entry.manifest?.permissions || [],
      tools: entry.tools.map((t) => ({
        name: t.name,
        originalName: t.metadata?.originalTool || t.name,
        description: t.description,
        readOnly: Boolean(t.metadata?.readOnly),
      })),
      toolCount: entry.tools.length,
      hooks: hookEvents,
      hookCount: hookEvents.reduce((sum, ev) => sum + (entry.hooks.get(ev)?.length || 0), 0),
      mcpServers: [...entry.registeredMcpServers],
      skillDir: entry.skillDir,
      errors: entry.errors,
      lastError: entry.lastError,
      errorCount: entry.errorCount,
      activatedAt: entry.activatedAt,
    };
  }

  listPlugins() {
    return [...this._plugins.keys()]
      .sort()
      .map((id) => this.getPluginSnapshot(id));
  }

  getStatusSnapshot() {
    const plugins = this.listPlugins();
    return {
      pluginsDir: this.pluginsDir,
      totalPlugins: plugins.length,
      activePlugins: plugins.filter((p) => p.state === "active").length,
      totalTools: plugins.reduce((sum, p) => sum + p.toolCount, 0),
      totalHooks: plugins.reduce((sum, p) => sum + p.hookCount, 0),
      plugins,
    };
  }

  async dispose() {
    for (const id of [...this._plugins.keys()]) {
      await this.deactivate(id);
    }
    this._plugins.clear();
  }
}

export const PluginManager = PluginRegistry;
export default PluginRegistry;
