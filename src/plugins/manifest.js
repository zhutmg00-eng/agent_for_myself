/**
 * Plugin Manifest Schema & Strict Validation (`fusion-plugin.json` / `plugin.json`).
 *
 * Supported manifest fields:
 *   - id:          string (required, lowercase identifier `/^[a-z0-9][a-z0-9._-]{0,63}$/`)
 *   - name:        string (required)
 *   - version:     string (required, semver-compatible e.g. "1.0.0")
 *   - description: string (optional, default "")
 *   - enabled:     boolean (optional, default true)
 *   - entry:       string (optional relative ESM path inside pluginDir; required if no mcpServers/skillsDir)
 *   - tools:       string[] | object[] (optional declared custom tools)
 *   - hooks:       string[] (optional subset of PLUGIN_HOOK_EVENTS)
 *   - mcpServers:  Record<string, object> (optional bundled MCP server definitions)
 *   - skillsDir:   string (optional relative path to skill folder inside pluginDir)
 *   - permissions: string[] (optional subset of PLUGIN_PERMISSIONS)
 */
import fs from "node:fs";
import path from "node:path";

export const MANIFEST_FILENAMES = Object.freeze(["fusion-plugin.json", "plugin.json"]);

export const PLUGIN_PERMISSIONS = Object.freeze(["fs", "network", "shell", "mcp", "browser"]);

export const PLUGIN_HOOK_EVENTS = Object.freeze([
  "before_tool_call",
  "after_tool_call",
  "on_turn_start",
  "on_turn_end",
  "on_message",
]);

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PERMISSION_SET = new Set(PLUGIN_PERMISSIONS);
const HOOK_EVENT_SET = new Set(PLUGIN_HOOK_EVENTS);

/**
 * Safely resolve a relative path strictly inside `pluginDir` (prevents `..` traversal).
 * Returns `{ ok: true, absPath }` or `{ ok: false, error }`.
 */
export function resolveInsidePluginDir(pluginDir, relPath, fieldName = "path") {
  const raw = String(relPath ?? "").trim();
  if (!raw) return { ok: false, error: `${fieldName} cannot be empty` };
  if (path.isAbsolute(raw)) {
    return { ok: false, error: `${fieldName} must be a relative path inside the plugin directory` };
  }
  const root = path.resolve(pluginDir);
  const resolved = path.resolve(root, raw);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, error: `${fieldName} escapes plugin directory: ${raw}` };
  }
  return { ok: true, absPath: resolved };
}

/**
 * Strictly validate a raw plugin manifest object.
 * @param {any} raw
 * @param {{ pluginDir?: string }} [opts]
 * @returns {{ ok: boolean, manifest: object|null, errors: string[] }}
 */
