/**
 * Paths, ports, environment bootstrap and the "never write to C:" guard.
 *
 * IMPORTANT: bootstrapEnv() must run BEFORE anything imports pi, because pi reads
 * several PI_* variables at module load time.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isCDrivePath,
  assertNotC,
  getCVolumeGuid,
  buildIsolatedChildEnvFromDirs,
  captureCDriveSnapshot,
  diffCDriveSnapshots,
  getVulnerableCPaths,
} from "./cdrive_guard.js";

export {
  isCDrivePath,
  assertNotC,
  getCVolumeGuid,
  captureCDriveSnapshot,
  diffCDriveSnapshots,
  getVulnerableCPaths,
};

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(SRC_DIR, "..");

/** Absolute default data root. Overridable with FUSION_DATA_ROOT (strictly off C:). */
export const DATA_ROOT = assertNotC(
  process.env.FUSION_DATA_ROOT || "D:\\AgentFusion",
  "FUSION_DATA_ROOT",
);

const TEMP_DIR = path.join(DATA_ROOT, "temp");

export const DIRS = {
  dataRoot: DATA_ROOT,
  data: path.join(DATA_ROOT, "data"),
  workspace: path.join(DATA_ROOT, "workspace"),
  rooms: path.join(DATA_ROOT, "rooms"),
  agents: path.join(DATA_ROOT, "agents"),
  sessions: path.join(DATA_ROOT, "sessions"),
  logs: path.join(DATA_ROOT, "logs"),
  cache: path.join(DATA_ROOT, "cache"),
  temp: TEMP_DIR,
  tmp: TEMP_DIR,
  fusion: path.join(DATA_ROOT, ".fusion"),
  avatars: path.join(DATA_ROOT, ".fusion", "avatars"),
  skills: path.join(DATA_ROOT, ".fusion", "skills"),
  sharedAgent: path.join(DATA_ROOT, "agents", "_shared"),
  plugins: path.join(DATA_ROOT, "plugins"),
  mcp: path.join(DATA_ROOT, "mcp"),
  playwright: path.join(DATA_ROOT, "cache", "playwright"),
  playwrightProfiles: path.join(DATA_ROOT, "cache", "playwright-profiles"),
  electron: path.join(DATA_ROOT, "cache", "electron"),
  electronUserData: path.join(DATA_ROOT, "electron", "userData"),
  npmCache: path.join(DATA_ROOT, "cache", "npm"),
  xdgConfig: path.join(DATA_ROOT, ".config"),
  xdgState: path.join(DATA_ROOT, ".state"),
  appData: path.join(DATA_ROOT, "appdata", "roaming"),
  localAppData: path.join(DATA_ROOT, "appdata", "local"),
  automationArtifacts: path.join(DATA_ROOT, "automation", "artifacts"),
  dbFile: path.join(DATA_ROOT, "data", "fusion.db"),
  settingsFile: path.join(DATA_ROOT, ".fusion", "settings.json"),
  hooksFile: path.join(DATA_ROOT, ".fusion", "hooks.json"),
  logFile: path.join(DATA_ROOT, "logs", "app.log"),
};

export const PORT_DEFAULT = Number(process.env.FUSION_PORT || 8720);
export const HOST = process.env.FUSION_HOST || "127.0.0.1";
export const GATEWAY_URL = process.env.FUSION_GATEWAY || "http://127.0.0.1:3425/v1";
export const GATEWAY_ORIGIN = (() => {
  try {
    const u = new URL(GATEWAY_URL);
    return u.origin;
  } catch {
    return "http://127.0.0.1:3425";
  }
})();

/** Electron dist used for the portable build (checked in this order). */
export function electronDist() {
  const candidates = [
    process.env.FUSION_ELECTRON_DIST,
    path.join(ROOT, "node_modules", "electron", "dist"),
    path.resolve(ROOT, "..", "agentharness", "desktop", "node_modules", "electron", "dist"),
    "D:\\tools\\pi\\node_modules\\electron\\dist",
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(path.join(c, executableName()))) return c;
    } catch {
      /* ignore */
    }
  }
  return null;
}

export function executableName() {
  return process.platform === "win32" ? "electron.exe" : "electron";
}

