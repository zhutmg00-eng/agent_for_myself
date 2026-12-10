import { isDesktopForegroundTool, makeForegroundGrants, withDesktopForeground } from "../automation/desktop-consent.js";
/**
 * BotRunner — one long-lived pi `AgentSession` per (room, bot).
 *
 * A bot is a persistent identity: its own workspace directory, its own pi session
 * file (context survives turns), its persona injected as a system-prompt
 * override, and its own tool allow-list. Sessions are created lazily on the first
 * turn and reused afterwards; `dispose()` releases them.
 *
 * Everything run() does is defensive: a failing model call, a blocked tool or a
 * broken hook must never take the room round down — errors are captured, logged,
 * published as `worker.<botId>.turn_completed` with an `error` field, and returned
 * to the caller.
 */
import fs from "node:fs";
import path from "node:path";
import { DIRS, assertNotC, ensureDirs, piProjectSettings, TOOL_OUTPUT_CLAMP } from "../config.js";
import { createLogger } from "../log.js";
import { loadPi } from "./pi.js";
import { archetypeOf, extensionPolicyForBot, personaFor, roomContextBlock, ROOM_TOOL_NAMES, toolsetFor } from "./archetypes.js";
import { createHooksExtension } from "../hooks.js";
import { builtinResearchPrompt } from "../skills.js";
import { getMcpCustomTools } from "../mcp/index.js";
import { getPluginCustomTools, getPluginManager } from "../plugins/index.js";
import { CORE_TOOLS, toolsForRole, resolveToolsets } from "../toolsets.js";
import { clampToolOutput, spoolToolOutput } from "./clamp.js";
import { computeTurnTelemetry } from "./telemetry.js";
import { openAiUsageFromStream } from "./provider_usage.js";
import {
  buildStableRoomAppendix,
  canonicalizeTools,
  createCacheOptimizerExtension,
  extractUsageCacheStats,
  appendDeferredReminderToPrompt,
  PrefixCacheTracker,
  PrefixReusingCompactor,
} from "./cache_optimizer.js";
import { scopeTaskEffort, formatUnsupportedEffortError } from "./task_effort.js";
import { supportsPromptCacheKey } from "./provider_config.js";
import {
  FileReadTracker,
  ToolLoopGuard,
  createToolAccuracyExtension,
  enhanceSessionToolAccuracy,
} from "./tool_accuracy.js";


const log = createLogger("engine.bot");

/** Tools that mutate state — banned for read-only archetypes. */
const MUTATING_TOOLS = ["write", "edit", "bash", "powershell"];

/** Tools a pi session can have (names match the bundle's built-in tools). */
export const ALL_TOOL_NAMES = ["read", "write", "edit", "bash", "powershell", "grep", "find", "ls"];

/** Extract plain text from a pi assistant message (content blocks). */
export function assistantText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((block) => block && (block.type === "text" || typeof block.text === "string"))
      .map((block) => String(block.text ?? ""))
      .join("");
  }
  return "";
}

/** Normalise raw (DeepSeek/OpenAI/Anthropic) or pi Usage into the flat shape the UI/store expect. */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") {
    return { input: 0, output: 0, cacheRead: 0, cacheMiss: 0, cacheWrite: 0, totalPromptTokens: 0, total: 0, cost: 0, cacheHitRatePct: 0 };
  }
  const stats = extractUsageCacheStats(usage);
  return {
    input: stats.inputTokens,
    output: stats.outputTokens,
    cacheRead: stats.cacheHitTokens,
    cacheMiss: stats.cacheMissTokens,
    cacheWrite: stats.cacheWriteTokens,
    totalPromptTokens: stats.totalPromptTokens,
    total: stats.totalTokens,
    cost: stats.cost,
    cacheHitRatePct: stats.hitRatePct,
    protocol: stats.protocol,
  };
}

/** Serialise tool args for events (bounded). */
/** 把一次工具结果压成短文本，供证据阶梯判断 observed / prepared（**不是**给模型看的）。 */
function summariseResult(result) {
  try {
    if (result === undefined || result === null) return "";
    const raw = typeof result === "string" ? result : result?.content ?? result;
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    return String(text || "").slice(0, 240);
  } catch {
    return "";
  }
}

function summariseArgs(args) {
  try {
    const text = JSON.stringify(args ?? {});
    return text.length > 800 ? `${text.slice(0, 800)}…` : text;
  } catch {
    return "";
  }
}

function toolInputOf(args) {
  return args && typeof args === "object" && !Array.isArray(args) ? args : {};
}

