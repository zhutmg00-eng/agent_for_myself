/**
 * Pure-Node.js offline fallback implementations of `grep` and `find`.
 *
 * AgentFusion runs pi-coding-agent with `PI_OFFLINE=1` so the desktop app never
 * phones home to GitHub to download binaries. On Windows machines without `rg`
 * or `fd` installed on PATH, pi's built-in `grep` and `find` fail immediately.
 * This module provides fast, zero-dependency, `.gitignore`-aware equivalents
 * that preserve pi's exact tool schemas, output formatting, and safety bounds.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const DEFAULT_GREP_LIMIT = 100;
const DEFAULT_FIND_LIMIT = 1000;
const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_LINE_CHARS = 500;
const MAX_FILE_BYTES_TO_SCAN = 2 * 1024 * 1024; // skip huge (>2MB) blobs during recursive grep
const ALWAYS_SKIP_DIRS = new Set([".git", "node_modules", ".hg", ".svn"]);

// Expand one layer or nested brace globs like `**/*.{md,pdf,docx,txt}` into plain glob strings.
export function expandBraces(pattern) {
  const str = String(pattern || "");
  const open = str.indexOf("{");
  if (open === -1) return [str];
  let depth = 0;
  let close = -1;
  const parts = [];
  let start = open + 1;
  for (let i = open; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        parts.push(str.slice(start, i));
        close = i;
        break;
      }
    } else if (ch === "," && depth === 1) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  if (close === -1 || parts.length < 2) return [str];
  const prefix = str.slice(0, open);
  const suffix = str.slice(close + 1);
  const out = [];
  for (const part of parts) {
    for (const expanded of expandBraces(prefix + part + suffix)) {
      out.push(expanded);
    }
  }
  return out;
}

/** Convert a single brace-free glob expression into a RegExp matching POSIX relative paths. */
function singleGlobToRegExp(glob, caseInsensitive = process.platform === "win32") {
  let clean = String(glob || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!clean) clean = "**/*";
  const hasSlash = clean.includes("/");
  let rx = hasSlash ? "^" : "(?:^|/)";
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === "*") {
      if (clean[i + 1] === "*") {
        if (clean[i + 2] === "/") {
          rx += "(?:.*/)?";
          i += 2;
        } else {
          rx += ".*";
          i += 1;
        }
      } else {
        rx += "[^/]*";
      }
    } else if (ch === "?") {
      rx += "[^/]";
    } else if (ch === "[") {
      const end = clean.indexOf("]", i + 1);
      if (end > i + 1) {
        let cls = clean.slice(i + 1, end);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        rx += `[${cls}]`;
        i = end;
      } else {
        rx += "\\[";
      }
    } else if (".+^${}()|\\".includes(ch)) {
      rx += "\\" + ch;
    } else {
      rx += ch;
    }
  }
  rx += "$";
  return new RegExp(rx, caseInsensitive ? "i" : "");
}

/** Compile a glob pattern (with brace expansion) into a predicate over POSIX relative paths. */
export function compileGlobMatcher(pattern, caseInsensitive = process.platform === "win32") {
  const raw = String(pattern || "").trim();
  if (!raw || raw === "*" || raw === "**" || raw === "**/*") {
    return () => true;
  }
  const regexes = expandBraces(raw).map((g) => singleGlobToRegExp(g, caseInsensitive));
  return (posixRelPath) => {
    const candidate = String(posixRelPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
    return regexes.some((rx) => rx.test(candidate));
  };
}

/** Parse simple `.gitignore` rules for a directory so recursive search respects ignore files. */
async function readGitignoreRules(dir) {
  try {
    const raw = await fsp.readFile(path.join(dir, ".gitignore"), "utf8");
    const rules = [];
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const negated = line.startsWith("!");
      let body = negated ? line.slice(1).trim() : line;
      if (!body) continue;
      const dirOnly = body.endsWith("/");
      if (dirOnly) body = body.replace(/\/+$/, "");
      const anchored = body.startsWith("/");
      if (anchored) body = body.replace(/^\/+/, "");
      const hasInnerSlash = body.includes("/");
      const pat = anchored || hasInnerSlash ? body : `**/${body}`;
      const match = compileGlobMatcher(pat, process.platform === "win32");
      const matchInside = compileGlobMatcher(`${pat}/**`, process.platform === "win32");
      rules.push({ negated, dirOnly, match, matchInside });
    }
    return rules;
  } catch {
    return [];
  }
}

function isIgnoredByRules(relPosix, isDir, rules) {
  let ignored = false;
  for (const r of rules) {
    if (r.dirOnly && !isDir) {
      if (r.matchInside(relPosix)) ignored = !r.negated;
      continue;
    }
    if (r.match(relPosix) || r.matchInside(relPosix)) {
      ignored = !r.negated;
    }
  }
  return ignored;
}

function isLikelyBinary(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function truncateLineText(line) {
  if (line.length <= MAX_LINE_CHARS) return { text: line, truncated: false };
  return { text: `${line.slice(0, MAX_LINE_CHARS)}... [truncated]`, truncated: true };
}

function truncateOutputByBytes(lines, maxBytes = MAX_OUTPUT_BYTES) {
  const out = [];
  let bytes = 0;
  let truncated = false;
  for (const line of lines) {
    const addBytes = Buffer.byteLength(line, "utf8") + (out.length ? 1 : 0);
    if (bytes + addBytes > maxBytes) {
      truncated = true;
      break;
    }
    out.push(line);
    bytes += addBytes;
  }
  return { content: out.join("\n"), truncated, outputBytes: bytes };
}

function resolveTarget(searchDir, cwd) {
  const raw = String(searchDir || ".").trim();
  const base = cwd ? path.resolve(cwd) : process.cwd();
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw);
}

/**
 * Pure-Node recursive directory walker respecting `.gitignore` and AbortSignal.
 * Yields `{ absPath, relPosix, isDir }` in deterministic alphabetical order.
 */
