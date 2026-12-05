import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DIRS, assertNotC, TOOL_OUTPUT_CLAMP } from "../config.js";

/** DeepSeek Harness (`dsh-compaction-tool-result-pruner`) defaults for Tier-0 spooling. */
export const TIER0_SPOOL_DEFAULTS = Object.freeze({
  thresholdChars: 8192,
  headChars: 4096,
  tailChars: 1024,
});

function estimateCharsTokens(text) {
  const s = typeof text === "string" ? text : String(text ?? "");
  if (!s) return 0;
  return Math.max(1, Math.ceil(s.length / 4));
}

function sliceHeadTail(text, headBudget, tailBudget) {
  let headSlice = text.slice(0, headBudget);
  const lastNlHead = headSlice.lastIndexOf("\n");
  if (lastNlHead > headBudget * 0.7) {
    headSlice = headSlice.slice(0, lastNlHead);
  }

  let tailSlice = tailBudget > 0 ? text.slice(Math.max(headSlice.length, text.length - tailBudget)) : "";
  const firstNlTail = tailSlice.indexOf("\n");
  if (firstNlTail !== -1 && firstNlTail < tailBudget * 0.3) {
    tailSlice = tailSlice.slice(firstNlTail + 1);
  }

  return { headSlice, tailSlice };
}

function writeSpillFile(text, { toolName = "tool", toolCallId = null, spillDir = null, maxFiles = 50 } = {}) {
  const tempDir = spillDir ? path.resolve(spillDir) : path.join(DIRS.temp, "tool_outputs");
  assertNotC(tempDir, "tool outputs dir");
  fs.mkdirSync(tempDir, { recursive: true });

  const safeName = String(toolName || "tool").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "tool";
  const safeCallId = toolCallId ? String(toolCallId).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) : "";
  // Deterministic content-addressed filename: identical tool outputs always map to the same path
  // so KV-cache prefixes and replay stubs remain byte-identical across turns.
  const digest = crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
  const fileName = safeCallId ? `${safeName}_${safeCallId}_${digest}.log` : `${safeName}_${digest}.log`;
  const spillPath = path.join(tempDir, fileName);
  assertNotC(spillPath, "tool output spill file");
  if (!fs.existsSync(spillPath)) {
    fs.writeFileSync(spillPath, text, "utf8");
  }

  try {
    pruneSpillFiles({ maxFiles, spillDir: tempDir });
  } catch {
    /* prune is best-effort */
  }
  return spillPath;
}

/**
 * Proactively clamp large tool output strings using head + tail preservation
 * and persist full raw output to spillover storage.
 *
 * @param {string} rawText
 * @param {{
 *   maxChars?: number,
 *   headChars?: number,
 *   tailChars?: number,
 *   toolName?: string,
 *   toolCallId?: string,
 *   fileSpace?: object,
 *   roomId?: string,
 *   spillDir?: string,
 *   format?: "legacy"|"persisted-output",
 * }} options
 */