export class BotRunner {
  /**
   * @param {{
   *   bot: object,
   *   engine: object,
   *   store?: object,
   *   events?: object,
   *   hooks?: object[]|null,
   *   skills?: object,
   *   roomContext?: {roomId?:string, roomTitle?:string, topic?:string, members?:object[], files?:object[]},
   *   customTools?: object[],
   *   tools?: string[],
   *   readOnly?: boolean,
   * }} options
   */
  constructor(options = {}) {
    this.bot = options.bot || {};
    this.engine = options.engine || null;
    this.store = options.store || null;
    this.events = options.events || null;
    this.hooks = options.hooks ?? null;
    this.approval = options.approval || null;
    this.approvalTimeoutMs = Number(options.approvalTimeoutMs) || undefined;
    this.onApprovalRequested = typeof options.onApprovalRequested === "function" ? options.onApprovalRequested : null;
    this.onApprovalResolved = typeof options.onApprovalResolved === "function" ? options.onApprovalResolved : null;
    this.skills = options.skills || null;
    this.roomContext = options.roomContext || {};
    this._cwdOverride = options.cwd ? String(options.cwd).trim() : null;
    this.customTools = Array.isArray(options.customTools) ? [...options.customTools] : [];
    this.extraCustomToolsProvider = typeof options.extraCustomToolsProvider === "function"
      ? options.extraCustomToolsProvider
      : null;
    this.mcpManager = options.mcpManager || null;
    this.pluginManager = options.pluginManager || null;
    this.permissions = options.permissions && typeof options.permissions === "object" ? { ...options.permissions } : {};
    this.roomTools = Array.isArray(this.bot.room_tools) ? [...this.bot.room_tools] : [];
    this.readOnly = options.readOnly !== undefined ? Boolean(options.readOnly) : Boolean(this.bot.read_only);
    this.executionMode = this.readOnly ? "read_only" : String(options.executionMode || "exec");
    this._pendingReminders = [];
    this.cacheTracker = null;
    this.compactor = null;
    this.tools = Array.isArray(options.tools)
      ? [...options.tools]
      : Array.isArray(this.bot.tools) && this.bot.tools.length
        ? [...this.bot.tools]
        : ["read", "grep", "find", "ls"];
    if (this.readOnly) this.tools = this.tools.filter((name) => !MUTATING_TOOLS.includes(name));

    // Hermes 式工具面（src/toolsets.js）：身份角色 + 命名工具集 + 末端减除。
    // 不配 toolsets 时完全沿用上面的旧白名单，保证既有 bot 记录行为不变。
    const toolsetDef = toolsetFor(this.bot.archetype || this.bot.id);
    this.toolset_role = options.toolset_role || this.bot.toolset_role || toolsetDef.role;
    this.toolsets = Array.isArray(options.toolsets)
      ? [...options.toolsets]
      : Array.isArray(this.bot.toolsets)
        ? [...this.bot.toolsets]
        : [];
    this.disabledToolsets = Array.isArray(options.disabledToolsets)
      ? [...options.disabledToolsets]
      : Array.isArray(this.bot.disabled_toolsets)
        ? [...this.bot.disabled_toolsets]
        : [];
    this.toolsetsExtra = Array.isArray(this.bot.toolsets_extra) ? [...this.bot.toolsets_extra] : [...(toolsetDef.extra || [])];
    // 仅当记录里**显式**带 toolsets 字段（buildBot / API 写入）时才走工具集路径；
    // 旧库里没有这个字段的 bot 记录继续吃 `tools` 白名单，行为不变。
    this.hasToolsetPlan = Array.isArray(options.toolsets) || Array.isArray(this.bot.toolsets);
    this.session = null;
    this.loader = null;
    this.sessionPath = null;
    this.turnCount = 0;
    this._creating = null;
    this._runPromise = null;
    this._disposed = false;
    this._unsubscribe = null;
    this._extensions = null;
  }

  get botId() {
    return String(this.bot.id || "bot");
  }

  get roomId() {
    return this.roomContext?.roomId ? String(this.roomContext.roomId) : null;
  }

  /** Thread id used for event replay (`/api/thread/<id>/events`). */
  get threadId() {
    return this.roomId ? `room:${this.roomId}` : `bot:${this.botId}`;
  }

  /** Workspace directory for this bot (project override if bound, else room/solo workspace). */
  get cwd() {
    if (this._cwdOverride) {
      return assertNotC(path.resolve(this._cwdOverride), "project workspace");
    }
    const base = this.roomId ? path.join(DIRS.workspace, "rooms", this.roomId) : path.join(DIRS.workspace, "solo");
    return assertNotC(path.join(base, this.botId), "bot workspace");
  }

  /** Switch the bot's working directory (e.g. when switching bound Project); resets live session if changed. */
  setCwd(nextCwd) {
    const clean = nextCwd ? path.resolve(String(nextCwd).trim()) : null;
    if (clean === this._cwdOverride) return false;
    this._cwdOverride = clean;
    if (this.session) this.resetSession();
    return true;
  }

  /** Absolute path of the bot's pi agent dir (shared, D: only). */
  get agentDir() {
    return DIRS.sharedAgent;
  }

  get isRunning() {
    return Boolean(this._runPromise);
  }

