/**
 * C: Drive Isolation & Storage Guard for AgentFusion.
 *
 * Prevents runtime files, caches, temp directories, browser profiles, Electron
 * data, and automation artifacts from polluting the C: drive on Windows.
 *
 * Defends against all known Windows C:-drive path bypass vectors:
 *  - Standard & drive-relative paths (`C:\...`, `c:/...`, `C:file.txt`)
 *  - Extended-length & NT namespaces (`\\?\C:\...`, `\\.\C:\...`, `\??\C:\...`)
 *  - Win32 Volume GUID paths (`\\?\Volume{<C-GUID>}\...`, `\\.\Volume{...}\`, `\??\Volume{...}\`)
 *  - UNC admin shares (`\\localhost\c$\`, `\\127.0.0.1\c$\`, `\\[::1]\c$\`, `\\<COMPUTERNAME>\c$\`, `\\?\UNC\...`)
 *  - `file:` / SQLite URIs (`file:C:/...`, `file:///C:/...`, `file:///C%3A/...`, `file://localhost/c$/...`)
 *  - NTFS junctions & directory symlinks on D: pointing into C: (resolved via `fs.realpathSync.native`,
 *    including non-existent leaf paths under an existing junction)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const C_PREFIXES = ["C:", "\\\\?\\C:", "\\\\.\\C:", "\\??\\C:"];

let _cachedVolumeGuid;

/**
 * Lazily resolve the Win32 Volume GUID for C:\ on Windows (e.g. `\\?\Volume{...}\`).
 * Cached after first invocation; returns null on non-Windows or if unavailable.
 */