export function clampToolOutput(rawText, options = {}) {
  const text = typeof rawText === "string" ? rawText : String(rawText ?? "");
  const maxChars = options.maxChars ?? TOOL_OUTPUT_CLAMP.maxChars;
  const originalChars = text.length;

  if (originalChars <= maxChars) {
    return {
      clamped: false,
      text,
      originalChars,
      truncatedChars: 0,
      originalLines: text.split("\n").length,
      truncatedLines: 0,
      spillPath: null,
      fileId: null,
    };
  }

  const headBudget = options.headChars ?? TOOL_OUTPUT_CLAMP.headChars;
  const tailBudget = options.tailChars ?? TOOL_OUTPUT_CLAMP.tailChars;
  const lines = text.split("\n");
  const totalLines = lines.length;

  const { headSlice, tailSlice } = sliceHeadTail(text, headBudget, tailBudget);
  const preservedChars = headSlice.length + tailSlice.length;
  const truncatedChars = Math.max(0, originalChars - preservedChars);
  const headLines = headSlice ? headSlice.split("\n").length : 0;
  const tailLines = tailSlice ? tailSlice.split("\n").length : 0;
  const truncatedLines = Math.max(0, totalLines - headLines - tailLines);

  // Write full raw output to DIRS.temp/tool_outputs (assertNotC enforced)
  let spillPath = null;
  let fileId = null;
  try {
    spillPath = writeSpillFile(text, {
      toolName: options.toolName,
      toolCallId: options.toolCallId,
      spillDir: options.spillDir,
    });
  } catch {
    /* temp write is best-effort */
  }

  // If room fileSpace is available, optionally save or index
  if (options.fileSpace?.save && options.roomId) {
    try {
      const rec = options.fileSpace.save({
        name: `tool_outputs/${path.basename(spillPath || "output.log")}`,
        content: text,
        description: `工具 ${options.toolName || ""} 原始输出（共 ${originalChars} 字符）`,
        actor: "system",
      });
      if (rec?.file_id) fileId = rec.file_id;
    } catch {
      /* room file save is best effort */
    }
  }

  let clampedText;
  if (options.format === "persisted-output") {
    const fileRef = fileId
      ? `file_id=${fileId} | path=${spillPath || "unavailable"}`
      : `path=${spillPath || "unavailable"}`;
    const toolLabel = options.toolName ? ` tool="${options.toolName}"` : "";
    clampedText = [
      `<persisted-output${toolLabel} original_chars="${originalChars}" truncated_chars="${truncatedChars}" truncated_lines="${truncatedLines}">`,
      `Output too large (${originalChars} chars, ${totalLines} lines). Full output saved to: ${fileRef}`,
      "",
      `Preview head (${headSlice.length} chars):`,
      headSlice,
      "",
      `... [omitted ${truncatedChars} chars / ${truncatedLines} lines] ...`,
      "",
      `Preview tail (${tailSlice.length} chars):`,
      tailSlice,
      "</persisted-output>",
    ].join("\n");
  } else {
    const pointerMsg = fileId
      ? `完整输出已存入群文件 (file_id: ${fileId})，可用 room_file_read 读取。本地镜像: ${spillPath || "无"}`
      : `完整原始输出已存入文件: ${spillPath || "（写入失败）"}，可按需读取。`;

    const notice = `\n\n[... 工具输出超出阈值，已截断 ${truncatedChars.toLocaleString()} 字符 (${truncatedLines.toLocaleString()} 行) ... ${pointerMsg}]\n\n`;
    clampedText = `${headSlice}${notice}${tailSlice}`;
  }

  return {
    clamped: true,
    text: clampedText,
    originalChars,
    truncatedChars,
    originalLines: totalLines,
    truncatedLines,
    spillPath,
    fileId,
  };
}

/**
 * Tier-0 Append-Time Spooling (`dsh-compaction-tool-result-pruner` + Claude Code KL6).
 *
 * Runs BEFORE a new tool output enters conversation history so large outputs (>8192 chars)
 * are spooled once to a non-C: file and stored as a deterministic `<persisted-output>`
 * head (4096) + tail (1024) preview stub. Because it happens on initial append, history
 * never needs retroactive mutation that would bust the KV prefix cache!
 *
 * @param {string} rawText
 * @param {{
 *   thresholdChars?: number,
 *   headChars?: number,
 *   tailChars?: number,
 *   toolName?: string,
 *   toolCallId?: string,
 *   fileSpace?: object,
 *   roomId?: string,
 *   spillDir?: string,
 * }} [options]
 */
