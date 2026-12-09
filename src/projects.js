/**
 * Project & Local Filesystem Workspace helpers.
 *
 * Allows binding specific local directories as AgentFusion "Projects" so that
 * Direct Chats and Group Rooms operate directly inside the user's target
 * codebase with safe directory browsing, tree inspection, and file previews.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DATA_ROOT, assertNotC } from "./config.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  ".idea",
  ".vscode",
]);

const MAX_PREVIEW_BYTES = 160_000;
const MAX_TREE_ENTRIES = 300;

function problem(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function checkedPath(target) {
  try { return assertNotC(target, "project directory"); }
  catch { throw problem("工作区不能保存在 C 盘。请选择其他磁盘上的文件夹。"); }
}

/** Do not silently bind a relative path to the server's working directory. */
export function normalizeProjectPath(rawPath) {
  const text = String(rawPath ?? "").trim();
  if (!text) throw problem("请选择文件夹。");
  const expanded = text.startsWith("~/") || text === "~" ? path.join(os.homedir(), text.slice(1)) : text;
  if (!path.isAbsolute(expanded) || (process.platform === "win32" && !/^(?:[a-z]:|[\\/]{2})/i.test(expanded))) {
    throw problem("请输入完整的文件夹路径。");
  }
  return checkedPath(expanded);
}

export function validateProjectDir(rawPath, { createIfMissing = false, allowRoot = false } = {}) {
  let rootPath = normalizeProjectPath(rawPath);
  if (!allowRoot && path.dirname(rootPath) === rootPath) throw problem("请选择磁盘上的文件夹，而不是整个磁盘。");
  if (!fs.existsSync(rootPath)) {
    if (!createIfMissing) throw problem("找不到这个文件夹，请重新选择。");
    let ancestor = path.dirname(rootPath);
    while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
    const realParent = checkedPath(fs.realpathSync.native(ancestor));
    rootPath = checkedPath(path.join(realParent, path.relative(ancestor, rootPath)));
    fs.mkdirSync(rootPath, { recursive: true });
  }
  if (!fs.statSync(rootPath).isDirectory()) throw problem("所选路径不是文件夹。");
  rootPath = checkedPath(fs.realpathSync.native(rootPath));
  if (!allowRoot && path.dirname(rootPath) === rootPath) throw problem("请选择磁盘上的文件夹，而不是整个磁盘。");
  try { fs.accessSync(rootPath, fs.constants.R_OK | fs.constants.W_OK); }
  catch { throw problem("没有读写这个文件夹的权限，请选择其他位置。", 403); }
  return { root_path: rootPath, default_name: path.basename(rootPath) || rootPath };
}