export function validateManifest(raw, { pluginDir = null } = {}) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, manifest: null, errors: ["Manifest must be a JSON object"] };
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id || !ID_RE.test(id)) {
    errors.push(`Invalid "id": must match ${ID_RE} (got ${JSON.stringify(raw.id)})`);
  }

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) {
    errors.push('Missing or empty required string field "name"');
  }

  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!version || !SEMVER_RE.test(version)) {
    errors.push(`Invalid "version": expected semver string like "1.0.0" (got ${JSON.stringify(raw.version)})`);
  }

  if (raw.description !== undefined && typeof raw.description !== "string") {
    errors.push('"description" must be a string');
  }
  const description = typeof raw.description === "string" ? raw.description.trim() : "";

  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    errors.push('"enabled" must be a boolean');
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled;

  // entry
  let entry = null;
  if (raw.entry !== undefined && raw.entry !== null && raw.entry !== "") {
    if (typeof raw.entry !== "string") {
      errors.push('"entry" must be a relative file path string');
    } else {
      entry = raw.entry.trim();
      if (pluginDir) {
        const check = resolveInsidePluginDir(pluginDir, entry, "entry");
        if (!check.ok) errors.push(check.error);
      } else if (path.isAbsolute(entry) || entry.split(/[\\/]/).includes("..")) {
        errors.push('"entry" must stay inside plugin directory');
      }
    }
  }

  // permissions
  const permissions = [];
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions)) {
      errors.push('"permissions" must be an array of permission names');
    } else {
      const seen = new Set();
      for (const perm of raw.permissions) {
        if (typeof perm !== "string" || !PERMISSION_SET.has(perm)) {
          errors.push(`Unknown permission "${String(perm)}" (allowed: ${PLUGIN_PERMISSIONS.join(", ")})`);
        } else if (!seen.has(perm)) {
          seen.add(perm);
          permissions.push(perm);
        }
      }
    }
  }
  permissions.sort();

  // hooks
  const hooks = [];
  if (raw.hooks !== undefined) {
    if (!Array.isArray(raw.hooks)) {
      errors.push('"hooks" must be an array of hook event names');
    } else {
      const seen = new Set();
      for (const ev of raw.hooks) {
        if (typeof ev !== "string" || !HOOK_EVENT_SET.has(ev)) {
          errors.push(`Unknown hook event "${String(ev)}" (allowed: ${PLUGIN_HOOK_EVENTS.join(", ")})`);
        } else if (!seen.has(ev)) {
          seen.add(ev);
          hooks.push(ev);
        }
      }
    }
  }

  // tools (declarative metadata list)
  const tools = [];
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) {
      errors.push('"tools" must be an array');
    } else {
      for (const t of raw.tools) {
        if (typeof t === "string" && t.trim()) {
          tools.push(t.trim());
        } else if (t && typeof t === "object" && typeof t.name === "string" && t.name.trim()) {
          tools.push({ name: t.name.trim(), description: typeof t.description === "string" ? t.description : "" });
        } else {
          errors.push("Each item in \"tools\" must be a non-empty string or { name } object");
        }
      }
    }
  }

  // mcpServers
  let mcpServers = {};
  if (raw.mcpServers !== undefined) {
    if (!raw.mcpServers || typeof raw.mcpServers !== "object" || Array.isArray(raw.mcpServers)) {
      errors.push('"mcpServers" must be a map of serverName -> serverConfig');
    } else {
      for (const [srvName, srvCfg] of Object.entries(raw.mcpServers)) {
        if (!srvName.trim() || !srvCfg || typeof srvCfg !== "object" || Array.isArray(srvCfg)) {
          errors.push(`Invalid mcpServers entry "${srvName}"`);
          continue;
        }
        if (!srvCfg.command && !srvCfg.url) {
          errors.push(`mcpServers["${srvName}"] must define either "command" (stdio) or "url" (http)`);
        }
      }
      mcpServers = { ...raw.mcpServers };
    }
  }

  // skillsDir
  let skillsDir = null;
  if (raw.skillsDir !== undefined && raw.skillsDir !== null && raw.skillsDir !== "") {
    if (typeof raw.skillsDir !== "string") {
      errors.push('"skillsDir" must be a relative directory path string');
    } else {
      skillsDir = raw.skillsDir.trim();
      if (pluginDir) {
        const check = resolveInsidePluginDir(pluginDir, skillsDir, "skillsDir");
        if (!check.ok) errors.push(check.error);
      } else if (path.isAbsolute(skillsDir) || skillsDir.split(/[\\/]/).includes("..")) {
        errors.push('"skillsDir" must stay inside plugin directory');
      }
    }
  }

  if (!entry && Object.keys(mcpServers).length === 0 && !skillsDir) {
    errors.push('Manifest must specify at least one of "entry", "mcpServers", or "skillsDir"');
  }

  if (errors.length > 0) {
    return { ok: false, manifest: null, errors };
  }

  return {
    ok: true,
    manifest: {
      id,
      name,
      version,
      description,
      enabled,
      entry,
      tools,
      hooks,
      mcpServers,
      skillsDir,
      permissions,
    },
    errors: [],
  };
}

/**
 * Find and parse `fusion-plugin.json` or `plugin.json` inside `pluginDir`.
 */
export function readManifestFromDir(pluginDir) {
  const dir = path.resolve(String(pluginDir || ""));
  let manifestPath = null;
  for (const filename of MANIFEST_FILENAMES) {
    const candidate = path.join(dir, filename);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      manifestPath = candidate;
      break;
    }
  }
  if (!manifestPath) {
    return {
      ok: false,
      manifest: null,
      manifestPath: null,
      errors: [`No ${MANIFEST_FILENAMES.join(" or ")} found in ${dir}`],
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      manifest: null,
      manifestPath,
      errors: [`Failed to parse ${path.basename(manifestPath)}: ${err?.message || err}`],
    };
  }

  const res = validateManifest(parsed, { pluginDir: dir });
  return { ...res, manifestPath };
}

export default {
  MANIFEST_FILENAMES,
  PLUGIN_PERMISSIONS,
  PLUGIN_HOOK_EVENTS,
  resolveInsidePluginDir,
  validateManifest,
  readManifestFromDir,
};
