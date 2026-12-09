// The room tool requests a pi effort level, not a guarantee about provider internals.
export const TASK_THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const EFFORT_LABELS_ZH = Object.freeze({
  off: "关闭",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最高",
});

export function validateTaskEffort(level) {
  if (level !== undefined && !TASK_THINKING_LEVELS.includes(level)) {
    throw new Error("thinking_level 必须是 " + TASK_THINKING_LEVELS.join(" / "));
  }
  return level;
}

export function formatUnsupportedEffortError(effort, session) {
  const status = effort?.details?.status;
  if (status === "limited") {
    const supported = (session?.getAvailableThinkingLevels?.() || [])
      .filter((lvl) => TASK_THINKING_LEVELS.includes(lvl))
      .map((lvl) => EFFORT_LABELS_ZH[lvl] || lvl);
    if (supported.length) {
      return `当前模型不支持所选思考强度（支持：${supported.join(" / ")}）。请选择支持的档位或「默认」。`;
    }
  }
  return "当前模型不支持所选思考强度（当前模型或接口不支持按轮调整）。请选择「默认」发送，或切换支持思考强度的模型。";
}

// Called only inside BotRunner's serialized turn. Never change user/model defaults.
export function scopeTaskEffort(session, requested) {
  validateTaskEffort(requested);
  if (requested === undefined) return null;
  const previous = session.thinkingLevel;
  const model = session.model;
  if (requested === "off" && !model?.reasoning) return { details: { requested, session_level: "off", status: "configured" }, restore() {} };
  const supported = session.getAvailableThinkingLevels?.() || [];
  const unavailable = { details: {requested, status:"unavailable"}, restore() {} };
  if (!model?.reasoning || typeof session.setThinkingLevel !== "function" ||
      !TASK_THINKING_LEVELS.includes(previous) || !supported.length ||
      (model.api === "openai-completions" && model.compat?.supportsReasoningEffort === false)) return unavailable;
  // Don't silently spend more than the owner requested on a sparse catalog.
  const level = TASK_THINKING_LEVELS.slice(0, TASK_THINKING_LEVELS.indexOf(requested) + 1)
    .reverse().find(candidate => supported.includes(candidate));
  if (!level) return unavailable;
  const changed = level !== previous;
  const restore = () => { if (changed) session.setThinkingLevel(previous, {persist:false}); };
  if (changed) {
    try { session.setThinkingLevel(level, {persist:false}); }
    catch (err) { restore(); throw err; }
  }
  return {details:{requested, session_level:session.thinkingLevel,
    status:session.thinkingLevel === requested ? "configured" : "limited"}, restore};
}