export function spoolToolOutput(rawText, options = {}) {
  const thresholdChars = Math.max(
    512,
    Number(options.thresholdChars ?? process.env.FUSION_SPOOL_THRESHOLD_CHARS ?? TIER0_SPOOL_DEFAULTS.thresholdChars),
  );
  const headChars = Math.max(
    256,
    Number(options.headChars ?? process.env.FUSION_SPOOL_HEAD_CHARS ?? TIER0_SPOOL_DEFAULTS.headChars),
  );
  const tailChars = Math.max(
    128,
    Number(options.tailChars ?? process.env.FUSION_SPOOL_TAIL_CHARS ?? TIER0_SPOOL_DEFAULTS.tailChars),
  );
  return clampToolOutput(rawText, {
    ...options,
    maxChars: thresholdChars,
    headChars,
    tailChars,
    format: "persisted-output",
  });
}

function messageTextOf(msg) {
  if (!msg || typeof msg !== "object") return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((blk) => {
        if (typeof blk === "string") return blk;
        if (blk && typeof blk === "object") {
          if (typeof blk.text === "string") return blk.text;
          if (typeof blk.content === "string") return blk.content;
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function estimateMessageTokens(msg) {
  if (!msg || typeof msg !== "object") return 0;
  let total = 4 + estimateCharsTokens(messageTextOf(msg));
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content) {
    total += estimateCharsTokens(msg.reasoning_content);
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      total += estimateCharsTokens(JSON.stringify(tc));
    }
  }
  return total;
}

function isToolResultMessage(msg) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.role === "tool" || msg.role === "toolResult") return true;
  if (msg.role === "user" && Array.isArray(msg.content)) {
    return msg.content.some((b) => b && typeof b === "object" && b.type === "tool_result");
  }
  return false;
}

function replaceMessageText(msg, nextText) {
  if (typeof msg.content === "string") {
    return { ...msg, content: nextText };
  }
  if (Array.isArray(msg.content)) {
    let replaced = false;
    const nextContent = msg.content.map((blk) => {
      if (replaced || !blk || typeof blk !== "object") return blk;
      if (blk.type === "tool_result" && typeof blk.content === "string") {
        replaced = true;
        return { ...blk, content: nextText };
      }
      if (blk.type === "text" && typeof blk.text === "string") {
        replaced = true;
        return { ...blk, text: nextText };
      }
      return blk;
    });
    return { ...msg, content: nextContent };
  }
  return { ...msg, content: nextText };
}

/**
 * Tier-1 Hysteresis-Gated Tool-Result Pruner (Hermes `context_compressor_prune.py`
 * + DSH `tool-result-pruner` model).
 *
 * Rewriting historical tool results invalidates the KV prefix cache from the first
 * modified message onward. To keep the cache hot during normal tool loops, pruning is
 * strictly gated by:
 *   1. High-water token trigger (`highWaterTokens`)
 *   2. Regrowth runway (`nextRearmTokens = afterTokens + max(reclaimed, runwayTokens)`)
 *   3. Turn cooldown (`cooldownTurns` turns between rewrites)
 *   4. Minimum reclaim threshold (`minReclaimTokens`)
 *
 * When skipped, returns the EXACT input `messages` array reference (`pruned: false`)
 * so callers know zero cache-breaking mutation occurred.
 */
export class HysteresisToolResultPruner {
  /**
   * @param {{
   *   highWaterTokens?: number,
   *   minReclaimTokens?: number,
   *   runwayTokens?: number,
   *   cooldownTurns?: number,
   *   protectTailMessages?: number,
   *   minPruneChars?: number,
   *   headChars?: number,
   *   tailChars?: number,
   * }} [options]
   */
  constructor(options = {}) {
    this.highWaterTokens = Math.max(1000, Number(options.highWaterTokens ?? 48_000));
    this.minReclaimTokens = Math.max(100, Number(options.minReclaimTokens ?? 4_000));
    this.runwayTokens = Math.max(500, Number(options.runwayTokens ?? 12_000));
    this.cooldownTurns = Math.max(0, Number(options.cooldownTurns ?? 4));
    this.protectTailMessages = Math.max(2, Number(options.protectTailMessages ?? 6));
    this.minPruneChars = Math.max(256, Number(options.minPruneChars ?? 2048));
    this.headChars = Math.max(128, Number(options.headChars ?? 512));
    this.tailChars = Math.max(64, Number(options.tailChars ?? 256));

    this.nextRearmTokens = this.highWaterTokens;
    this.lastPruneTurn = -Infinity;
    this.pruneCount = 0;
    this.totalReclaimedTokens = 0;
  }

