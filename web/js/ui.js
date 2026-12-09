/* Shared UI primitives: cohesive 1.5px SVG icons, toast, modal, formatting. Zero emojis. */

export const ICONS = {
  search: `<svg viewBox="0 0 20 20"><circle cx="8.8" cy="8.8" r="4.7"/><path d="m12.4 12.4 3.3 3.3"/></svg>`,
  plus: `<svg viewBox="0 0 20 20"><path d="M10 4.4v11.2M4.4 10h11.2"/></svg>`,
  close: `<svg viewBox="0 0 20 20"><path d="m5 5 10 10m0-10L5 15"/></svg>`,
  send: `<svg viewBox="0 0 20 20"><path d="M10 15V5m0 0L5.8 9.2M10 5l4.2 4.2"/></svg>`,
  settings: `<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="2.6"/><path d="M10 3.2v1.6m0 10.4v1.6M3.2 10h1.6m10.4 0h1.6M5.2 5.2l1.1 1.1m7.4 7.4 1.1 1.1m0-9.6-1.1 1.1m-7.4 7.4-1.1 1.1"/></svg>`,
  chart: `<svg viewBox="0 0 20 20"><path d="M4 15.5V10m6 5.5V5m6 10.5v-7"/></svg>`,
  folder: `<svg viewBox="0 0 20 20"><path d="M3.2 6.5A1.5 1.5 0 0 1 4.7 5h3l1.5 1.8h6.1a1.5 1.5 0 0 1 1.5 1.5v6.2a1.5 1.5 0 0 1-1.5 1.5H4.7a1.5 1.5 0 0 1-1.5-1.5Z"/></svg>`,
  users: `<svg viewBox="0 0 20 20"><circle cx="8" cy="7.4" r="3"/><path d="M3.2 16c.5-2.7 2.4-4.2 4.8-4.2s4.3 1.5 4.8 4.2"/><path d="M13.4 5.2a2.6 2.6 0 0 1 0 5M14.5 12.2c1.5.5 2.5 1.8 2.8 3.8"/></svg>`,
  info: `<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6.7"/><path d="M10 9.2v4.2M10 6.8h.01"/></svg>`,
  more: `<svg viewBox="0 0 20 20"><circle cx="4.5" cy="10" r="1.1" fill="currentColor" stroke="none"/><circle cx="10" cy="10" r="1.1" fill="currentColor" stroke="none"/><circle cx="15.5" cy="10" r="1.1" fill="currentColor" stroke="none"/></svg>`,
  check: `<svg viewBox="0 0 20 20"><path d="m5 10.5 3.2 3.2L15.2 6.6"/></svg>`,
  checkCircle: `<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6.6"/><path d="m6.8 10.2 2.1 2.1 4.4-4.5"/></svg>`,
  bell: `<svg viewBox="0 0 20 20"><path d="M5.3 8.4a4.7 4.7 0 0 1 9.4 0v3.1l1.2 2.1H4.1l1.2-2.1Z"/><path d="M8.3 16.1a1.8 1.8 0 0 0 3.4 0"/></svg>`,
  mute: `<svg viewBox="0 0 20 20"><path d="M4 7.5h2.5L10 4.6v10.8L6.5 12.5H4Z"/><path d="m13 7.8 3.4 4.4m0-4.4L13 12.2"/></svg>`,
  sound: `<svg viewBox="0 0 20 20"><path d="M4 7.5h2.5L10 4.6v10.8L6.5 12.5H4Z"/><path d="M12.8 7.4a3.6 3.6 0 0 1 0 5.2M14.8 5.4a6.4 6.4 0 0 1 0 9.2"/></svg>`,
  star: `<svg viewBox="0 0 20 20"><path d="m10 3.6 1.9 3.9 4.3.6-3.1 3 .7 4.3-3.8-2-3.8 2 .7-4.3-3.1-3 4.3-.6Z"/></svg>`,
  usersPlus: `<svg viewBox="0 0 20 20"><circle cx="7.6" cy="7.4" r="3"/><path d="M2.8 16c.5-2.7 2.4-4.2 4.8-4.2 1.2 0 2.2.3 3 .9"/><path d="M14.2 10.2v4.4M12 12.4h4.4"/></svg>`,
  file: `<svg viewBox="0 0 20 20"><path d="M5.2 3.5h6.2l3.4 3.4v9.6H5.2Z"/><path d="M11.4 3.7v3.4H14.7"/></svg>`,
  arrowRight: `<svg viewBox="0 0 20 20"><path d="M4 10h11m0 0-4.2-4.2M15 10l-4.2 4.2"/></svg>`,
  chevron: `<svg viewBox="0 0 20 20"><path d="m6.5 8 3.5 3.5L13.5 8"/></svg>`,
  refresh: `<svg viewBox="0 0 20 20"><path d="M15.5 8.2A6 6 0 0 0 4.8 6.4M4.5 11.8a6 6 0 0 0 10.7 1.8"/><path d="M15.7 4.8v3.7h-3.7M4.3 15.2v-3.7h3.7"/></svg>`,
  tool: `<svg viewBox="0 0 20 20"><path d="M11.7 5.1a3.4 3.4 0 0 0-4.3 4.3l-4 4a1.3 1.3 0 0 0 1.9 1.9l4-4a3.4 3.4 0 0 0 4.3-4.3l-2 2-1.9-1.9Z"/></svg>`,
  chevronRight: `<svg viewBox="0 0 20 20"><path d="m8 6.5 3.5 3.5L8 13.5"/></svg>`,
  edit: `<svg viewBox="0 0 20 20"><path d="m4 16 1-3.4 7.7-7.7 2.4 2.4L7.4 15Z"/><path d="m11.5 5.7 2.4 2.4"/></svg>`,
  camera: `<svg viewBox="0 0 20 20"><path d="M3.5 6.7h3l1.1-1.8h4.8l1.1 1.8h3v8.3h-13Z"/><circle cx="10" cy="10.6" r="2.5"/></svg>`,
  copy: `<svg viewBox="0 0 20 20"><rect x="7" y="7" width="8.4" height="8.4" rx="1.4"/><path d="M5 12.6H4.3A1.3 1.3 0 0 1 3 11.3V4.3A1.3 1.3 0 0 1 4.3 3h7a1.3 1.3 0 0 1 1.3 1.3V5"/></svg>`,
  sun: `<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="3.4"/><path d="M10 2.6v1.5m0 11.8v1.5M2.6 10h1.5m11.8 0h1.5M4.8 4.8l1 1m8.4 8.4 1 1m0-10.4-1 1m-8.4 8.4-1 1"/></svg>`,
  moon: `<svg viewBox="0 0 20 20"><path d="M15.7 12.2A6.3 6.3 0 0 1 7.8 4.3a6.3 6.3 0 1 0 7.9 7.9Z"/></svg>`,
  spark: `<svg viewBox="0 0 20 20"><path d="M10 3.2c.5 3.5 1.9 5 5.4 5.6-3.5.6-4.9 2.1-5.4 5.6-.5-3.5-1.9-5-5.4-5.6 3.5-.6 4.9-2.1 5.4-5.6Z"/><path d="M15.2 13.4c.2 1.4.8 2 2.2 2.3-1.4.2-2 .9-2.2 2.3-.2-1.4-.8-2.1-2.2-2.3 1.4-.3 2-.9 2.2-2.3Z"/></svg>`,
  spinner: `<svg viewBox="0 0 20 20" class="spin"><path d="M10 3.2a6.8 6.8 0 1 0 6.8 6.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  crown: `<svg viewBox="0 0 20 20"><path d="M3.5 14.5h13l-1.2-7.4-3.3 2.8L10 5.5 8 9.9 4.7 7.1 3.5 14.5Z"/><path d="M4.2 16.5h11.6"/></svg>`,
  bolt: `<svg viewBox="0 0 20 20"><path d="M11 2.8 4.8 11h4.8l-.6 6.2L15.2 9h-4.8l.6-6.2Z"/></svg>`,
  layers: `<svg viewBox="0 0 20 20"><path d="M10 3.5 3.5 7 10 10.5 16.5 7 10 3.5Z"/><path d="m3.5 10.4 6.5 3.4 6.5-3.4M3.5 13.6 10 17l6.5-3.4"/></svg>`,
  compass: `<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6.7"/><path d="m12.8 7.2-1.6 4.2-4 1.4 1.6-4.2 4-1.4Z"/></svg>`,
  shieldCheck: `<svg viewBox="0 0 20 20"><path d="M10 3.2 4.2 5.4v4.2c0 3.8 2.5 6.4 5.8 7.6 3.3-1.2 5.8-3.8 5.8-7.6V5.4L10 3.2Z"/><path d="m7.5 10.1 1.8 1.8 3.5-3.6"/></svg>`,
  code: `<svg viewBox="0 0 20 20"><path d="m7.2 6.5-3.5 3.5 3.5 3.5M12.8 6.5l3.5 3.5-3.5 3.5M11 4.8 9 15.2"/></svg>`,
  database: `<svg viewBox="0 0 20 20"><ellipse cx="10" cy="5.5" rx="5.8" ry="2.2"/><path d="M4.2 5.5v9c0 1.2 2.6 2.2 5.8 2.2s5.8-1 5.8-2.2v-9"/><path d="M4.2 10c0 1.2 2.6 2.2 5.8 2.2s5.8-1 5.8-2.2"/></svg>`,
  paperclip: `<svg viewBox="0 0 20 20"><path d="m14.8 9.2-5.6 5.6a3.2 3.2 0 0 1-4.5-4.5l6.4-6.4a2.1 2.1 0 1 1 3 3l-6.4 6.4a1 1 0 0 1-1.5-1.5l5.4-5.4"/></svg>`,
  trash: `<svg viewBox="0 0 20 20"><path d="M4.2 6h11.6M7.6 6V4.4a1 1 0 0 1 1-1h2.8a1 1 0 0 1 1 1V6M6 6l.8 10a1.2 1.2 0 0 0 1.2 1.1h4a1.2 1.2 0 0 0 1.2-1.1L14 6"/></svg>`,
  globe: `<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6.7"/><path d="M3.5 10h13M10 3.3c1.8 2 2.7 4.2 2.7 6.7s-.9 4.7-2.7 6.7c-1.8-2-2.7-4.2-2.7-6.7s.9-4.7 2.7-6.7"/></svg>`,
  monitor: `<svg viewBox="0 0 20 20"><rect x="3" y="4" width="14" height="9.6" rx="1.6"/><path d="M7.2 16.4h5.6M10 13.6v2.8"/></svg>`,
  shieldAlert: `<svg viewBox="0 0 20 20"><path d="M10 3.2 4.2 5.4v4.2c0 3.8 2.5 6.4 5.8 7.6 3.3-1.2 5.8-3.8 5.8-7.6V5.4L10 3.2Z"/><path d="M10 7.4v3.4M10 13.2h.01"/></svg>`,
  activity: `<svg viewBox="0 0 20 20"><path d="M2.8 10.5h3.2l2.2-5.4 3.4 9.8 2.2-4.4h3.4"/></svg>`,
  folderOpen: `<svg viewBox="0 0 20 20"><path d="M3 6.2A1.4 1.4 0 0 1 4.4 4.8h3.1l1.4 1.6h6.4a1.4 1.4 0 0 1 1.4 1.4v1H5.2a1.4 1.4 0 0 0-1.3 1l-1 4.8V6.2Z"/><path d="M3.2 15.2 4.4 9.8A1.2 1.2 0 0 1 5.6 8.8h11.1a1 1 0 0 1 1 1.2l-1.1 4.4a1.4 1.4 0 0 1-1.4 1.1H4.1a.9.9 0 0 1-.9-.3Z"/></svg>`,
  gitBranch: `<svg viewBox="0 0 20 20"><circle cx="6.2" cy="5.4" r="1.8"/><circle cx="6.2" cy="14.6" r="1.8"/><circle cx="14.2" cy="7.4" r="1.8"/><path d="M6.2 7.2v5.6M14.2 9.2c0 2.6-1.8 3.6-4.4 3.6H8"/></svg>`,
  messageSquare: `<svg viewBox="0 0 20 20"><path d="M4 5.2A1.7 1.7 0 0 1 5.7 3.5h8.6A1.7 1.7 0 0 1 16 5.2v7.2a1.7 1.7 0 0 1-1.7 1.7H8l-3.4 2.6v-2.6H5.7A1.7 1.7 0 0 1 4 12.4Z"/></svg>`,
  terminal: `<svg viewBox="0 0 20 20"><path d="m4.8 6.4 3.8 3.6-3.8 3.6M10.4 13.6h4.8"/></svg>`,
  stop: `<svg viewBox="0 0 20 20"><rect x="5.5" y="5.5" width="9" height="9" rx="1.6" fill="currentColor" stroke="none"/></svg>`,
  arrowUp: `<svg viewBox="0 0 20 20"><path d="M10 15.5V5m0 0-4 4m4-4 4 4"/></svg>`,
  download: `<svg viewBox="0 0 20 20"><path d="M10 3.5v9m0 0-3.2-3.2m3.2 3.2 3.2-3.2M4 13v2.2c0 .7.5 1.3 1.3 1.3h9.4c.8 0 1.3-.6 1.3-1.3V13"/></svg>`,
  plug: `<svg viewBox="0 0 20 20"><path d="M7.5 3.5v4m5-4v4M5.2 7.5h9.6v2.2a4.8 4.8 0 0 1-9.6 0V7.5ZM10 14.5v2.5"/></svg>`,
  puzzle: `<svg viewBox="0 0 20 20"><path d="M8.5 3.8a1.5 1.5 0 1 1 3 0V5h3.2a1.3 1.3 0 0 1 1.3 1.3v3.2h-1.2a1.5 1.5 0 1 0 0 3H16v3.2a1.3 1.3 0 0 1-1.3 1.3H5.3A1.3 1.3 0 0 1 4 15.7v-3.2h1.2a1.5 1.5 0 1 0 0-3H4V6.3A1.3 1.3 0 0 1 5.3 5h3.2V3.8Z"/></svg>`,
  hardDrive: `<svg viewBox="0 0 20 20"><rect x="3" y="11.2" width="14" height="5.3" rx="1.5"/><path d="M4.2 11.2 6.2 4.8A1.4 1.4 0 0 1 7.5 3.8h5a1.4 1.4 0 0 1 1.3 1l2 6.4"/><circle cx="13.5" cy="13.8" r="0.8" fill="currentColor" stroke="none"/><circle cx="10.8" cy="13.8" r="0.8" fill="currentColor" stroke="none"/></svg>`,
  gauge: `<svg viewBox="0 0 20 20"><path d="M4.2 14.5a6.8 6.8 0 1 1 11.6 0"/><path d="M10 11.2 13.4 7.6"/><circle cx="10" cy="11.6" r="1.2" fill="currentColor" stroke="none"/></svg>`,
};

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
export function escapeAttr(value) { return escapeHtml(value).replaceAll("\n", " "); }

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function toast(message, kind = "info") {
  const root = $("#toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = `toast is-${kind}`;
  const icon = kind === "error" ? ICONS.info : kind === "success" ? ICONS.checkCircle : ICONS.info;
  el.innerHTML = `${icon}<span>${escapeHtml(message)}</span>`;
  root.appendChild(el);
  setTimeout(() => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 200);
  }, kind === "error" ? 4200 : 2600);
}