async function* walkEntries(rootDir, { signal, includeDirs = false } = {}) {
  const rootRules = await readGitignoreRules(rootDir);

  async function* visit(currentDir, relPrefix, inheritedRules) {
    if (signal?.aborted) throw new Error("Operation aborted");
    let entries;
    try {
      entries = await fsp.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    const localRules = relPrefix ? [...inheritedRules, ...(await readGitignoreRules(currentDir))] : inheritedRules;

    for (const entry of entries) {
      if (signal?.aborted) throw new Error("Operation aborted");
      const name = entry.name;
      const isDir = entry.isDirectory();
      if (isDir && ALWAYS_SKIP_DIRS.has(name)) continue;
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      if (localRules.length && isIgnoredByRules(relPosix, isDir, localRules)) continue;

      const absPath = path.join(currentDir, name);
      if (isDir) {
        if (includeDirs) yield { absPath, relPosix: `${relPosix}/`, isDir: true };
        yield* visit(absPath, relPosix, localRules);
      } else if (entry.isFile()) {
        yield { absPath, relPosix, isDir: false };
      }
    }
  }

  yield* visit(rootDir, "", rootRules);
}

/**
 * Pure-Node offline `find` compatible with pi's `find` tool contract.
 */
export async function localFind({ pattern, path: searchDir, limit, cwd, signal } = {}) {
  if (signal?.aborted) throw new Error("Operation aborted");
  const searchPath = resolveTarget(searchDir, cwd);
  let stat;
  try {
    stat = await fsp.stat(searchPath);
  } catch {
    throw new Error(`Path not found: ${searchPath}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Not a directory: ${searchPath}`);
  }

  const effectiveLimit = Math.max(1, Number(limit) || DEFAULT_FIND_LIMIT);
  const matcher = compileGlobMatcher(pattern || "**/*", process.platform === "win32");
  const matches = [];
  let limitReached = false;

  for await (const entry of walkEntries(searchPath, { signal, includeDirs: false })) {
    if (matcher(entry.relPosix)) {
      matches.push(entry.relPosix);
      if (matches.length >= effectiveLimit) {
        limitReached = true;
        break;
      }
    }
  }

  if (matches.length === 0) {
    return {
      content: [{ type: "text", text: "No files found matching pattern" }],
      details: { fallback: "local-node" },
    };
  }

  const truncated = truncateOutputByBytes(matches);
  let output = truncated.content;
  const notices = [];
  const details = { fallback: "local-node" };
  if (limitReached) {
    notices.push(`${effectiveLimit} results limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
    details.resultLimitReached = effectiveLimit;
  }
  if (truncated.truncated) {
    notices.push(`${Math.round(MAX_OUTPUT_BYTES / 1024)}KB limit reached`);
    details.truncated = true;
  }
  if (notices.length) output += `\n\n[${notices.join(". ")}]`;

  return {
    content: [{ type: "text", text: output }],
    details,
  };
}

/**
 * Pure-Node offline `grep` compatible with pi's `grep` tool contract.
 */
export async function localGrep({
  pattern,
  path: searchDir,
  glob,
  ignoreCase = false,
  literal = false,
  context = 0,
  limit,
  cwd,
  signal,
} = {}) {
  if (signal?.aborted) throw new Error("Operation aborted");
  const rawPattern = String(pattern ?? "");
  if (!rawPattern) {
    throw new Error("Search pattern is required");
  }

  const searchPath = resolveTarget(searchDir, cwd);
  let stat;
  try {
    stat = await fsp.stat(searchPath);
  } catch {
    throw new Error(`Path not found: ${searchPath}`);
  }

  let regex = null;
  let literalNeedle = null;
  let regexFallbackNote = "";
  if (literal) {
    literalNeedle = ignoreCase ? rawPattern.toLowerCase() : rawPattern;
  } else {
    try {
      regex = new RegExp(rawPattern, ignoreCase ? "i" : "");
    } catch {
      // Instead of crashing on unescaped regex metacharacters (e.g. "foo("), fall back to literal matching.
      literalNeedle = ignoreCase ? rawPattern.toLowerCase() : rawPattern;
      regexFallbackNote = "Note: pattern was not valid regex; searched as literal text";
    }
  }

  const lineMatches = (line) => {
    if (regex) return regex.test(line);
    return ignoreCase ? line.toLowerCase().includes(literalNeedle) : line.includes(literalNeedle);
  };

  const effectiveLimit = Math.max(1, Number(limit) || DEFAULT_GREP_LIMIT);
  const contextLines = Math.max(0, Math.min(20, Math.trunc(Number(context) || 0)));
  const globMatcher = glob ? compileGlobMatcher(glob, process.platform === "win32") : null;
  const outputLines = [];
  let matchCount = 0;
  let matchLimitReached = false;
  let linesTruncated = false;

  const scanFile = async (absFile, displayPath) => {
    if (signal?.aborted) throw new Error("Operation aborted");
    let fstat;
    try {
      fstat = await fsp.stat(absFile);
    } catch {
      return;
    }
    if (!fstat.isFile() || fstat.size === 0 || fstat.size > MAX_FILE_BYTES_TO_SCAN) return;
    let buf;
    try {
      buf = await fsp.readFile(absFile);
    } catch {
      return;
    }
    if (isLikelyBinary(buf)) return;

    const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
    const matchedIdx = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (lineMatches(lines[i])) {
        matchedIdx.push(i);
        matchCount += 1;
        if (matchCount >= effectiveLimit) {
          matchLimitReached = true;
          break;
        }
      }
    }
    if (!matchedIdx.length) return;

    if (contextLines === 0) {
      for (const idx of matchedIdx) {
        const { text, truncated } = truncateLineText(lines[idx]);
        if (truncated) linesTruncated = true;
        outputLines.push(`${displayPath}:${idx + 1}: ${text}`);
      }
      return;
    }

    const matchSet = new Set(matchedIdx);
    const printed = new Set();
    for (const idx of matchedIdx) {
      const start = Math.max(0, idx - contextLines);
      const end = Math.min(lines.length - 1, idx + contextLines);
      for (let j = start; j <= end; j += 1) {
        if (printed.has(j)) continue;
        printed.add(j);
        const { text, truncated } = truncateLineText(lines[j]);
        if (truncated) linesTruncated = true;
        const sep = matchSet.has(j) ? ":" : "-";
        outputLines.push(`${displayPath}${sep}${j + 1}${sep} ${text}`);
      }
    }
  };

  if (stat.isFile()) {
    const base = path.basename(searchPath);
    if (!globMatcher || globMatcher(base)) {
      await scanFile(searchPath, base);
    }
  } else if (stat.isDirectory()) {
    for await (const entry of walkEntries(searchPath, { signal, includeDirs: false })) {
      if (globMatcher && !globMatcher(entry.relPosix)) continue;
      await scanFile(entry.absPath, entry.relPosix);
      if (matchLimitReached) break;
    }
  }

  if (outputLines.length === 0) {
    const emptyText = regexFallbackNote ? `No matches found (${regexFallbackNote})` : "No matches found";
    return {
      content: [{ type: "text", text: emptyText }],
      details: { fallback: "local-node" },
    };
  }

  const truncated = truncateOutputByBytes(outputLines);
  let output = truncated.content;
  const notices = [];
  const details = { fallback: "local-node" };
  if (regexFallbackNote) notices.push(regexFallbackNote);
  if (matchLimitReached) {
    notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
    details.matchLimitReached = effectiveLimit;
  }
  if (truncated.truncated) {
    notices.push(`${Math.round(MAX_OUTPUT_BYTES / 1024)}KB limit reached`);
    details.truncated = true;
  }
  if (linesTruncated) {
    notices.push(`Some lines truncated to ${MAX_LINE_CHARS} chars. Use read tool to view full lines`);
    details.linesTruncated = true;
  }
  if (notices.length) output += `\n\n[${notices.join(". ")}]`;

  return {
    content: [{ type: "text", text: output }],
    details,
  };
}

/** True when an error from pi's built-in grep/find indicates missing external `rg` or `fd` binary. */
export function isMissingSearchBinaryError(err) {
  const msg = String(err?.message || err || "");
  return /(?:ripgrep|\brg\b|\bfd\b)[^\n]*(?:not available|not found|could not be downloaded|ENOENT)|spawn\s+(?:rg|fd)\s+ENOENT/i.test(msg);
}

/** True when a `grep` error came from invalid regex syntax (safe to retry via literal fallback). */
export function isRegexSyntaxError(err) {
  const msg = String(err?.message || err || "");
  return /regex parse error|unclosed (?:group|character class|bracket)|invalid regex/i.test(msg);
}

/** Helper to safely list directory entries when `read` is accidentally called on a directory. */
export async function listDirectorySummary(absDir, maxEntries = 100) {
  const entries = await fsp.readdir(absDir);
  entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  const shown = [];
  for (const name of entries.slice(0, maxEntries)) {
    let suffix = "";
    try {
      if ((await fsp.stat(path.join(absDir, name))).isDirectory()) suffix = "/";
    } catch {
      /* ignore */
    }
    shown.push(name + suffix);
  }
  const more = entries.length > maxEntries ? `\n... (${entries.length - maxEntries} more entries; use ls with a larger limit)` : "";
  return shown.length ? `${shown.join("\n")}${more}` : "(empty directory)";
}

export function isDirectorySyncSafe(absPath) {
  try {
    return fs.statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}
