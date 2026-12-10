/**
 * Browser Use runtime & pi ToolDefinition factory.
 *
 * Driven by `playwright-cli` (zero npm overhead, isolated per-room/per-member
 * browser sessions, works across Linux, macOS, and Windows). Every tool enforces
 * the member's explicit manual permission grant (`can_use_browser`) and respects
 * the global emergency kill switch.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { DATA_ROOT, DIRS, assertNotC, buildIsolatedChildEnv } from "../config.js";
import { createLogger } from "../log.js";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

function localPlaywrightEntry() {
  try { return require.resolve("@playwright/cli/playwright-cli.js"); }
  catch { return null; }
}

function installedWindowsBrowser() {
  if (process.platform !== "win32") return null;
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles].filter(Boolean);
  for (const [channel, vendor, app] of [["msedge", "Microsoft", "Edge"], ["chrome", "Google", "Chrome"]]) {
    if (roots.some(root => fs.existsSync(path.join(root, vendor, app, "Application", channel + ".exe")))) return channel;
  }
  return null;
}
const log = createLogger("automation.browser");

export const BROWSER_TOOL_NAMES = Object.freeze([
  "browser_open",
  "browser_snapshot",
  "browser_tab_list",
  "browser_tab_select",
  "browser_screenshot",
  "browser_click",
  "browser_type",
  "browser_press",
  "browser_scroll",
  "browser_table_rows",
  "browser_eval",
  "browser_close",
]);

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_CHARS = 16_000;

export function artifactsDir() {
  const dir = assertNotC(
    DIRS.automationArtifacts || path.join(DATA_ROOT, "automation", "artifacts"),
    "automation artifacts",
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function playwrightProfileDir(sessionName = "default") {
  const base = assertNotC(
    DIRS.playwrightProfiles || path.join(DATA_ROOT, "cache", "playwright-profiles"),
    "playwright profiles",
  );
  const dir = assertNotC(path.join(base, sanitizeSessionName(sessionName)), "playwright session profile");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function sanitizeSessionName(raw) {
  const input = String(raw || "default");
  const clean = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  if (input === clean) return `af-${clean}`;
  const hash = crypto.createHash("sha256").update(input).digest("hex").slice(0, 16);
  return `af-${clean.slice(0, 18) || "session"}-${hash}`;
}

/** Validate URL scheme to prevent local file exfiltration or javascript: execution. */
export function validateBrowserUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) throw new Error("请提供要访问的 URL（例如 https://example.com）");
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?:\/\/|[^0-9])/.test(value);
  const withScheme = hasScheme ? value : `https://${value}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`无效的 URL：${value}`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error(`出于安全限制，仅允许 http/https 协议，拒绝：${parsed.protocol}`);
  }
  return parsed.toString();
}

function clipText(text, max = MAX_OUTPUT_CHARS) {
  const s = String(text ?? "").trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…（输出已截断，共 ${s.length} 字符）`;
}

function buildBrowserExecOpts(opts = {}, sessionName = null) {
  const tempCwd = assertNotC(DIRS.temp || DIRS.tmp || path.join(DATA_ROOT, "temp"), "browser cwd");
  fs.mkdirSync(tempCwd, { recursive: true });
  const extraEnv = {
    PLAYWRIGHT_BROWSERS_PATH: assertNotC(
      DIRS.playwright || path.join(DATA_ROOT, "cache", "playwright"),
      "PLAYWRIGHT_BROWSERS_PATH",
    ),
    ...(sessionName ? { FUSION_PLAYWRIGHT_PROFILE_DIR: playwrightProfileDir(sessionName) } : {}),
    ...(opts.env || {}),
  };
  return {
    timeout: opts.timeout || DEFAULT_TIMEOUT_MS,
    maxBuffer: 12 * 1024 * 1024,
    windowsHide: true,
    cwd: opts.cwd ? assertNotC(opts.cwd, "browser cwd") : tempCwd,
    env: buildIsolatedChildEnv(extraEnv, { isolateAppData: true }),
  };
}

function defaultExec(binary, args, opts = {}) {
  return execFileAsync(binary, args, buildBrowserExecOpts(opts));
}

function fail(message) {
  const err = new Error(String(message));
  err.isToolError = true;
  throw err;
}