let activeModal = null;

export function trapDialogTab(event, surface) {
  if (event.key !== "Tab" || !surface) return;
  const controls = $$("a[href], button, input, select, textarea, summary, [tabindex]", surface)
    .filter((element) => element.tabIndex >= 0 && !element.matches(":disabled") &&
      element.getClientRects().length && !element.closest("[inert]"));
  const focused = document.activeElement;
  const edge = event.shiftKey ? controls[0] : controls.at(-1);
  if (focused !== edge && surface.contains(focused)) return;
  event.preventDefault();
  (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
}

export function openModal(html, options = {}) {
  closeModal({ immediate: true });
  const parentDialog = $("dialog[open]");
  const root = parentDialog || $("#modal-root");
  for (const stale of $$(".modal-backdrop[inert]", root)) stale.remove();
  if (root !== $("#modal-root")) {
    for (const stale of $$(".modal-backdrop[inert]", $("#modal-root") || document)) stale.remove();
  }
  const opener = document.activeElement;
  const isolated = (parentDialog ? Array.from(parentDialog.children) : [$("#app"), ...$$(".settings-backdrop")])
    .filter((element) => element && !element.inert);
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = html;
  root.appendChild(backdrop);
  for (const element of isolated) element.inert = true;
  activeModal = { backdrop, isolated, opener, onClose: options.onClose };
  backdrop.addEventListener("mousedown", (ev) => {
    if (ev.target === backdrop && options.dismissable !== false) closeModal();
  });
  const surface = $("[role=dialog]", backdrop) || backdrop.firstElementChild;
  if (surface && !surface.getAttribute("aria-label") && !surface.getAttribute("aria-labelledby")) {
    const heading = $("h1, h2, h3", surface)?.textContent.trim();
    if (heading) surface.setAttribute("aria-label", heading);
  }
  const onKey = (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      closeModal();
    } else trapDialogTab(ev, surface);
  };
  document.addEventListener("keydown", onKey);
  activeModal.onKey = onKey;
  if (options.onMount) options.onMount(backdrop);
  const focused = document.activeElement;
  if (surface && activeModal?.backdrop === backdrop && (!focused || !surface.contains(focused))) {
    const target = $("[autofocus]", surface) || $("[data-close], .modal-close", surface) || surface;
    if (target === surface) surface.tabIndex = -1;
    target.focus?.({ preventScroll: true });
  }
  return { backdrop, close: closeModal };
}