/** Atomically create one new folder; never reuse or overwrite another workspace. */
export function createWorkspaceDirectory(name, parentPath) {
  const label = String(name ?? "").trim();
  if (!label || label.length > 80 || /[<>:"/\\|?*\x00-\x1f]/u.test(label) || /[. ]$/.test(String(name ?? ""))
    || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(label) || /^\.+$/.test(label)) {
    throw problem("请输入有效的工作区名称，不要包含路径或特殊符号。");
  }
  const parent = parentPath ? validateProjectDir(parentPath, { allowRoot: true }).root_path
    : validateProjectDir(path.join(DATA_ROOT, "workspaces"), { createIfMissing: true }).root_path;
  const target = checkedPath(path.join(parent, label));
  try { fs.mkdirSync(target); }
  catch (err) {
    if (err.code === "EEXIST") throw problem("这里已有同名文件或文件夹。请改名，或选择“打开已有文件夹”。", 409);
    if (err.code === "EACCES" || err.code === "EPERM") throw problem("没有权限在此处新建文件夹。", 403);
    throw err;
  }
  return { root_path: target, default_name: label };
}

/** Pure-fs git branch detection (reads .git/HEAD without spawning git). */
export function detectGitBranch(rootPath) {
  try {
    const headFile = path.join(rootPath, ".git", "HEAD");
    if (!fs.existsSync(headFile)) return null;
    const raw = fs.readFileSync(headFile, "utf8").trim();
    if (raw.startsWith("ref: ")) {
      return raw.replace(/^ref:\s*refs\/heads\//, "").trim() || null;
    }
    return raw ? raw.slice(0, 7) : null;
  } catch {
    return null;
  }
}

/** Guard against path traversal: resolved path must stay inside rootPath. */
export function resolveInsideProject(rootPath, relPath = "") {
  const root = path.resolve(String(rootPath || ""));
  const rel = String(relPath ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  const target = rel ? path.resolve(root, rel) : root;
  const within = (base, candidate) => {
    const diff = path.relative(base, candidate);
    return diff !== ".." && !diff.startsWith(".." + path.sep) && !path.isAbsolute(diff);
  };
  if (!within(root, target) || (fs.existsSync(target) &&
    !within(fs.realpathSync.native(root), fs.realpathSync.native(target)))) {
    throw problem("只能访问当前工作区内的文件。", 403);
  }
  return { root, target, relPath: path.relative(root, target).replace(/\\/g, "/") };
}

/** Browse local directories for the UI folder picker modal (guarded off C:). */
export function browseDirectory(rawPath = "") {
  let target;
  if (!rawPath || !String(rawPath).trim()) {
    target = DATA_ROOT;
  } else {
    const text = String(rawPath).trim();
    const expanded = text.startsWith("~/") || text === "~"
      ? path.join(os.homedir(), text.slice(1))
      : text;
    target = normalizeProjectPath(expanded);
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    const err = new Error(`无法打开目录：${target}`);
    err.status = 400;
    throw err;
  }
  const parent = path.dirname(target);
  const entries = [];
  let dirents = [];
  try {
    dirents = fs.readdirSync(target, { withFileTypes: true });
  } catch (err) {
    const e = new Error(`无权读取目录：${err?.message || target}`);
    e.status = 403;
    throw e;
  }
  for (const d of dirents) {
    if (!d.isDirectory()) continue;
    if (d.name.startsWith(".") && d.name !== ".aistudio") continue;
    const full = path.join(target, d.name);
    let isGit = false;
    try {
      isGit = fs.existsSync(path.join(full, ".git"));
    } catch {
      isGit = false;
    }
    entries.push({
      name: d.name,
      path: full,
      is_dir: true,
      is_git: isGit,
    });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return {
    current: target,
    parent: parent !== target ? parent : null,
    entries: entries.slice(0, 200),
  };
}

/** List directory entries inside a registered project. */
export function listProjectTree(rootPath, subpath = "") {
  const { root, target, relPath } = resolveInsideProject(rootPath, subpath);
  if (!fs.existsSync(target)) {
    const err = new Error(`目录不存在：${relPath || root}`);
    err.status = 404;
    throw err;
  }
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) {
    const err = new Error(`不是目录：${relPath}`);
    err.status = 400;
    throw err;
  }
  const dirents = fs.readdirSync(target, { withFileTypes: true });
  const dirs = [];
  const files = [];
  for (const d of dirents) {
    if (d.isDirectory() && IGNORED_DIRS.has(d.name)) continue;
    const full = path.join(target, d.name);
    const entryRel = path.relative(root, full).replace(/\\/g, "/");
    let size = 0;
    let mtime = null;
    try {
      const st = fs.statSync(full);
      size = st.isDirectory() ? 0 : st.size;
      mtime = st.mtime.toISOString();
    } catch {
      /* ignore stat errors on broken symlinks */
    }
    const item = {
      name: d.name,
      rel_path: entryRel,
      is_dir: d.isDirectory(),
      size,
      mtime,
    };
    if (d.isDirectory()) dirs.push(item);
    else files.push(item);
  }
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  dirs.sort(byName);
  files.sort(byName);

  const combined = [...dirs, ...files];
  const parentSubpath = relPath ? path.posix.dirname(relPath) : null;
  return {
    root_path: root,
    subpath: relPath,
    parent_subpath: parentSubpath === "." ? "" : parentSubpath,
    git_branch: detectGitBranch(root),
    total: combined.length,
    truncated: combined.length > MAX_TREE_ENTRIES,
    entries: combined.slice(0, MAX_TREE_ENTRIES),
  };
}

/** Read a bounded text preview of a file inside a registered project. */
export function readProjectFilePreview(rootPath, relPath) {
  if (!relPath || !String(relPath).trim()) {
    const err = new Error("缺少文件路径");
    err.status = 400;
    throw err;
  }
  const { target, relPath: cleanRel } = resolveInsideProject(rootPath, relPath);
  if (!fs.existsSync(target)) {
    const err = new Error(`文件不存在：${cleanRel}`);
    err.status = 404;
    throw err;
  }
  const st = fs.statSync(target);
  if (!st.isFile()) {
    const err = new Error(`不是文件：${cleanRel}`);
    err.status = 400;
    throw err;
  }
  const fd = fs.openSync(target, "r");
  let buf;
  try {
    const toRead = Math.min(st.size, MAX_PREVIEW_BYTES);
    buf = Buffer.alloc(toRead);
    if (toRead > 0) fs.readSync(fd, buf, 0, toRead, 0);
  } finally {
    fs.closeSync(fd);
  }
  // Detect binary via NUL byte in first 4KB
  const probeLen = Math.min(buf.length, 4096);
  let binary = false;
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) {
      binary = true;
      break;
    }
  }
  return {
    path: cleanRel,
    name: path.basename(target),
    size: st.size,
    mtime: st.mtime.toISOString(),
    truncated: st.size > MAX_PREVIEW_BYTES,
    binary,
    content: binary ? "" : buf.toString("utf8"),
  };
}

export default {
  normalizeProjectPath,
  validateProjectDir,
  detectGitBranch,
  resolveInsideProject,
  browseDirectory,
  listProjectTree,
  readProjectFilePreview,
};