/** Resolve the pi package root (bundle entry lives at <pkg>/dist/bundle/index.js). */
export function piPackageCandidates() {
  return [
    process.env.FUSION_PI_PACKAGE,
    path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent"),
    "D:\\tools\\pi\\node_modules\\@earendil-works\\pi-coding-agent",
    path.join(process.resourcesPath || "", "app", "node_modules", "@earendil-works", "pi-coding-agent"),
  ].filter((p) => {
    try {
      return Boolean(p) && fs.existsSync(path.join(p, "package.json"));
    } catch {
      return false;
    }
  });
}

export function piEntryFile() {
  const pkg = piPackageCandidates()[0];
  if (!pkg) return null;
  const bundled = path.join(pkg, "dist", "bundle", "index.js");
  if (fs.existsSync(bundled)) return bundled;
  const plain = path.join(pkg, "dist", "index.js");
  return fs.existsSync(plain) ? plain : null;
}

export function dataPath(...parts) {
  return assertNotC(path.join(DATA_ROOT, ...parts), "dataPath");
}

/**
 * Managed environment variables redirected off C: drive by bootstrapEnv() and
 * buildIsolatedChildEnv().
 */
export const ISOLATED_ENV_KEYS = Object.freeze([
  "FUSION_DATA_ROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "PLAYWRIGHT_BROWSERS_PATH",
  "npm_config_cache",
  "NPM_CONFIG_CACHE",
  "BUN_INSTALL_CACHE_DIR",
  "ELECTRON_CACHE",
  "ELECTRON_BUILDER_CACHE",
  "NODE_COMPILE_CACHE",
  "PIP_CACHE_DIR",
  "UV_CACHE_DIR",
  "HF_HOME",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
]);

/**
 * Build an environment object for child processes (Playwright, Electron, Chromium,
 * node, npm, bun, python/uv/pip, pi-coding-agent, MCP servers) strictly off C:.
 *
 * @param {Record<string, string | undefined>} [extraEnv]
 * @param {{ isolateAppData?: boolean, stripElectronRunAsNode?: boolean, baseEnv?: Record<string, string | undefined> }} [options]
 * @returns {Record<string, string>}
 */
export function buildIsolatedChildEnv(extraEnv = {}, options = {}) {
  return buildIsolatedChildEnvFromDirs(DIRS, DATA_ROOT, extraEnv, options);
}

let envDone = false;
/** Must be called before importing pi. Idempotent. */
export function bootstrapEnv() {
  if (envDone) return;
  envDone = true;
  ensureDirs();
  const isolated = buildIsolatedChildEnvFromDirs(DIRS, DATA_ROOT, {}, { isolateAppData: false });
  const set = (k, v) => {
    if (v !== undefined && v !== null) process.env[k] = String(v);
  };
  for (const key of ISOLATED_ENV_KEYS) {
    if (isolated[key] !== undefined) set(key, isolated[key]);
  }
  set("PI_OFFLINE", process.env.FUSION_PI_ONLINE === "1" ? undefined : "1");
  set("PI_SKIP_VERSION_CHECK", "1");
  set("PI_TELEMETRY", "0");
  if (!process.env.PI_CACHE_RETENTION) {
    set("PI_CACHE_RETENTION", process.env.FUSION_CACHE_RETENTION || "long");
  }
}