export function getCVolumeGuid() {
  if (_cachedVolumeGuid !== undefined) return _cachedVolumeGuid;
  if (process.platform !== "win32") {
    _cachedVolumeGuid = null;
    return null;
  }
  try {
    const out = execFileSync("mountvol", ["C:", "/L"], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const m = /\\\\\?\\Volume\{[0-9a-fA-F-]+\}\\?/i.exec(String(out || ""));
    if (m) {
      const normalized = m[0].endsWith("\\") ? m[0].toUpperCase() : `${m[0].toUpperCase()}\\`;
      _cachedVolumeGuid = normalized;
      return _cachedVolumeGuid;
    }
  } catch {
    /* mountvol unavailable or timed out */
  }
  _cachedVolumeGuid = null;
  return null;
}

function extractGuidToken(volumeGuid) {
  if (!volumeGuid) return null;
  const m = /\{([0-9a-fA-F-]+)\}/.exec(String(volumeGuid));
  return m ? m[1].toUpperCase() : null;
}

function safeDecodeURIComponent(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function startsWithCPrefix(upperSlashNorm) {
  for (const prefix of C_PREFIXES) {
    if (upperSlashNorm.startsWith(prefix)) return true;
  }
  return false;
}

function isLocalUncCShare(upperNorm, env = process.env) {
  let uncBody = null;
  if (
    upperNorm.startsWith("\\\\?\\UNC\\") ||
    upperNorm.startsWith("\\\\.\\UNC\\") ||
    upperNorm.startsWith("\\??\\UNC\\")
  ) {
    uncBody = upperNorm.slice(8);
  } else if (upperNorm.startsWith("\\\\")) {
    uncBody = upperNorm.slice(2);
  }
  if (!uncBody) return false;
  const parts = uncBody.split("\\").filter((p, idx) => idx < 2 || p.length > 0);
  if (parts.length < 2) return false;
  const host = parts[0];
  const share = parts[1];
  if (share !== "C$" && share !== "C") return false;
  const localHosts = new Set(["LOCALHOST", "127.0.0.1", "::1", "[::1]", "0.0.0.0", "."]);
  const computerName = String(env?.COMPUTERNAME || os.hostname() || "").trim().toUpperCase();
  if (computerName) localHosts.add(computerName);
  return localHosts.has(host) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function matchesVolumeGuid(upperNorm, cVolumeGuid) {
  if (!upperNorm.includes("VOLUME{") && !upperNorm.includes("VOLUME%7B")) return false;
  const guid = cVolumeGuid !== undefined ? cVolumeGuid : getCVolumeGuid();
  const token = extractGuidToken(guid);
  if (token && upperNorm.includes(token)) return true;
  // Also check if a volume GUID path actually resolves via realpath to C:
  if (guid) {
    const guidPart = guid.replace(/^\\\\\?\\/, "");
    if (
      upperNorm.startsWith(`\\\\?\\${guidPart}`) ||
      upperNorm.startsWith(`\\\\.\\${guidPart}`) ||
      upperNorm.startsWith(`\\??\\${guidPart}`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve the deepest existing ancestor of a path using `fs.realpathSync.native`
 * so NTFS junctions / symlinks pointing into C: are caught even when the leaf
 * file or subdirectory does not exist yet.
 */
function resolveRealPathBestEffort(rawPath) {
  if (!rawPath) return null;
  const realFn = typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;
  try {
    return realFn(rawPath);
  } catch {
    /* walk ancestors */
  }
  try {
    let cur = path.resolve(rawPath);
    for (let i = 0; i < 64; i++) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
      try {
        return realFn(cur);
      } catch {
        /* continue walking up */
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Determine whether `targetPath` references or resolves to the C: drive.
 *
 * @param {string | URL | Buffer | null | undefined} targetPath
 * @param {{ depth?: number, cVolumeGuid?: string | null, env?: Record<string, string | undefined> }} [opts]
 * @returns {boolean}
 */
export function isCDrivePath(targetPath, opts = {}) {
  const depth = opts.depth || 0;
  if (depth > 4 || targetPath === null || targetPath === undefined) return false;

  let rawStr;
  if (targetPath instanceof URL) {
    rawStr = targetPath.href;
  } else if (Buffer.isBuffer(targetPath)) {
    rawStr = targetPath.toString("utf8");
  } else if (typeof targetPath === "string") {
    rawStr = targetPath;
  } else {
    return false;
  }

  const trimmed = rawStr.trim();
  if (!trimmed) return false;

  const normRaw = trimmed.replace(/\//g, "\\");
  const upperRaw = normRaw.toUpperCase();
  const env = opts.env || process.env;

  // 1. Handle file: / SQLite URI syntax (including percent-encoded %3A / %24 and file://localhost/c$/)
  if (upperRaw.startsWith("FILE:")) {
    const slashUri = trimmed.replace(/\\/g, "/");
    // WHATWG URL strips hostname="localhost" on file: URLs, so inspect raw authority too.
    const rawAuthMatch = /^file:\/\/([^/?#]+)(\/[^?#]*)?/i.exec(slashUri);
    if (rawAuthMatch) {
      const rawHost = safeDecodeURIComponent(rawAuthMatch[1] || "").trim();
      const rawPath = safeDecodeURIComponent(rawAuthMatch[2] || "").replace(/^\/+/, "");
      if (rawHost && rawPath) {
        const uncFromRaw = `\\\\${rawHost}\\${rawPath.replace(/\//g, "\\")}`;
        if (isCDrivePath(uncFromRaw, { ...opts, depth: depth + 1 })) return true;
      }
    }
    try {
      const parsed = new URL(slashUri);
      const host = safeDecodeURIComponent(parsed.hostname || "").trim();
      const decodedPath = safeDecodeURIComponent(parsed.pathname || "").trim();
      const cleanedPath = decodedPath.replace(/^\/+/, "");
      if (host) {
        const uncTarget = `\\\\${host}\\${cleanedPath.replace(/\//g, "\\")}`;
        if (isCDrivePath(uncTarget, { ...opts, depth: depth + 1 })) return true;
      }
      if (/^c\$[\\/]/i.test(cleanedPath)) return true;
      if (cleanedPath && isCDrivePath(cleanedPath, { ...opts, depth: depth + 1 })) return true;
    } catch {
      const stripped = safeDecodeURIComponent(normRaw.slice(5).split("?")[0].split("#")[0]).replace(/^\\+/, "");
      if (stripped && isCDrivePath(stripped, { ...opts, depth: depth + 1 })) return true;
    }
  }

  // 2. Fast-path check on raw prefix (C:, \\?\C:, \\.\C:, \??\C:)
  if (startsWithCPrefix(upperRaw)) return true;

  // 3. Volume GUID check (\\?\Volume{<C-GUID>}\...)
  if (matchesVolumeGuid(upperRaw, opts.cVolumeGuid)) return true;

  // 4. UNC admin share targeting local C: drive
  if (isLocalUncCShare(upperRaw, env)) return true;

  // 5. Resolved absolute path check (catches relative paths when cwd is on C: or drive-relative C:foo)
  let resolvedAbs = null;
  try {
    resolvedAbs = path.resolve(trimmed);
    const absUpper = resolvedAbs.replace(/\//g, "\\").toUpperCase();
    if (startsWithCPrefix(absUpper)) return true;
    if (matchesVolumeGuid(absUpper, opts.cVolumeGuid)) return true;
    if (isLocalUncCShare(absUpper, env)) return true;
  } catch {
    /* ignore */
  }

  // 6. Realpath check (NTFS junctions, symlinks, and Volume GUID mounts)
  if (depth < 3) {
    const rpInput = upperRaw.startsWith("\\??\\") ? `\\\\?\\${normRaw.slice(4)}` : trimmed;
    const real = resolveRealPathBestEffort(rpInput);
    if (real) {
      const realUpper = real.replace(/\//g, "\\").toUpperCase();
      if (startsWithCPrefix(realUpper)) return true;
      if (matchesVolumeGuid(realUpper, opts.cVolumeGuid)) return true;
      if (isLocalUncCShare(realUpper, env)) return true;
    }
  }

  return false;
}

/**
 * Throw if `target` resolves to the C: drive; otherwise return `path.resolve(target)`.
 * Keeps the exact `/refusing to write to C:/i` error message contract.
 */
export function assertNotC(target, label = "path") {
  const raw = String(target ?? "");
  if (isCDrivePath(raw)) {
    throw new Error(`refusing to write to C: drive (${label}): ${raw}`);
  }
  const abs = path.resolve(raw);
  if (isCDrivePath(abs)) {
    throw new Error(`refusing to write to C: drive (${label}): ${abs}`);
  }
  return abs;
}

/**
 * Build an isolated environment object for child processes (Playwright, Electron,
 * Chromium, Node, npm, bun, python/uv/pip, pi-coding-agent, MCP servers) so NO
 * caches, temp files, browser binaries, or profiles ever write to the C: drive.
 *
 * @param {Record<string, string>} dirs - DIRS map from src/config.js
 * @param {string} dataRoot - DATA_ROOT from src/config.js
 * @param {Record<string, string | undefined>} [extraEnv]
 * @param {{ isolateAppData?: boolean, stripElectronRunAsNode?: boolean, baseEnv?: Record<string, string | undefined> }} [options]
 * @returns {Record<string, string>}
 */
export function buildIsolatedChildEnvFromDirs(dirs, dataRoot, extraEnv = {}, options = {}) {
  const isolateAppData = options.isolateAppData !== false;
  const stripElectronRunAsNode = Boolean(options.stripElectronRunAsNode);
  const baseEnv = options.baseEnv || process.env;

  const root = assertNotC(dataRoot, "FUSION_DATA_ROOT");
  const tempDir = assertNotC(dirs.temp || path.join(root, "temp"), "child TEMP");
  const cacheDir = assertNotC(dirs.cache || path.join(root, "cache"), "child cache");
  const dataDir = assertNotC(dirs.data || path.join(root, "data"), "child data");
  const xdgConfig = assertNotC(dirs.xdgConfig || path.join(root, ".config"), "child XDG_CONFIG_HOME");
  const xdgState = assertNotC(dirs.xdgState || path.join(root, ".state"), "child XDG_STATE_HOME");
  const playwrightDir = assertNotC(dirs.playwright || path.join(cacheDir, "playwright"), "child PLAYWRIGHT_BROWSERS_PATH");
  const electronDir = assertNotC(dirs.electron || path.join(cacheDir, "electron"), "child ELECTRON_CACHE");
  const electronBuilderDir = assertNotC(path.join(electronDir, "builder"), "child ELECTRON_BUILDER_CACHE");
  const npmCacheDir = assertNotC(dirs.npmCache || path.join(cacheDir, "npm"), "child npm_config_cache");
  const bunCacheDir = assertNotC(path.join(cacheDir, "bun"), "child BUN_INSTALL_CACHE_DIR");
  const nodeCompileDir = assertNotC(path.join(cacheDir, "node-compile"), "child NODE_COMPILE_CACHE");
  const pipCacheDir = assertNotC(path.join(cacheDir, "pip"), "child PIP_CACHE_DIR");
  const uvCacheDir = assertNotC(path.join(cacheDir, "uv"), "child UV_CACHE_DIR");
  const hfHomeDir = assertNotC(path.join(cacheDir, "huggingface"), "child HF_HOME");
  const appDataDir = assertNotC(dirs.appData || path.join(root, "appdata", "roaming"), "child APPDATA");
  const localAppDataDir = assertNotC(dirs.localAppData || path.join(root, "appdata", "local"), "child LOCALAPPDATA");
  const sharedAgentDir = assertNotC(dirs.sharedAgent || path.join(root, "agents", "_shared"), "child PI_CODING_AGENT_DIR");
  const sessionsDir = assertNotC(dirs.sessions || path.join(root, "sessions"), "child PI_CODING_AGENT_SESSION_DIR");

  for (const d of [
    tempDir,
    cacheDir,
    dataDir,
    xdgConfig,
    xdgState,
    playwrightDir,
    electronDir,
    electronBuilderDir,
    npmCacheDir,
    bunCacheDir,
    nodeCompileDir,
    pipCacheDir,
    uvCacheDir,
    hfHomeDir,
    ...(isolateAppData ? [appDataDir, localAppDataDir] : []),
  ]) {
    try {
      fs.mkdirSync(d, { recursive: true });
    } catch {
      /* caller may run in read-only test stub */
    }
  }

  const out = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) out[k] = String(v);
  }

  // Redirect all known cache, temp, runtime, and package-manager paths off C:
  Object.assign(out, {
    FUSION_DATA_ROOT: root,
    TEMP: tempDir,
    TMP: tempDir,
    TMPDIR: tempDir,
    XDG_CACHE_HOME: cacheDir,
    XDG_DATA_HOME: dataDir,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    PLAYWRIGHT_BROWSERS_PATH: playwrightDir,
    npm_config_cache: npmCacheDir,
    NPM_CONFIG_CACHE: npmCacheDir,
    BUN_INSTALL_CACHE_DIR: bunCacheDir,
    ELECTRON_CACHE: electronDir,
    ELECTRON_BUILDER_CACHE: electronBuilderDir,
    NODE_COMPILE_CACHE: nodeCompileDir,
    PIP_CACHE_DIR: pipCacheDir,
    UV_CACHE_DIR: uvCacheDir,
    HF_HOME: hfHomeDir,
    PI_CODING_AGENT_DIR: sharedAgentDir,
    PI_CODING_AGENT_SESSION_DIR: sessionsDir,
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
  });

  if (isolateAppData) {
    out.APPDATA = appDataDir;
    out.LOCALAPPDATA = localAppDataDir;
  }

  if (stripElectronRunAsNode) {
    delete out.ELECTRON_RUN_AS_NODE;
  }

  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v === undefined || v === null) {
      delete out[k];
    } else {
      out[k] = String(v);
    }
  }

  return out;
}

/**
 * Resolve standard C: user profile directories (AppData\Local, AppData\Roaming, Temp)
 * even when the current process has already redirected TEMP/APPDATA/LOCALAPPDATA to D:.
 */
export function resolveRealCUserRoots(env = process.env) {
  if (process.platform !== "win32") return { userProfile: null, localAppData: null, appData: null, cTemp: null };
  let userProfile = env.USERPROFILE || "";
  if (!/^c:[\\/]/i.test(userProfile)) {
    const home = os.homedir();
    if (/^c:[\\/]/i.test(home)) userProfile = home;
  }
  if (!/^c:[\\/]/i.test(userProfile)) {
    return { userProfile: null, localAppData: null, appData: null, cTemp: null };
  }
  const localAppData = /^c:[\\/]/i.test(String(env.LOCALAPPDATA || ""))
    ? env.LOCALAPPDATA
    : path.join(userProfile, "AppData", "Local");
  const appData = /^c:[\\/]/i.test(String(env.APPDATA || ""))
    ? env.APPDATA
    : path.join(userProfile, "AppData", "Roaming");
  const cTemp = path.join(localAppData, "Temp");
  return { userProfile, localAppData, appData, cTemp };
}

/**
 * Standard vulnerable C: directories susceptible to AgentFusion / Electron / Playwright / tool pollution.
 */
export function getVulnerableCPaths(env = process.env) {
  const { userProfile, localAppData, appData, cTemp } = resolveRealCUserRoots(env);
  if (!userProfile || !localAppData || !appData) return [];
  return [
    path.join(localAppData, "AgentFusion"),
    path.join(localAppData, "agent-fusion"),
    path.join(localAppData, "agentfusion-updater"),
    path.join(localAppData, "electron"),
    path.join(localAppData, "electron-builder"),
    path.join(localAppData, "ms-playwright"),
    path.join(localAppData, "npm-cache"),
    path.join(localAppData, "pip"),
    path.join(localAppData, "uv"),
    path.join(appData, "AgentFusion"),
    path.join(appData, "agent-fusion"),
    path.join(appData, "npm"),
    path.join(appData, "npm-cache"),
    path.join(appData, "pip"),
    path.join(userProfile, ".agent-fusion"),
    path.join(userProfile, ".pi"),
    path.join(userProfile, ".electron"),
    ...(cTemp ? [path.join(cTemp, "fusion-tests"), path.join(cTemp, "agentfusion-portable")] : []),
  ];
}

function walkLimited(dirPath, maxDepth, entriesOut, curDepth = 0) {
  let dirents;
  try {
    dirents = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of dirents) {
    const full = path.join(dirPath, d.name);
    const key = path.resolve(full).toLowerCase();
    if (d.isDirectory()) {
      entriesOut[key] = { path: full, isDir: true, size: 0, mtimeMs: 0 };
      if (curDepth + 1 < maxDepth) {
        walkLimited(full, maxDepth, entriesOut, curDepth + 1);
      }
    } else if (d.isFile()) {
      try {
        const st = fs.statSync(full);
        entriesOut[key] = { path: full, isDir: false, size: st.size, mtimeMs: st.mtimeMs };
      } catch {
        /* ignore transient locked files */
      }
    }
  }
}

/**
 * Capture a lightweight point-in-time filesystem snapshot of vulnerable C: locations
 * (AppData\Local, AppData\Roaming, and C:\Users\<user>\AppData\Local\Temp).
 */
export function captureCDriveSnapshot({ maxTempDepth = 2, env = process.env } = {}) {
  const vulnerable = getVulnerableCPaths(env);
  const { localAppData, appData, cTemp } = resolveRealCUserRoots(env);
  const entries = {};
  const existingDirectories = [];

  for (const p of vulnerable) {
    try {
      if (fs.existsSync(p)) {
        existingDirectories.push(path.resolve(p).toLowerCase());
        if (fs.statSync(p).isDirectory()) {
          walkLimited(p, 2, entries, 0);
        }
      }
    } catch {
      /* ignore inaccessible */
    }
  }

  // Top-level scan of AppData\Local & AppData\Roaming for newly created AgentFusion/Electron/Playwright folders
  for (const rootDir of [localAppData, appData].filter(Boolean)) {
    try {
      const dirents = fs.readdirSync(rootDir, { withFileTypes: true });
      for (const d of dirents) {
        if (/(agentfusion|agent-fusion|fusion-|playwright|electron|pi-agent|pi-coding)/i.test(d.name)) {
          const full = path.join(rootDir, d.name);
          const key = path.resolve(full).toLowerCase();
          if (d.isDirectory()) {
            existingDirectories.push(key);
            walkLimited(full, 2, entries, 0);
          } else {
            try {
              const st = fs.statSync(full);
              entries[key] = { path: full, isDir: false, size: st.size, mtimeMs: st.mtimeMs };
            } catch {
              /* ignore */
            }
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  // Scan C: Temp (limited depth)
  if (cTemp && fs.existsSync(cTemp)) {
    walkLimited(cTemp, maxTempDepth, entries, 0);
  }

  return {
    timestamp: Date.now(),
    monitoredPaths: vulnerable,
    existingDirectories: [...new Set(existingDirectories)],
    entries,
  };
}

export const DEFAULT_C_ATTRIBUTIONS = Object.freeze([
  "agentfusion",
  "agent-fusion",
  "fusion-tests",
  "fusion-test",
  "af-auto-test",
  "af-acc-",
  "af-bot-acc-",
  "af-dm-delta-",
  "af-proj-test-",
  "af-dm-test-",
  "af-http-proj-",
  "af-sync-model-",
  "ms-playwright",
  "playwright-cli",
  "pi-agent",
  "pi-coding-agent",
  "electron",
]);

/**
 * Compute differential delta between pre- and post-execution C: drive snapshots.
 * Flags any attributed new/modified files or newly created vulnerable directories.
 */
export function diffCDriveSnapshots(preSnap, postSnap, { attributions = DEFAULT_C_ATTRIBUTIONS } = {}) {
  const preEntries = preSnap?.entries || {};
  const postEntries = postSnap?.entries || {};
  const preDirs = new Set(preSnap?.existingDirectories || []);
  const postDirs = new Set(postSnap?.existingDirectories || []);

  const newDirectories = [...postDirs].filter((d) => !preDirs.has(d));
  const newFiles = [];
  const modifiedFiles = [];
  let totalBytesWritten = 0;
  const violations = [];

  for (const nd of newDirectories) {
    violations.push(`NEW DIRECTORY ON C: ${nd}`);
  }

  for (const [key, postInfo] of Object.entries(postEntries)) {
    if (postInfo.isDir) continue;
    const isAttributed = attributions.some((kw) => key.includes(String(kw).toLowerCase()));
    if (!isAttributed) continue;

    if (!(key in preEntries)) {
      newFiles.push(postInfo);
      totalBytesWritten += Number(postInfo.size || 0);
      violations.push(`NEW FILE ON C: ${postInfo.path} (${postInfo.size} bytes)`);
    } else {
      const preInfo = preEntries[key];
      if (postInfo.mtimeMs > preInfo.mtimeMs && postInfo.size !== preInfo.size) {
        const delta = Math.max(0, Number(postInfo.size || 0) - Number(preInfo.size || 0));
        modifiedFiles.push({ path: postInfo.path, delta, size: postInfo.size });
        totalBytesWritten += delta;
        violations.push(`MODIFIED FILE ON C: ${postInfo.path} (+${delta} bytes)`);
      }
    }
  }

  return {
    passed: violations.length === 0 && totalBytesWritten === 0,
    totalBytesWritten,
    newFilesCount: newFiles.length,
    modifiedFilesCount: modifiedFiles.length,
    newDirectoriesCount: newDirectories.length,
    newFiles,
    modifiedFiles,
    newDirectories,
    violations,
    monitoredPathsCount: (postSnap?.monitoredPaths || preSnap?.monitoredPaths || []).length,
    preTimestamp: preSnap?.timestamp || null,
    postTimestamp: postSnap?.timestamp || null,
  };
}