export function closeModal({ immediate = false } = {}) {
  if (!activeModal) return;
  const { backdrop, onKey, onClose, isolated, opener } = activeModal;
  activeModal = null;
  if (onKey) document.removeEventListener("keydown", onKey);
  backdrop.inert = true;
  backdrop.style.pointerEvents = "none";
  const reduced = Boolean(immediate || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  if (reduced) {
    backdrop.remove();
  } else {
    backdrop.style.animation = "fade-in .12s reverse";
    setTimeout(() => backdrop.remove(), 120);
  }
  for (const element of isolated) element.inert = false;
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  if (onClose) onClose();
}

export function confirmDialog({ title, body, confirm = "确认", danger = false }) {
  return new Promise((resolve) => {
    openModal(`
      <div class="modal modal-sm" role="dialog" aria-modal="true">
        <div class="modal-head">
          <div><h2>${escapeHtml(title)}</h2><p>${escapeHtml(body)}</p></div>
        </div>
        <div class="modal-foot">
          <button class="btn ghost" data-act="cancel">取消</button>
          <button class="btn ${danger ? "danger" : "primary"}" data-act="ok">${escapeHtml(confirm)}</button>
        </div>
      </div>`, {
      onMount(root) {
        root.querySelector('[data-act="cancel"]').onclick = () => { closeModal(); resolve(false); };
        root.querySelector('[data-act="ok"]').onclick = () => { resolve(true); closeModal(); };
      },
      onClose() { resolve(false); },
    });
  });
}

export function bindFencedCodeCopy(root) {
  $$(".code-copy", root).forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const codeText = btn.closest(".code-block")?.querySelector("pre code")?.innerText
        || btn.closest(".code-block")?.querySelector("pre")?.innerText
        || "";
      try {
        await navigator.clipboard.writeText(codeText);
        btn.classList.add("is-copied");
        const label = btn.querySelector(".code-copy-text");
        if (label) label.textContent = "已复制";
        toast("代码已复制", "success");
        setTimeout(() => {
          btn.classList.remove("is-copied");
          if (label) label.textContent = "复制";
        }, 1500);
      } catch {
        toast("复制代码失败", "error");
      }
    };
  });
}