const obj = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = (description) => ({ type: "string", description });
const num = (description) => ({ type: "number", description });
const bool = (description) => ({ type: "boolean", description });

export class BrowserManager {
  /**
   * @param {{ binary?: string, execImpl?: Function, artifactsRoot?: string }} [opts]
   */
  constructor(opts = {}) {
    this.binary = opts.binary || process.env.FUSION_PLAYWRIGHT_CLI || "playwright-cli";
    this.execImpl = typeof opts.execImpl === "function" ? opts.execImpl : defaultExec;
    this.entry = !opts.binary && !process.env.FUSION_PLAYWRIGHT_CLI ? localPlaywrightEntry() : null;
    this.channel = this.entry ? installedWindowsBrowser() : null;
    this.artifactsRoot = opts.artifactsRoot ? assertNotC(opts.artifactsRoot, "browser artifactsRoot") : null;
    this.emergencyStopped = false;
    this.sessions = new Map(); // sessionName -> { url, updatedAt, botId, roomId }
    this._detected = null;
  }

  getArtifactsDir() {
    if (this.artifactsRoot) {
      const safe = assertNotC(this.artifactsRoot, "browser artifactsRoot");
      fs.mkdirSync(safe, { recursive: true });
      return safe;
    }
    return artifactsDir();
  }

  _invoke(args, options) {
    if (!this.entry) return this.execImpl(this.binary, args, options);
    const env = { ...options.env };
    const argv = [this.entry, ...args];
    if (process.versions.electron) {
      env.ELECTRON_RUN_AS_NODE = "1";
      argv.unshift(require.resolve("./playwright-electron.cjs"));
    }
    return this.execImpl(process.execPath, argv, { ...options, env });
  }

  async detect(force = false) {
    if (this._detected && !force) return { ...this._detected, activeSessions: this.sessions.size, emergencyStopped: this.emergencyStopped };
    try {
      const { stdout } = await this._invoke(["--version"], buildBrowserExecOpts({ timeout: 5000 }));
      this._detected = {
        available: true,
        driver: "playwright-cli",
        binary: this.binary,
        version: String(stdout || "").trim().split(/\r?\n/)[0] || "ready",
        reason: null,
      };
    } catch (err) {
      this._detected = {
        available: false,
        driver: "playwright-cli",
        binary: this.binary,
        version: null,
        reason: `未检测到 playwright-cli（${err?.message || "not found"}）。请安装 @playwright/cli 或设置 FUSION_PLAYWRIGHT_CLI。`,
      };
    }
    return { ...this._detected, activeSessions: this.sessions.size, emergencyStopped: this.emergencyStopped };
  }

  setEmergencyStop(stopped) {
    this.emergencyStopped = Boolean(stopped);
    return this.emergencyStopped;
  }

  async runCli(sessionName, args, opts = {}) {
    if (this.emergencyStopped) {
      fail("自动化急停开关已启用：所有 Browser Use 操作已被暂停，请在设置中恢复后再试。");
    }
    const fullArgs = [`-s=${sessionName}`, ...args];
    const execOpts = buildBrowserExecOpts(opts, sessionName);
    try {
      const { stdout, stderr } = await this._invoke(fullArgs, execOpts);
      return { stdout: String(stdout || ""), stderr: String(stderr || "") };
    } catch (err) {
      const detail = err?.stderr || err?.stdout || err?.message || String(err);
      if (/Ref e\d+ not found in the current page snapshot/i.test(detail)) {
        fail("该元素引用已失效。请调用 browser_snapshot 读取当前页面，使用最新 ref 重试。");
      }
      fail(`Browser Use 执行失败（${args[0] || "cmd"}）：${clipText(detail, 1200)}`);
    }
  }

  async open(sessionName, rawUrl, meta = {}) {
    const url = validateBrowserUrl(rawUrl);
    const { stdout } = await this.runCli(sessionName, ["open", url, ...(this.channel ? ["--browser=" + this.channel] : [])]);
    this.sessions.set(sessionName, { url, updatedAt: new Date().toISOString(), ...meta });
    return { url, output: clipText(stdout) };
  }