  get isReady() {
    return Boolean(this.session);
  }

  /** Persona + room context injected as the system prompt override. */
  buildPersona() {
    const archetype = archetypeOf(this.bot.archetype || this.bot.id);
    const persona =
      this.bot.system_prompt && String(this.bot.system_prompt).trim()
        ? String(this.bot.system_prompt)
        : personaFor(archetype, this.bot);
    if (archetype.id !== "explore") return persona;
    const disabled = new Set([...this.disabledToolsets, ...(Array.isArray(this.bot.disabled_toolsets) ? this.bot.disabled_toolsets : [])]
      .map((name) => String(name).trim().toLowerCase()));
    if (["all", "*", "skills", "deep-research"].some((name) => disabled.has(name))) return persona;
    return [persona, builtinResearchPrompt()].filter(Boolean).join("\n\n");
  }

  /**
   * Append-only static system prompt block (`dsh` Assembly Line 1).
   * Volatile facts (mutable topic, dynamic member list, room files) are delivered
   * per turn in user messages so the system prompt KV prefix remains byte-stable.
   */
  buildRoomBlock() {
    return buildStableRoomAppendix({
      roomId: this.roomId,
      readOnly: this.readOnly,
    });
  }

  /**
   * Single integration choke point for resolving all custom tools (room + browser +
   * computer + MCP + plugin tools) into a canonically sorted, deduplicated catalog
   * so Zone A `tools[]` stays byte-identical across turns and restarts.
   */
  resolveExtraCustomTools() {
    const merged = [];
    const seen = new Set();
    const pushTools = (list) => {
      if (!Array.isArray(list)) return;
      for (const tool of list) {
        if (!tool || typeof tool !== "object") continue;
        const name = String(tool.name || tool.function?.name || "").trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        merged.push(tool);
      }
    };
    pushTools(this.customTools);

    // Mount MCP & Plugin custom tools according to bot/room extension policy
    // (canonically sorted and frozen in Zone A so KV prefix cache stays 100% stable).
    const effectiveDisabled = [
      ...(Array.isArray(this.bot?.disabled_toolsets) ? this.bot.disabled_toolsets : []),
      ...(Array.isArray(this.disabledToolsets) ? this.disabledToolsets : []),
    ];
    const policy = extensionPolicyForBot(
      { ...this.bot, disabled_toolsets: effectiveDisabled },
      this.permissions || {},
    );
    if (policy.mcp) {
      try {
        pushTools(getMcpCustomTools({
          botId: this.botId,
          allowedServers: policy.allowedMcpServers,
          projectDir: this._cwdOverride,
          readOnly: this.readOnly,
          manager: this.mcpManager || null,
        }));
      } catch (err) {
        log.warn("getMcpCustomTools failed", err?.message || err);
      }
    }
    if (policy.plugins) {
      try {
        pushTools(getPluginCustomTools({
          botId: this.botId,
          readOnly: this.readOnly,
          manager: this.pluginManager || null,
        }));
      } catch (err) {
        log.warn("getPluginCustomTools failed", err?.message || err);
      }
    }

    if (typeof this.extraCustomToolsProvider === "function") {
      try {
        pushTools(this.extraCustomToolsProvider({
          bot: this.bot,
          botId: this.botId,
          roomId: this.roomId,
          cwd: this.cwd,
          readOnly: this.readOnly,
        }));
      } catch (err) {
        log.warn("extraCustomToolsProvider failed", err?.message || err);
      }
    }
    return canonicalizeTools(merged) || [];
  }

  /** Queue a deferred `<system-reminder>` for Zone B (latest user turn tail). Never mutates Zone A. */
  queueReminder(entry) {
    if (!entry) return;
    this._pendingReminders.push(entry);
  }

  /**
   * Switch execution mode (`"exec"` | `"plan"` | `"read_only"`) WITHOUT mutating the frozen
   * static `tools[]` catalog (`dsh-plan-mode` invariant: tool catalog stays identical across modes
   * for request-cache stability; permissions are enforced at runtime + deferred Zone B reminder).
   */
  setExecutionMode(mode, { reason = "" } = {}) {
    const nextMode = ["exec", "plan", "read_only"].includes(String(mode)) ? String(mode) : "exec";
    if (nextMode === this.executionMode) return false;
    const prevMode = this.executionMode;
    this.executionMode = nextMode;
    const modeRule = nextMode === "plan"
      ? "You are now in PLAN MODE. Explore and plan only; do NOT execute mutating file/shell tools. Tool catalog remains unchanged for KV-cache stability."
      : nextMode === "read_only"
        ? "You are now in READ-ONLY MODE. Do NOT invoke mutating tools. Tool catalog remains unchanged for KV-cache stability."
        : "You are now in EXEC MODE. Full authorized tool execution is enabled.";
    this.queueReminder({
      kind: "mode-transition",
      content: `${prevMode} -> ${nextMode}. ${modeRule}${reason ? ` (${reason})` : ""}`,
    });
    return true;
  }