  estimateTokens(messages) {
    if (!Array.isArray(messages)) return 0;
    return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  }

  /**
   * Evaluate and optionally prune older non-tail tool results.
   * @param {object[]} messages
   * @param {{ currentTokens?: number|null, turnIndex?: number, force?: boolean }} [opts]
   */
  prune(messages, opts = {}) {
    if (!Array.isArray(messages) || messages.length === 0) {
      return {
        pruned: false,
        reason: "empty",
        messages,
        reclaimedTokens: 0,
        prunedCount: 0,
        dedupedCount: 0,
        nextRearmTokens: this.nextRearmTokens,
      };
    }

    const turnIndex = Number.isFinite(opts.turnIndex) ? Number(opts.turnIndex) : this.lastPruneTurn + this.cooldownTurns + 1;
    const force = Boolean(opts.force);
    const bodyTokens = this.estimateTokens(messages);
    const effectiveTokens = Number.isFinite(opts.currentTokens) && opts.currentTokens > 0
      ? Math.max(bodyTokens, Number(opts.currentTokens))
      : bodyTokens;

    if (!force) {
      if (effectiveTokens < this.highWaterTokens) {
        return {
          pruned: false,
          reason: "below_high_water",
          messages,
          reclaimedTokens: 0,
          prunedCount: 0,
          dedupedCount: 0,
          nextRearmTokens: this.nextRearmTokens,
        };
      }
      if (turnIndex - this.lastPruneTurn < this.cooldownTurns) {
        return {
          pruned: false,
          reason: "cooldown_active",
          messages,
          reclaimedTokens: 0,
          prunedCount: 0,
          dedupedCount: 0,
          nextRearmTokens: this.nextRearmTokens,
        };
      }
      if (bodyTokens < this.nextRearmTokens && effectiveTokens < this.highWaterTokens * 1.25) {
        return {
          pruned: false,
          reason: "runway_hysteresis",
          messages,
          reclaimedTokens: 0,
          prunedCount: 0,
          dedupedCount: 0,
          nextRearmTokens: this.nextRearmTokens,
        };
      }
    }

    const protectStart = Math.max(1, messages.length - this.protectTailMessages);
    if (protectStart <= 1) {
      return {
        pruned: false,
        reason: "tail_only",
        messages,
        reclaimedTokens: 0,
        prunedCount: 0,
        dedupedCount: 0,
        nextRearmTokens: this.nextRearmTokens,
      };
    }

    const candidate = messages.slice();
    let dedupedCount = 0;
    let prunedCount = 0;

    // Pass 1 (lossless): Deduplicate byte-identical tool results — keep newest copy,
    // replace older exact duplicates with a compact deterministic back-reference.
    const latestHashIndex = new Map();
    for (let i = candidate.length - 1; i >= 0; i -= 1) {
      const msg = candidate[i];
      if (!isToolResultMessage(msg)) continue;
      const body = messageTextOf(msg);
      if (body.length < 512) continue;
      const h = crypto.createHash("sha256").update(body, "utf8").digest("hex").slice(0, 16);
      if (!latestHashIndex.has(h)) {
        latestHashIndex.set(h, i);
      } else if (i < protectStart) {
        const newerIdx = latestHashIndex.get(h);
        const ref = `[Pruned duplicate tool output (${body.length} chars, sha256:${h}) — identical copy retained at message #${newerIdx}]`;
        candidate[i] = replaceMessageText(msg, ref);
        dedupedCount += 1;
      }
    }

    // Pass 2: Collapse oversized non-tail tool results (> minPruneChars) to deterministic head+tail stub.
    for (let i = 0; i < protectStart; i += 1) {
      const msg = candidate[i];
      if (!isToolResultMessage(msg)) continue;
      const body = messageTextOf(msg);
      if (body.length <= this.minPruneChars) continue;
      if (body.startsWith("[Pruned duplicate tool output") || body.startsWith("<pruned-tool-result")) continue;

      const { headSlice, tailSlice } = sliceHeadTail(body, this.headChars, this.tailChars);
      const omitted = Math.max(0, body.length - headSlice.length - tailSlice.length);
      const stub = [
        `<pruned-tool-result original_chars="${body.length}" omitted_chars="${omitted}">`,
        headSlice,
        `... [pruned ${omitted} chars from older tool output to preserve context budget] ...`,
        tailSlice,
        "</pruned-tool-result>",
      ].join("\n");
      candidate[i] = replaceMessageText(msg, stub);
      prunedCount += 1;
    }

    if (dedupedCount === 0 && prunedCount === 0) {
      return {
        pruned: false,
        reason: "nothing_eligible",
        messages,
        reclaimedTokens: 0,
        prunedCount: 0,
        dedupedCount: 0,
        nextRearmTokens: this.nextRearmTokens,
      };
    }

    const afterTokens = this.estimateTokens(candidate);
    const reclaimedTokens = Math.max(0, bodyTokens - afterTokens);
    if (!force && reclaimedTokens < this.minReclaimTokens) {
      return {
        pruned: false,
        reason: "reclaim_below_minimum",
        messages,
        reclaimedTokens,
        prunedCount: 0,
        dedupedCount: 0,
        nextRearmTokens: this.nextRearmTokens,
      };
    }

    // Commit: advance hysteresis runway & cooldown so cache stays hot for subsequent turns.
    const runway = Math.max(reclaimedTokens, this.runwayTokens, this.minReclaimTokens);
    this.nextRearmTokens = afterTokens + runway;
    this.lastPruneTurn = turnIndex;
    this.pruneCount += 1;
    this.totalReclaimedTokens += reclaimedTokens;

    return {
      pruned: true,
      reason: "pruned",
      messages: candidate,
      reclaimedTokens,
      prunedCount,
      dedupedCount,
      nextRearmTokens: this.nextRearmTokens,
    };
  }
}