  async snapshot(sessionName, { ref, depth, boxes } = {}) {
    const args = ["snapshot"];
    if (ref) {
      if (!/^e\d+$/.test(ref)) fail("请使用上一张快照中的元素 ref，例如 e5");
      args.push(ref);
    }
    if (depth !== undefined) {
      if (!Number.isInteger(depth) || depth < 1 || depth > 100) fail("快照深度须为 1–100 的整数");
      args.push(`--depth=${depth}`);
    }
    if (boxes) args.push("--boxes");
    const { stdout } = await this.runCli(sessionName, args);
    return { output: clipText(stdout) };
  }

  async screenshot(sessionName, { fullPage = false } = {}) {
    const dir = this.getArtifactsDir();
    const filename = `browser_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.png`;
    const filePath = assertNotC(path.join(dir, filename), "browser screenshot");
    const args = ["screenshot", `--filename=${filePath}`];
    if (fullPage) args.push("--full-page");
    const { stdout } = await this.runCli(sessionName, args);
    let base64 = null;
    if (fs.existsSync(filePath)) {
      try {
        base64 = fs.readFileSync(filePath).toString("base64");
      } catch (err) {
        log.warn("read browser screenshot failed", err?.message || err);
      }
    }
    return {
      filename,
      filePath,
      artifactUrl: `/api/automation/artifacts/${encodeURIComponent(filename)}`,
      base64,
      output: clipText(stdout),
    };
  }

  async click(sessionName, target) {
    const ref = String(target || "").trim();
    if (!ref) fail("请提供要点击的元素 ref（来自 browser_snapshot）或选择器");
    const { stdout } = await this.runCli(sessionName, ["click", ref]);
    return { output: clipText(stdout) };
  }

  async type(sessionName, target, text, { submit = false } = {}) {
    const ref = String(target || "").trim();
    const value = String(text ?? "");
    if (!ref) fail("请提供要输入的输入框 ref 或选择器");
    const args = ["fill", ref, value];
    const { stdout } = await this.runCli(sessionName, args);
    if (submit) {
      const submitted = await this.runCli(sessionName, ["press", "Enter"]);
      return { output: clipText(submitted.stdout) };
    }
    return { output: clipText(stdout) };
  }

  async press(sessionName, key) {
    const clean = String(key || "").trim();
    if (!clean) fail("请提供按键名称（如 Enter、Tab、Escape、PageDown）");
    const { stdout } = await this.runCli(sessionName, ["press", clean]);
    return { output: clipText(stdout) };
  }

  async scroll(sessionName, { direction = "down", amount = 600 } = {}) {
    const dy = String(direction).toLowerCase() === "up" ? -Math.abs(Number(amount) || 600) : Math.abs(Number(amount) || 600);
    const { stdout } = await this.runCli(sessionName, ["eval", `() => { window.scrollBy(0, ${dy}); return { scrollY: Math.round(window.scrollY), height: document.documentElement.scrollHeight }; }`]);
    return { output: clipText(stdout), dy };
  }

  async tableRows(sessionName, keys) {
    if (this.emergencyStopped) fail("浏览器自动化急停已启用，请先在设置中恢复。");
    if (!Array.isArray(keys) || !keys.length || keys.length > 12 ||
        keys.some(key => typeof key !== "string" || !key.trim() || key.length > 80)) {
      fail("请提供 1–12 个第一列的完整文本，每项最多 80 个字符");
    }
    const normalized = [...new Set(keys.map(key => key.trim()))];
    const expression = (() => {
      const keys = KEYS;
      const clean = text => String(text ?? "").replace(/\s+/g, " ").trim();
      const rows = [];
      for (const row of document.querySelectorAll("table tr")) {
        const cells = [...row.cells];
        if (!cells.length || !keys.includes(clean(cells[0].textContent))) continue;
        rows.push(cells.slice(0, 12).map(cell => clean(cell.textContent).slice(0, 220)));
        if (rows.length >= 24) break;
      }
      return { url: location.href, title: document.title, rows };
    }).toString().replace("KEYS", () => JSON.stringify(normalized));
    return this.evaluate(sessionName, expression);
  }

  async evaluate(sessionName, expression) {
    const expr = String(expression || "").trim();
    if (!expr) fail("请提供要在页面执行的 JS 表达式（例如 () => document.title）");
    const { stdout } = await this.runCli(sessionName, ["eval", expr]);
    return { output: clipText(stdout) };
  }