  /** Names of the tools this bot should have active (deterministically sorted for cache stability). */
  activeToolNames() {
    const allCustom = this.resolveExtraCustomTools();
    const customNames = [];
    for (const tool of allCustom) {
      const name = String(tool?.name || "");
      if (name) customNames.push(name);
    }

    let names;
    if (this.hasToolsetPlan) {
      // 工具集展开只决定「内置工具」；群工具是否可用由 rooms/tools.js 按权限挂载决定，
      // 所以这里只保留「确实是内置工具」或「确实挂载了」的名字（避免把未挂载的
      // room_file_move 之类名字塞进 pi 的白名单）。
      const builtin = new Set(CORE_TOOLS);
      const resolved = toolsForRole({
        role: this.toolset_role,
        toolsets: this.toolsets,
        extraTools: [...this.toolsetsExtra, ...customNames],
      });
      names = resolved.filter((name) => builtin.has(name) || customNames.includes(name));
    } else {
      names = [...this.tools];
    }

    for (const name of customNames) {
      if (!names.includes(name)) names.push(name);
    }

    // 末端严格减除：disabled 里写工具名或工具集名都生效（Hermes disabled_toolsets 语义）。
    const enabled = resolveToolsets([], { disabled: this.disabledToolsets, extra: names });
    return enabled
      .filter((name) => {
        if (!this.readOnly) return true;
        return !MUTATING_TOOLS.includes(name);
      })
      .sort();
  }

  /** Lazily create the underlying pi AgentSession. */
  async ensureSession() {
    const desired = this.engine?.getModel?.(this.bot.model) || this.engine?.defaultModel;
    if (this.session && this._sessionRuntime === this.engine?.modelRuntime && this.session.model?.id === desired?.id) return this.session;
    if (this.session) this.resetSession();
    if (this._disposed) throw new Error(`BotRunner(${this.botId}) is disposed`);
    if (this._creating) return this._creating;
    this._creating = this._createSession();
    try {
      return await this._creating;
    } finally {
      this._creating = null;
    }
  }

