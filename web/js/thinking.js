/* thinking.js — Chain-of-thought (CoT) capture & collapsible pill panel.
 *
 * Reasoning models (DeepSeek R1 style) inline their reasoning as
 * `<think>…</think>` (also accepted: `<thinking>`, `<reasoning>`) in the text
 * body. splitThink() separates that from the answer; thinkingPanelHTML()
 * renders it as a light collapsible panel above the message bubble:
 *
 *   - live (streaming, tag still open): expanded, breathing pulse icon,
 *     "正在思考…" + a real-time seconds counter.
 *   - done: auto-collapsed to "已深度思考 (Xs)"; click to review anytime.
 */

import { renderMarkdown } from "./markdown.js";

const KNOWN_TAGS = ["think", "thinking", "reasoning"];

/* Find the earliest `<tag>` at or after `from` in a lowercased string. */
function findOpenTag(lower, from) {
  let best = -1;
  for (const tag of KNOWN_TAGS) {
    const idx = lower.indexOf(`<${tag}>`, from);
    if (idx >= 0 && (best < 0 || idx < best)) best = idx;
  }
  return best;
}

/* A streaming chunk may end mid-tag ("…<thi"). Hold that tail back so a
 * half-received tag never flashes as literal answer text. */
function trailingPartialOpen(text) {
  const m = text.match(/<([a-zA-Z]{1,12})$/);
  if (!m) return -1;
  const cand = m[1].toLowerCase();
  return KNOWN_TAGS.some((t) => t.startsWith(cand) && t.length > cand.length) ? m.index : -1;
}

/**
 * Split reasoning out of a message body.
 * @param {string} raw
 * @returns {{thinking:string, answer:string, live:boolean, hasThink:boolean}}
 *   live=true means an opening tag was never closed (still streaming).
 */
export function splitThink(raw) {
  const text = String(raw ?? "");
  if (!text) return { thinking: "", answer: "", live: false, hasThink: false };
  const lower = text.toLowerCase();
  let thinking = "";
  let answer = "";
  let live = false;
  let i = 0;
  for (;;) {
    const open = findOpenTag(lower, i);
    if (open < 0) {
      const partial = trailingPartialOpen(text.slice(i));
      if (partial >= 0) {
        answer += text.slice(i, i + partial);
        live = true;
        break;
      }
      answer += text.slice(i);
      break;
    }
    answer += text.slice(i, open);
    const gt = lower.indexOf(">", open);
    if (gt < 0) {
      answer += text.slice(open);
      break;
    }
    const tag = lower.slice(open + 1, gt);
    const bodyStart = gt + 1;
    const close = lower.indexOf(`</${tag}>`, bodyStart);
    if (close < 0) {
      thinking += text.slice(bodyStart);
      live = true;
      break;
    }
    thinking += text.slice(bodyStart, close);
    i = close + tag.length + 3;
  }
  thinking = thinking.trim();
  return { thinking, answer: answer.trim(), live, hasThink: Boolean(thinking) || live };
}

/* Cheap predicate for hot paths (no trimming / allocation beyond result). */
export function hasThinkTag(raw) {
  const lower = String(raw ?? "").toLowerCase();
  if (KNOWN_TAGS.some((t) => lower.includes(`<${t}>`))) return true;
  return trailingPartialOpen(String(raw ?? "")) >= 0;
}

/* ------------------------------------------------------------------ panel */

function formatThinkSeconds(ms) {
  const s = Math.max(0, Number(ms) || 0) / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s % 60);
  return `${m}m ${String(rest).padStart(2, "0")}s`;
}

/**
 * Collapsible reasoning pill. `live` panels start expanded with a running
 * timer; finished ones collapse to "已深度思考 (Xs)".
 * @param {{text:string, live?:boolean, ms?:number|null, startAt?:number|null}} opts
 */