export function formatTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function relTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const diff = Date.now() - d.getTime();
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return formatTime(ts);
}

export function formatTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

export function fileName(path = "") {
  const clean = String(path).replace(/\\/g, "/");
  return clean.split("/").filter(Boolean).pop() || clean;
}

export function fileExt(path = "") {
  const name = fileName(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function fileBadge(path = "") {
  const ext = fileExt(path);
  return ext ? ext.toUpperCase().slice(0, 4) : "FILE";
}

export function debounce(fn, wait = 200) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

export function scrollToBottom(el, smooth = false) {
  if (!el) return;
  el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
}

export function isNearBottom(el, threshold = 80) {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
}

const ROOM_SKEL_WIDTHS = [
  [64, 82],
  [50, 72],
  [74, 58],
  [56, 76],
];

export function roomSkeletonHTML(count = 4) {
  const n = Math.max(1, Math.min(8, Number(count) || 4));
  let out = "";
  for (let i = 0; i < n; i += 1) {
    const [tw, sw] = ROOM_SKEL_WIDTHS[i % ROOM_SKEL_WIDTHS.length];
    out += `<div class="room-skeleton-row" style="--skel-i:${i}" aria-hidden="true">
      <span class="skel-block skel-avatar"></span>
      <span class="skel-copy">
        <span class="skel-block skel-line is-title" style="width:${tw}%"></span>
        <span class="skel-block skel-line is-sub" style="width:${sw}%"></span>
      </span>
    </div>`;
  }
  return out;
}

/* Pick a local image and crop it to a 512×512 JPEG for the avatar store. */
export function pickAvatarFile() {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/webp,image/gif";
    input.style.display = "none";
    input.addEventListener("change", () => {
      const file = input.files && input.files[0];
      input.remove();
      resolve(file || null);
    });
    document.body.appendChild(input);
    input.click();
  });
}

export async function fileToAvatarDataUrl(file) {
  if (!file) return "";
  if (!/^image\//.test(file.type)) throw new Error("请选择图片文件");
  if (file.size > 12 * 1024 * 1024) throw new Error("图片过大（最大 12MB）");
  const bitmap = await createImageBitmap(file);
  const size = 512;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#f8f9fb";
  ctx.fillRect(0, 0, size, size);
  const scale = Math.max(size / bitmap.width, size / bitmap.height);
  const w = bitmap.width * scale;
  const h = bitmap.height * scale;
  ctx.drawImage(bitmap, (size - w) / 2, (size - h) / 2, w, h);
  if (bitmap.close) bitmap.close();
  return canvas.toDataURL("image/jpeg", 0.92);
}