  async _createSession() {
    const pi = await loadPi();
    ensureDirs();
    const cwd = this.cwd;
    fs.mkdirSync(cwd, { recursive: true });
    // 把压缩策略写进内部工作区的 `.pi/settings.json`；绑定外部用户项目目录时不污染用户仓库。
    if (!this._cwdOverride) {
      try {
        const settingsDir = assertNotC(path.join(cwd, ".pi"), "bot pi settings");
        fs.mkdirSync(settingsDir, { recursive: true });
        fs.writeFileSync(path.join(settingsDir, "settings.json"), `${JSON.stringify(piProjectSettings(), null, 2)}\n`, "utf8");
      } catch (err) {
        log.warn("write project pi settings failed", err?.message || err);
      }
    }

    const model = this.engine?.getModel?.(this.bot.model) || this.engine?.defaultModel;
    const runtime = this.engine?.modelRuntime;
    if (!model) throw new Error("no model available: engine has no resolvable default model");

    const settingsManager = pi.SettingsManager.create(cwd, this.agentDir);
    // 审批上下文必须**按 (roomId, botId) 传**：session 缓存与拒绝熔断都按这个键隔离。
    let pluginMgr = this.pluginManager;
    if (!pluginMgr) {
      try {
        pluginMgr = getPluginManager();
      } catch {
        pluginMgr = null;
      }
    }
    const foregroundGrants = makeForegroundGrants();
    const hooksExtension = createHooksExtension(this.hooks, {
      onForegroundApproved: foregroundGrants.grant,
      approval: this.approval,
      approvalContext: { roomId: this.roomId, botId: this.botId },
      approvalTimeoutMs: this.approvalTimeoutMs,
      pluginManager: pluginMgr,
      onViolation: (info) => this._publish("tool_blocked", { ...info, turn: this.turnCount }),
      onApprovalRequested: (request, detail) => {
        this._publish("approval_requested", {
          id: request?.id,
          status: request?.status,
          tool: detail?.tool,
          reason: detail?.verdict?.reason || detail?.reason || null,
          room_id: this.roomId,
          bot_id: this.botId,
        });
        try {
          this.onApprovalRequested?.(request, detail);
        } catch {
          /* listener errors must not break the gate */
        }
      },
      onApprovalResolved: (info) => {
        this._publish("approval_resolved", { ...info, room_id: this.roomId, bot_id: this.botId });
        try {
          this.onApprovalResolved?.(info);
        } catch {
          /* ignore */
        }
      },
    });
    const fileTracker = new FileReadTracker();
    const loopGuard = new ToolLoopGuard();
    const sessionKey = this.roomId ? `room:${this.roomId}:${this.botId}` : `dm:${this.botId}`;
    const cacheTracker = new PrefixCacheTracker({ sessionKey });
    const compactor = new PrefixReusingCompactor();
    this.cacheTracker = cacheTracker;
    this.compactor = compactor;
    const reportToolAccuracy = (metric) => {
      void this._publish("tool_accuracy", {
        member: this.botId,
        room_id: this.roomId,
        ...metric,
        ...(metric.toolCallId ? { tool_call_id: metric.toolCallId, turn: this.turnCount } : {}),
      });
    };
    const reportCacheMetrics = (info) => {
      void this._publish("cache_checked", {
        member: this.botId,
        room_id: this.roomId,
        ...info,
      });
    };

    this._rawProviderUsage = null;
    const resolvedCustomTools = this.resolveExtraCustomTools().map(tool => {
      if (!isDesktopForegroundTool(tool.name) || typeof tool.execute !== "function") return tool;
      return { ...tool, execute: (id, input, signal, ...rest) => {
        if (!foregroundGrants.consume(id, tool.name, input, signal)) {
          throw new Error("本次桌面接管未获授权，或授权已过期");
        }
        return withDesktopForeground({ id, tool: tool.name, input, signal },
          () => tool.execute(id, input, signal, ...rest));
      } };
    });
    const extensions = [
      (api) => {
        api.on("before_provider_request", () => { this._rawProviderUsage = null; });
        api.on("provider_stream_event", (event) => {
          const sample = openAiUsageFromStream(event);
          if (sample) this._rawProviderUsage = sample;
        });
      },
      hooksExtension,
      this._createGuardExtension(),
      createCacheOptimizerExtension({
        sessionKey,
        modelId: model.id,
        supportsLongTtl: Boolean(model.compat?.supportsLongCacheRetention),
        supportsPromptCacheKey: supportsPromptCacheKey(model.baseUrl, this.engine?.provider),
        tracker: cacheTracker,
        compactor,
        onMetrics: reportCacheMetrics,
      }),
      createToolAccuracyExtension({
        cwd,
        fileTracker,
        loopGuard,
        getActiveTools: () => this.activeToolNames(),
        onMetric: reportToolAccuracy,
      }),
      this._createToolEventExtension(),
      this._createToolOutputClampExtension(),
    ];

    const persona = this.buildPersona();
    const loader = new pi.DefaultResourceLoader({
      cwd,
      agentDir: this.agentDir,
      settingsManager,
      noExtensions: true, // no on-disk extension discovery; only our inline factories
      noContextFiles: true, // personas come from the override, not AGENTS.md
      additionalSkillPaths: [DIRS.skills],
      systemPromptOverride: (base) => `${persona}\n\n${base || ""}`.trim(),
      appendSystemPrompt: [this.buildRoomBlock()],
      extensionFactories: extensions,
    });
    await loader.reload();

    const sessionManager = pi.SessionManager.create(cwd, DIRS.sessions);
    const { session } = await pi.createAgentSession({
      cwd,
      agentDir: this.agentDir,
      modelRuntime: runtime,
      model,
      settingsManager,
      sessionManager,
      resourceLoader: loader,
      tools: this.activeToolNames(),
      customTools: resolvedCustomTools,
      thinkingLevel: this.bot.thinking_level || "off",
    });

    enhanceSessionToolAccuracy(session, {
      cwd,
      fileTracker,
      onMetric: reportToolAccuracy,
    });

    if (runtime !== this.engine.modelRuntime) {
      session.dispose?.();
      throw new Error("模型连接刚刚切换，请重试。");
    }
    this._sessionRuntime = runtime;
    this.session = session;
    this.loader = loader;
    this._extensions = extensions;
    this._fileTracker = fileTracker;
    this._loopGuard = loopGuard;
    try {
      this.sessionPath = sessionManager.getSessionFile?.() || null;
    } catch {
      this.sessionPath = null;
    }
    log.info(
      `session ready for ${this.botId}${this.roomId ? `@${this.roomId}` : ""} model=${model.provider}/${model.id} tools=${this.activeToolNames().join(",")}`,
    );
    return session;
  }

  /** Read-only archetypes and runtime plan/read_only modes get a hard block without mutating `tools[]`. */
  _createGuardExtension() {
    const botId = this.botId;
    return (pi) => {
      pi.on("tool_call", async (event) => {
        const restricted = this.readOnly || this.executionMode === "plan" || this.executionMode === "read_only";
        if (!restricted) return undefined;
        const name = String(event?.toolName || "");
        if (MUTATING_TOOLS.includes(name)) {
          log.warn(`${botId} (mode=${this.executionMode}) attempted ${name}; blocked`);
          void this._publish("tool_blocked", { tool: name, tool_call_id: event.toolCallId, turn: this.turnCount });
          return {
            block: true,
            reason: this.executionMode === "plan"
              ? `当前处于规划模式（plan mode），禁止执行变更类工具 ${name}。工具目录保持不变以维持缓存命中率。`
              : `只读成员（${botId}）不能使用 ${name} 修改文件或执行命令。`,
          };
        }
        return undefined;
      });
    };
  }