export function thinkingPanelHTML(opts = {}) {
  const { text, live = false, ms = null, startAt = null } = opts;
  if (!text || !String(text).trim()) return "";
  const body = renderMarkdown(String(text));
  const secs = ms != null ? formatThinkSeconds(ms) : "";
  if (live) {
    const start = Number(startAt || Date.now());
    return `
    <div class="think-panel is-live" data-think-panel data-think-live-start="${start}">
      <button class="think-head" type="button" aria-expanded="true">
        <span class="think-pulse" aria-hidden="true"><i></i><i></i></span>
        <span class="think-label">正在思考…</span>
        <span class="think-timer">${formatThinkSeconds(Date.now() - start)}</span>
        <span class="think-chevron" aria-hidden="true"><svg viewBox="0 0 20 20"><path d="m6.5 8 3.5 3.5L13.5 8"/></svg></span>
      </button>
      <div class="think-body"><div class="think-inner"><div class="think-content markdown-body">${body}</div></div></div>
    </div>`;
  }
  return `
  <div class="think-panel is-collapsed is-done" data-think-panel${ms != null ? ` data-think-ms="${Math.round(ms)}"` : ""}>
    <button class="think-head" type="button" aria-expanded="false">
      <span class="think-done-ico" aria-hidden="true"><svg viewBox="0 0 20 20"><path d="M10 3.2c.5 3.5 1.9 5 5.4 5.6-3.5.6-4.9 2.1-5.4 5.6-.5-3.5-1.9-5-5.4-5.6 3.5-.6 4.9-2.1 5.4-5.6Z"/></svg></span>
      <span class="think-label">已深度思考${secs ? ` (${secs})` : ""}</span>
      <span class="think-chevron" aria-hidden="true"><svg viewBox="0 0 20 20"><path d="m6.5 8 3.5 3.5L13.5 8"/></svg></span>
    </button>
    <div class="think-body"><div class="think-inner"><div class="think-content markdown-body">${body}</div></div></div>
  </div>`;
}

/* Single lazy ticker keeps every visible live timer honest without per-panel
 * setInterval churn. The interval puts itself to sleep (clearInterval) once
 * nothing on screen needs timing, so idle pages and test runs drain cleanly. */
let tickerId = null;
function ensureTicker() {
  if (tickerId !== null || typeof document === "undefined") return;
  if (typeof document.querySelectorAll !== "function") return;
  if (typeof setInterval !== "function" || typeof clearInterval !== "function") return;
  const tick = () => {
    const panels = document.querySelectorAll("[data-think-live-start]");
    const rows = document.querySelectorAll("[data-live-timer]");
    if (!panels.length && !rows.length) {
      clearInterval(tickerId);
      tickerId = null;
      return;
    }
    for (const panel of panels) {
      const start = Number(panel.dataset.thinkLiveStart || 0);
      if (!start) continue;
      const timer = panel.querySelector(".think-timer");
      if (timer) timer.textContent = formatThinkSeconds(Date.now() - start);
    }
    for (const row of rows) {
      const start = Number(row.dataset.liveTimer || 0);
      if (!start) continue;
      row.textContent = formatThinkSeconds(Date.now() - start);
    }
  };
  tickerId = setInterval(tick, 500);
}

/** Start the global timer tick early (typing rows before any panel mounts). */
export function ensureThinkingTicker() {
  ensureTicker();
}

/**
 * Bind toggle behaviour for all panels inside a scope (message block).
 * Panels marked data-user-toggled="1" survive patch re-renders (see views).
 */
export function bindThinkingPanels(scope) {
  if (!scope || typeof scope.querySelectorAll !== "function") return;
  const panels = scope.querySelectorAll("[data-think-panel]");
  for (const panel of panels) {
    const head = panel.querySelector(".think-head");
    if (!head || head.dataset.thinkBound === "1") continue;
    head.dataset.thinkBound = "1";
    head.addEventListener("click", () => {
      const collapsed = panel.classList.toggle("is-collapsed");
      panel.classList.toggle("is-live", !collapsed && !panel.classList.contains("is-done"));
      head.setAttribute("aria-expanded", collapsed ? "false" : "true");
      panel.dataset.userToggled = "1";
    });
    if (panel.classList.contains("is-live")) ensureTicker();
  }
}

/** Format helper reused by typing rows. */
export { formatThinkSeconds };