export function ensureDirs() {
  for (const dir of Object.values(DIRS)) {
    if (path.extname(dir) === ".db" || path.extname(dir) === ".json" || path.extname(dir) === ".log") continue;
    assertNotC(dir, "data dir");
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Structured C: drive isolation health & compliance report (consumed by
 * `/api/...`, Settings UI, and `scripts/audit_cdrive.mjs`).
 */
export function getCDriveAuditReport({ env = process.env } = {}) {
  const roots = {};
  const envVars = {};
  const childEnv = {};
  const violations = [];
  const warnings = [];
  let totalChecks = 0;
  let passedChecks = 0;

  // 1. Audit configured DATA_ROOT and every DIRS entry
  const dataRootOnC = isCDrivePath(DATA_ROOT);
  totalChecks++;
  if (dataRootOnC) {
    violations.push({ kind: "root", key: "DATA_ROOT", value: DATA_ROOT, reason: "DATA_ROOT resolves to C: drive" });
  } else {
    passedChecks++;
  }

  for (const [key, dirPath] of Object.entries(DIRS)) {
    const onC = isCDrivePath(dirPath);
    roots[key] = { path: dirPath, onC };
    totalChecks++;
    if (onC) {
      violations.push({ kind: "dir", key, value: dirPath, reason: `DIRS.${key} resolves to C: drive` });
    } else {
      passedChecks++;
    }
  }

  // 2. Audit active process env vars
  for (const key of ISOLATED_ENV_KEYS) {
    const raw = env[key];
    const set = Boolean(raw && String(raw).trim());
    const onC = set ? isCDrivePath(raw) : false;
    envVars[key] = { value: set ? String(raw) : null, set, onC };
    totalChecks++;
    if (onC) {
      violations.push({ kind: "env", key, value: String(raw), reason: `process.env.${key} points to C: drive` });
    } else if (!set) {
      warnings.push({ kind: "env", key, value: null, reason: `process.env.${key} is not set (call bootstrapEnv())` });
      passedChecks++; // unset doesn't point to C:, though bootstrapEnv() will populate it
    } else {
      passedChecks++;
    }
  }

  // 3. Audit isolated child process environment (including APPDATA / LOCALAPPDATA)
  const isolatedChild = buildIsolatedChildEnv({}, { isolateAppData: true, baseEnv: env });
  const childKeys = [...ISOLATED_ENV_KEYS, "APPDATA", "LOCALAPPDATA"];
  for (const key of childKeys) {
    const val = isolatedChild[key] || null;
    const onC = val ? isCDrivePath(val) : true;
    childEnv[key] = { value: val, onC };
    totalChecks++;
    if (onC) {
      violations.push({ kind: "child_env", key, value: val, reason: `isolated child env ${key} points to C: drive` });
    } else {
      passedChecks++;
    }
  }

  const score = totalChecks > 0 ? Math.round((passedChecks / totalChecks) * 100) : 100;
  const passed = violations.length === 0;

  return {
    ok: passed,
    passed,
    score,
    platform: process.platform,
    bootstrapped: envDone,
    dataRoot: DATA_ROOT,
    dataRootOnC,
    totalChecks,
    passedChecks,
    violationCount: violations.length,
    warningCount: warnings.length,
    roots,
    envVars,
    childEnv,
    violations,
    warnings,
    checkedAt: new Date().toISOString(),
  };
}

/** Default model id used when nothing is configured. */
export const DEFAULT_MODEL = process.env.FUSION_MODEL || "auto/deepseek-v4.1-flash";

/**
 * pi 的压缩策略（写入每个 bot 工作区的 `.pi/settings.json`，见 src/engine/bot.js）。
 *
 * 为什么要在项目级覆盖：默认 reserveTokens=16384 / keepRecentTokens=20000 是给「一个人长聊」
 * 设计的；群聊里每轮都会注入房间摘要 + 增量转录（约 2k tokens/轮），压缩触发得太晚会导致
 * 单个成员会话在 8–10 轮后就吃满窗口。把保留区抬到 12000、保留最近 16000，让压缩更早发生、
 * 同时仍留下足够近因上下文。可用 FUSION_RESERVE_TOKENS / FUSION_KEEP_RECENT_TOKENS 覆盖。
 */
export const COMPACTION = {
  reserveTokens: Math.max(2000, Number(process.env.FUSION_RESERVE_TOKENS) || 12000),
  keepRecentTokens: Math.max(2000, Number(process.env.FUSION_KEEP_RECENT_TOKENS) || 16000),
};

/** 项目级 pi settings（当前只覆盖 compaction；pi 会与全局 settings 合并）。 */
export function piProjectSettings() {
  return {
    compaction: {
      enabled: true,
      reserveTokens: COMPACTION.reserveTokens,
      keepRecentTokens: COMPACTION.keepRecentTokens,
    },
  };
}

/** 默认回合看门狗超时时间（30 秒，符合 PROJECT.md 契约）。 */
export const DEFAULT_TURN_TIMEOUT_MS = 30_000;

/** 工具输出截断配置（防止巨量输出撑爆 LLM 上下文与首字延迟）。 */
export const TOOL_OUTPUT_CLAMP = {
  enabled: process.env.FUSION_TOOL_OUTPUT_CLAMP !== "0",
  maxChars: Math.max(1000, Number(process.env.FUSION_TOOL_OUTPUT_CLAMP_CHARS) || 12000),
  headChars: Math.max(500, Number(process.env.FUSION_TOOL_OUTPUT_CLAMP_HEAD) || 6000),
  tailChars: Math.max(500, Number(process.env.FUSION_TOOL_OUTPUT_CLAMP_TAIL) || 4000),
};