/**
 * Prune oldest spillover tool output logs to maintain bounded storage.
 * @param {{ maxFiles?: number, maxAgeMs?: number, maxTotalBytes?: number, spillDir?: string }} [options]
 * @returns {number} Count of pruned files
 */
export function pruneSpillFiles({
  maxFiles = 50,
  maxAgeMs = 24 * 3600 * 1000,
  maxTotalBytes = 50 * 1024 * 1024,
  spillDir = null,
} = {}) {
  try {
    const tempDir = spillDir ? path.resolve(spillDir) : path.join(DIRS.temp, "tool_outputs");
    assertNotC(tempDir, "tool outputs dir");
    if (!fs.existsSync(tempDir)) return 0;

    const entries = fs.readdirSync(tempDir)
      .filter((name) => name.endsWith(".log"))
      .map((name) => {
        const fullPath = path.join(tempDir, name);
        try {
          const stat = fs.statSync(fullPath);
          return { fullPath, mtimeMs: stat.mtimeMs, size: stat.size };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.mtimeMs - b.mtimeMs); // oldest first

    let pruned = 0;
    const now = Date.now();
    let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);

    for (const entry of entries) {
      const expired = maxAgeMs != null && (now - entry.mtimeMs > maxAgeMs);
      const exceedsCount = maxFiles != null && (entries.length - pruned > maxFiles);
      const exceedsSize = maxTotalBytes != null && (totalBytes > maxTotalBytes);

      if (expired || exceedsCount || exceedsSize) {
        try {
          assertNotC(entry.fullPath, "prune spill file");
          fs.unlinkSync(entry.fullPath);
          pruned += 1;
          totalBytes -= entry.size;
        } catch {
          /* best effort */
        }
      }
    }
    return pruned;
  } catch {
    return 0;
  }
}