  /** Diagnostics/telemetry extension: logs tool lifecycle at debug level. */
  _createToolEventExtension() {
    const botId = this.botId;
    return (pi) => {
      pi.on("tool_execution_start", async (event) => {
        log.debug(`[${botId}] tool start ${event.toolName} ${summariseArgs(event.args)}`);
        return undefined;
      });
      pi.on("tool_execution_end", async (event) => {
        log.debug(`[${botId}] tool end ${event.toolName} error=${Boolean(event.isError)} ${event.durationMs ?? "?"}ms`);
        return undefined;
      });
    };
  }

  /**
   * Tier-0 Append-Time Tool-Output Spooling extension:
   * Spools large tool outputs (>8192 chars default) to a non-C: file and returns a
   * deterministic `<persisted-output>` head+tail stub BEFORE entering history so
   * historical messages never need retroactive cache-busting truncation.
   */
  _createToolOutputClampExtension() {
    const roomId = this.roomId;
    const botId = this.botId;
    const thresholdChars = this.roomContext?.settings?.tool_output_clamp_chars
      ?? Number(process.env.FUSION_SPOOL_THRESHOLD_CHARS || 8192);
    const useLegacy = process.env.FUSION_SPOOL_FORMAT === "legacy";

    return (pi) => {
      pi.on("tool_result", async (event) => {
        if (!TOOL_OUTPUT_CLAMP.enabled) return undefined;
        if (event.toolName === "room_file_read" && event.details?.paged === true) return undefined;
        if (!Array.isArray(event?.content)) return undefined;

        let hasClamped = false;
        const newContent = [];

        for (const block of event.content) {
          if (block && block.type === "text" && typeof block.text === "string" && block.text.length > thresholdChars) {
            hasClamped = true;
            const res = useLegacy
              ? clampToolOutput(block.text, {
                  maxChars: thresholdChars,
                  toolName: event.toolName,
                  toolCallId: event.toolCallId,
                  fileSpace: this.roomContext?.fileSpace,
                  roomId,
                })
              : spoolToolOutput(block.text, {
                  thresholdChars,
                  toolName: event.toolName,
                  toolCallId: event.toolCallId,
                  fileSpace: this.roomContext?.fileSpace,
                  roomId,
                });
            newContent.push({ type: "text", text: res.text });
          } else {
            newContent.push(block);
          }
        }

        if (hasClamped) {
          log.info(`[${botId}] spooled large tool output for ${event.toolName}`);
          return {
            content: newContent,
            details: {
              ...(event.details || {}),
              is_clamped: true,
              is_spooled: !useLegacy,
            },
          };
        }
        return undefined;
      });
    };
  }


  async _publish(kind, payload) {
    if (!this.events?.publish) return;
    try {
      await this.events.publish({
        topic: `worker.${this.botId}.${kind}`,
        sender: this.botId,
        payload,
        thread_id: this.threadId,
      });
    } catch (err) {
      log.warn("failed to publish event", kind, err?.message || err);
    }
  }

  /**
   * Run one turn for this bot.
   * @param {{prompt:string, signal?:AbortSignal, onToolEvent?:Function, thinkingLevel?:string}} input
   * @returns {Promise<{text:string, usage:object, ms:number, toolsUsed:string[], error?:string, aborted?:boolean}>}
   */
  async run(input = {}) {
    const previous = this._runPromise || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    this._runPromise = current;
    try {
      await previous.catch(() => {});
      return await this._runTurn(input);
    } finally {
      release();
      if (this._runPromise === current) this._runPromise = null;
    }
  }

