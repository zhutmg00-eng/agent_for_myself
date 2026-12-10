
import { AsyncLocalStorage } from "node:async_hooks";

export const DESKTOP_FOREGROUND_TOOLS = Object.freeze([
  "computer_focus_window", "computer_click", "computer_drag",
  "computer_type", "computer_hotkey", "computer_scroll",
]);
const names = new Set(DESKTOP_FOREGROUND_TOOLS);
const approval = new AsyncLocalStorage();
export const foregroundReason = "这一步会使用你的桌面鼠标、键盘或前台焦点。仅批准这一次操作，不会开启持续接管。";
export function isDesktopForegroundTool(tool) { return names.has(tool); }

function signature(tool, value) {
  function stable(v) {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])]));
    return v;
  }
  return JSON.stringify([tool, stable(value ?? {})]);
}

export function withDesktopForeground({ id, tool, input, signal }, execute) {
  return approval.run({ id, signature: signature(tool, input), signal }, execute);
}

export function assertDesktopForeground(id, tool, input) {
  const current = approval.getStore();
  if (current && !current.used && !current.signal?.aborted && current.id === id &&
      current.signature === signature(tool, input)) {
    current.used = true;
    return;
  }
  throw new Error("未取得本次桌面接管许可。可以使用后台办公工具，或由你批准这一次鼠标、键盘或前台操作。");
}

export function makeForegroundGrants({ now = Date.now, maxAgeMs = 8_000 } = {}) {
  const grants = new Map();
  return {
    grant(id, tool, input, signal) {
      if (!id || !isDesktopForegroundTool(tool) || signal?.aborted) return false;
      for (const [key, entry] of grants) {
        if (entry.expires < now() || entry.signal?.aborted) grants.delete(key);
      }
      if (grants.has(id) || grants.size >= 64) return false;
      grants.set(id, { signature: signature(tool, input), expires: now() + maxAgeMs, signal });
      return true;
    },
    consume(id, tool, input, signal) {
      const entry = grants.get(id);
      grants.delete(id);
      return Boolean(entry && entry.expires >= now() && !signal?.aborted && !entry.signal?.aborted &&
        entry.signature === signature(tool, input));
    },
  };
}