  async close(sessionName) {
    try {
      await this._invoke([`-s=${sessionName}`, "close"], buildBrowserExecOpts({ timeout: 10_000 }, sessionName));
    } catch {
      /* ignore if already closed */
    }
    this.sessions.delete(sessionName);
    return { closed: true };
  }

  async killAll() {
    this.emergencyStopped = true;
    const names = [...this.sessions.keys()];
    await Promise.allSettled(names.map((name) => this.close(name)));
    this.sessions.clear();
    return { closedSessions: names.length, emergencyStopped: true };
  }
}

/**
 * Build pi ToolDefinition[] for Browser Use bound to one (room, bot) member.
 * Every execute() double-checks live manual permission (`canUse()`) so revoking
 * permission takes effect instantaneously even mid-round.
 */
export function createBrowserTools({ manager, sessionKey, canUse, botId, roomId } = {}) {
  if (!manager) return [];
  const sessionName = sanitizeSessionName(sessionKey || `${roomId || "solo"}-${botId || "bot"}`);
  const guard = () => {
    if (typeof canUse === "function" && !canUse()) {
      fail(`权限不足：成员 ${botId || ""} 尚未获得 Browser Use 手动授权，请在右侧「群信息 → 成员」点击开启。`);
    }
  };
  const ok = (text, details = {}, imageBase64 = null) => {
    const content = [{ type: "text", text: String(text) }];
    if (imageBase64) {
      content.push({ type: "image", data: imageBase64, mimeType: "image/png" });
    }
    return { content, details };
  };

  return [
    {
      name: "browser_open",
      label: "打开网页",
      description: "使用无头浏览器打开指定 http/https 网页，建立本成员专属的隔离浏览会话。打开后建议紧接调用 browser_snapshot 获取可交互元素 ref。",
      parameters: obj({ url: str("目标网页 URL（仅支持 http/https）") }, ["url"]),
      execute: async (_id, params = {}) => {
        guard();
        const res = await manager.open(sessionName, params.url, { botId, roomId });
        return ok(`已打开网页：${res.url}\n${res.output || ""}`.trim(), res);
      },
    },
    {
      name: "browser_snapshot",
      label: "读取页面结构快照",
      description: "获取当前网页的可访问性元素树与交互 ref（如 e1、e2），便于精准点击与输入，无需盲猜像素坐标。",
      parameters: obj({
        ref: str("可选：只读取此 ref 所在的子树，适用于长页面"),
        depth: { type: "integer", minimum: 1, maximum: 100, description: "可选：限制树的深度" },
        boxes: bool("可选：显示视口内的 CSS 像素坐标和尺寸"),
      }),
      execute: async (_id, params = {}) => {
        guard();
        const res = await manager.snapshot(sessionName, params);
        return ok(res.output || "（空页面快照）", res);
      },
    },
    {
      name: "browser_tab_list",
      label: "查看浏览器标签页",
      description: "列出本会话的标签页、序号和当前页。点击链接打开新标签页后可用此工具定位。",
      parameters: obj({}),
      execute: async () => {
        guard();
        const { stdout } = await manager.runCli(sessionName, ["tab-list"]);
        return ok(clipText(stdout));
      },
    },
    {
      name: "browser_tab_select",
      label: "切换浏览器标签页",
      description: "按 browser_tab_list 返回的序号切换页面。切换后用 browser_snapshot 读取新页面的 ref。",
      parameters: obj({ index: { type: "integer", minimum: 0, description: "标签页序号，从 0 开始" } }, ["index"]),
      execute: async (_id, { index } = {}) => {
        guard();
        if (!Number.isSafeInteger(index) || index < 0) fail("请提供标签页列表中的非负整数序号");
        const { stdout } = await manager.runCli(sessionName, ["tab-select", String(index)]);
        return ok(clipText(stdout));
      },
    },
    {
      name: "browser_screenshot",
      label: "截取网页截图",
      description: "截取当前网页画面并保存为 PNG（多模态模型可直接查看截图内容，同时返回可预览链接）。",
      parameters: obj({ full_page: bool("是否截取整页长图，默认 false（仅当前视口）") }),
      execute: async (_id, params = {}) => {
        guard();
        const res = await manager.screenshot(sessionName, { fullPage: Boolean(params.full_page) });
        return ok(
          `网页截图已保存：${res.artifactUrl}\n本地文件：${res.filePath}`,
          { artifact_url: res.artifactUrl, filename: res.filename },
          res.base64,
        );
      },
    },
    {
      name: "browser_click",
      label: "点击页面元素",
      description: "点击网页中的按钮、链接或控件。优先传入 browser_snapshot 返回的元素 ref（如 e5），也支持 CSS 选择器。",
      parameters: obj({ ref: str("元素 ref（来自 browser_snapshot）或 CSS 选择器") }, ["ref"]),
      execute: async (_id, params = {}) => {
        guard();
        const res = await manager.click(sessionName, params.ref);
        return ok(`已点击元素 ${params.ref}\n${res.output || ""}`.trim(), res);
      },
    },
    {
      name: "browser_type",
      label: "向网页输入框填字",
      description: "向指定 ref 或 CSS 选择器的输入框写入文本，可选 submit=true 自动按回车提交。",
      parameters: obj(
        {
          ref: str("输入框元素 ref 或 CSS 选择器"),
          text: str("要输入的文本内容"),
          submit: bool("可选：输入后是否按 Enter 提交，默认 false"),
        },
        ["ref", "text"],
      ),
      execute: async (_id, params = {}) => {
        guard();
        const res = await manager.type(sessionName, params.ref, params.text, { submit: Boolean(params.submit) });
        return ok(`已在 ${params.ref} 输入文本${params.submit ? "并提交" : ""}\n${res.output || ""}`.trim(), res);
      },
    },
    {
      name: "browser_press",
      label: "网页按键",
      description: "在当前焦点页面发送键盘按键（如 Enter、Tab、Escape、PageDown、ArrowDown）。",
      parameters: obj({ key: str("按键名（如 Enter / Escape / Tab / PageDown）") }, ["key"]),
      execute: async (_id, params = {}) => {
        guard();
        const res = await manager.press(sessionName, params.key);
        return ok(`已发送按键 ${params.key}\n${res.output || ""}`.trim(), res);
      },
    },
    {
      name: "browser_scroll",
      label: "滚动网页",
      description: "上下滚动当前网页并回报最新滚动位置。",
      parameters: obj({
        direction: str("滚动方向：down（向下，默认）或 up（向上）"),
        amount: num("滚动像素，默认 600"),
      }),
      execute: async (_id, params = {}) => {
        guard();
        const res = await manager.scroll(sessionName, { direction: params.direction, amount: params.amount });
        return ok(`已滚动页面（dy=${res.dy}px）\n${res.output || ""}`.trim(), res);
      },
    },
    {
      name: "browser_table_rows",
      label: "按首列查找网页表格行",
      description: "在当前网页的 HTML 表格中按首列完整文本查找行，返回来源与匹配单元格。适合查长表里的编号或名称，不需要翻页快照，不运行调用者提供的 JavaScript。",
      parameters: obj({ keys: { type: "array", items: { type: "string" }, description: "要匹配的首列文本，如 [\"101\", \"200\"]，最多 12 项" } }, ["keys"]),
      execute: async (_id, params = {}) => {
        guard();
        const res = await manager.tableRows(sessionName, params.keys);
        return ok(res.output || "（无返回值）", res);
      },
    },
    {
      name: "browser_eval",
      label: "读取页面信息（JS）",
      description: "在当前网页上下文执行一段只读检查函数（如 () => document.title 或提取表格数据）。",
      parameters: obj({ expression: str("JS 函数表达式，例如 () => document.title") }, ["expression"]),
      execute: async (_id, params = {}) => {
        guard();
        const res = await manager.evaluate(sessionName, params.expression);
        return ok(res.output || "（无返回值）", res);
      },
    },
    {
      name: "browser_close",
      label: "关闭浏览器会话",
      description: "关闭本成员的浏览器会话并释放内存。",
      parameters: obj({}),
      execute: async () => {
        guard();
        await manager.close(sessionName);
        return ok(`已关闭浏览器会话 ${sessionName}`, { closed: true });
      },
    },
  ];
}

export default BrowserManager;