  async _runTurn({ prompt, signal, onToolEvent, reminders = [], thinkingLevel, strictThinkingLevel = false } = {}) {
    const startedAt = Date.now();
    const deferred = [
      ...this._pendingReminders.splice(0),
      ...(Array.isArray(reminders) ? reminders : []),
    ];
    const promptText = appendDeferredReminderToPrompt(String(prompt ?? ""), deferred);
    const toolsUsed = [];
    /** 每个工具调用的结局（名称/成功与否/结果摘要）——群聊层用它判断 observed vs prepared。 */
    const toolResults = [];
    const deltas = [];
    let authoritativeText = "";
    let usage = normalizeUsage(null);
    let error = null;
    let aborted = false;
    let firstTokenAt = null;
    const emit = (event) => {
      if (!onToolEvent) return;
      try {
        onToolEvent(event);
      } catch (err) {
        log.debug("onToolEvent listener failed", err?.message || err);
      }
    };

    if (signal?.aborted) {
      const abortReason = signal.reason ? (signal.reason instanceof Error ? signal.reason.message : String(signal.reason)) : "turn aborted";
      return { text: "", usage, ms: 0, toolsUsed, toolResults: [], aborted: true, error: abortReason };
    }

    let session, effort;
    try {
      this.turnCount += 1;
      session = await this.ensureSession();
      signal?.throwIfAborted();
      try { effort = scopeTaskEffort(session, thinkingLevel); }
      catch (err) {
        if (session === this.session) this.resetSession();
        throw err;
      }
      if (strictThinkingLevel && effort && effort.details.status !== "configured") {
        throw new Error(formatUnsupportedEffortError(effort, session));
      }
      await this._publish("turn_started", { member: this.botId, room_id: this.roomId, turn: this.turnCount });
      emit({ type: "start", member: this.botId });

      const unsubscribe = session.subscribe((event) => {
        try {
          const type = event?.type;
          if (type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
            if (firstTokenAt === null) firstTokenAt = Date.now();
            const delta = String(event.assistantMessageEvent.delta || "");
            if (delta) {
              deltas.push(delta);
              emit({ type: "delta", delta });
            }
            return;
          }
          if (type === "message_end" && event.message?.role === "assistant") {
            const text = assistantText(event.message);
            if (text) authoritativeText = text;
            if (event.message.usage) {
              const sample = this._rawProviderUsage;
              this._rawProviderUsage = null;
              const source = sample?.model === event.message.model && sample
                ? { ...sample.usage, cost: event.message.usage.cost }
                : event.message.usage;
              usage = normalizeUsage(source);
              const stats = extractUsageCacheStats(source);
              if (this.roomId && !["error", "aborted"].includes(event.message.stopReason)) {
                const model = session.routedModel?.model || session.model;
                const modelId = event.message.model || model?.id || this.bot.model || null;
                const contextModel = model?.id === modelId ? model : this.engine?.getModel?.(modelId);
                void this._publish("request_usage", {
                  turn: this.turnCount,
                  model: modelId,
                  context_window_tokens: contextModel?.contextWindow || null,
                  total_prompt_tokens: stats.totalPromptTokens,
                  output_tokens: stats.outputTokens,
                  cache_reported: stats.cacheReported === true,
                  cache_hit_tokens: stats.cacheHitTokens,
                  cache_write_tokens: stats.cacheWriteTokens,
                });
              }
            }
            return;
          }
          if (type === "compaction_end" && this.roomId && event.result && !event.aborted) {
            void this._publish("context_compacted", { turn: this.turnCount, reason: event.reason || null });
            return;
          }
          if (type === "tool_execution_start") {
            if (firstTokenAt === null) firstTokenAt = Date.now();
            const name = String(event.toolName || "");
            toolsUsed.push(name);
            emit({ type: "tool", tool: name, args: toolInputOf(event.args), toolCallId: event.toolCallId });
            void this._publish("tool_invoked", { member: this.botId, tool: name, args: summariseArgs(event.args), tool_call_id: event.toolCallId, turn: this.turnCount });
            return;
          }
          if (type === "tool_execution_update") {
            emit({ type: "tool_update", tool: event.toolName, toolCallId: event.toolCallId });
            return;
          }
          if (type === "tool_execution_end") {
            toolResults.push({
              name: String(event.toolName || ""),
              ok: !event.isError,
              summary: summariseResult(event.result),
            });
            emit({
              type: "tool_result",
              tool: String(event.toolName || ""),
              toolCallId: event.toolCallId,
              error: Boolean(event.isError),
              ms: event.durationMs,
            });
            void this._publish("tool_result", {
              member: this.botId,
              tool: String(event.toolName || ""),
              ok: !event.isError,
              tool_call_id: event.toolCallId,
              turn: this.turnCount,
              ms: event.durationMs ?? null,
            });
            return;
          }
          if (type === "auto_retry_start") {
            log.warn(`${this.botId} retrying (${event.attempt}/${event.maxAttempts}): ${event.errorMessage}`);
            return;
          }
          if (type === "agent_end") {
            const messages = Array.isArray(event.messages) ? event.messages : [];
            const lastAssistant = [...messages].reverse().find((m) => m?.role === "assistant");
            if (lastAssistant) {
              const text = assistantText(lastAssistant);
              if (text) authoritativeText = text;
              if (lastAssistant.usage && !usage.total) usage = normalizeUsage(lastAssistant.usage);
            }
          }
        } catch (err) {
          log.warn("session event handler failed", err?.message || err);
        }
      });

      const onAbort = () => {
        aborted = true;
        try {
          void session.abort();
        } catch (err) {
          log.warn("abort failed", err?.message || err);
        }
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      try {
        signal?.throwIfAborted();
        const pending = session.prompt(promptText);
        if (pending && typeof pending.then === "function") await pending;
      } finally {
        if (signal) signal.removeEventListener("abort", onAbort);
        try {
          unsubscribe();
        } catch {
          /* ignore */
        }
        if (signal?.aborted || aborted) {
          aborted = true;
          const abortReason = signal?.reason
            ? (signal.reason instanceof Error ? signal.reason.message : String(signal.reason))
            : "turn aborted";
          if (!error) error = abortReason;

          if (session && !session.isIdle) {
            try {
              session.dispose?.();
            } catch {}
            this.session = null;
          }
        }
      }

      // Final safety net: if no deltas were observed (e.g. resumed session), ask the session.
      if (!authoritativeText && deltas.length) authoritativeText = deltas.join("");
      if (!authoritativeText) {
        const fallback = session.getLastAssistantText?.();
        if (fallback) authoritativeText = String(fallback);
      }
    } catch (err) {
      error = String(err?.message || err);
      if (signal?.aborted || aborted) {
        aborted = true;
        const abortReason = signal?.reason
          ? (signal.reason instanceof Error ? signal.reason.message : String(signal.reason))
          : "turn aborted";
        if (!error) error = abortReason;
      }
      log.error(`${this.botId} turn failed: ${error}`);
    } finally {
      try { effort?.restore(); }
      catch (err) {
        // Never reuse a session stuck at an override. A fresh session inherits the member's normal setting.
        if (session === this.session) this.resetSession();
        error ||= `恢复成员思考强度失败：${err.message || err}`;
      }
    }

    const endedAt = Date.now();
    const telemetry = computeTurnTelemetry({ startedAt, firstTokenAt, endedAt, usage });
    const ms = telemetry.total_ms;
    const text = String(authoritativeText || "").trim();
    const result = {
      text,
      usage,
      ms,
      telemetry,
      ...(effort ? { task_effort: effort.details } : {}),
      toolsUsed,
      toolResults,
      error: error || undefined,
      aborted: aborted || undefined,
    };

    await this._publish("turn_completed", {
      member: this.botId,
      room_id: this.roomId,
      text,
      usage,
      ms,
      telemetry,
      tools_used: toolsUsed,
      ...(error ? { error } : {}),
    });

    if (this.store?.addUsage && (usage.input || usage.output)) {
      try {
        this.store.addUsage({
          bot_id: this.botId,
          room_id: this.roomId,
          model: `${this.engine?.defaultModel?.provider || "magpie"}/${this.bot.model || this.engine?.defaultModelId || ""}`,
          input_tokens: usage.input,
          output_tokens: usage.output,
          cache_read_tokens: usage.cacheRead || 0,
          cache_write_tokens: usage.cacheWrite || 0,
          ms,
          ttft_ms: telemetry.ttft_ms,
          tps: telemetry.tps,
        });
      } catch (err) {
        log.debug("addUsage failed", err?.message || err);
      }
    }

    return result;
  }

  /** Hot permission change: swap the active tool set without recreating the session. */
  setActiveTools(names) {
    if (!Array.isArray(names)) return this.activeToolNames();
    this.tools = names.filter((name) => typeof name === "string");
    if (this.readOnly) this.tools = this.tools.filter((name) => !MUTATING_TOOLS.includes(name));
    const next = this.activeToolNames();
    if (this.session) {
      try {
        this.session.setActiveToolsByName(next);
      } catch (err) {
        log.warn("setActiveToolsByName failed", err?.message || err);
      }
    }
    return next;
  }

  /** Inject room tools after construction (Room builds them per member). */
  setCustomTools(customTools) {
    this.customTools = Array.isArray(customTools) ? [...customTools] : [];
    return this;
  }

  /**
   * Drop the live pi session (without marking the runner disposed) so the next
   * turn recreates it with newly granted/revoked custom tool definitions.
   */
  resetSession() {
    if (!this.session) return false;
    try {
      this.session.dispose?.();
    } catch (err) {
      log.warn("resetSession dispose failed", err?.message || err);
    }
    this.session = null;
    this.loader = null;
    this._unsubscribe = null;
    return true;
  }

  /** Switch model without losing the transcript when a session already exists. */
  async setModel(modelId) {
    this.bot.model = modelId;
    const model = this.engine?.getModel?.(modelId);
    if (!model || !this.session) return false;
    try {
      await this.session.setModel(model);
      return true;
    } catch (err) {
      log.warn("setModel failed", err?.message || err);
      return false;
    }
  }

  /** Release the pi session (idempotent). */
  dispose() {
    this._disposed = true;
    // 会话销毁时撤回本成员的挂起审批，别让 tool_call 钩子干等到超时（对齐 Hermes clear_session）。
    try {
      this.approval?.clearSession?.({ roomId: this.roomId, botId: this.botId });
    } catch (err) {
      log.warn("approval clearSession failed", err?.message || err);
    }
    try {
      this.session?.dispose?.();
    } catch (err) {
      log.warn("session dispose failed", err?.message || err);
    }
    this.session = null;
    this.loader = null;
    this._unsubscribe = null;
  }
}

/** Build a BotRunner for one bot record (convenience for callers). */
export function createBotRunner(options) {
  return new BotRunner(options);
}

export { ROOM_TOOL_NAMES };
export default BotRunner;
