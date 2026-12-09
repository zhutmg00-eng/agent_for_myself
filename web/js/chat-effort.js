import { ICONS } from "./ui.js";
import { positionPicker } from "./picker-anchor.js";

const levels = [["", "默认"], ["off", "关闭"], ["low", "低"], ["medium", "中"], ["high", "高"], ["max", "最高"]];
let count = 0;
let dismissActive = null;

export function chatEffortMarkup() {
  const id = "chat-effort-" + ++count;
  return `<div class="route-picker chat-effort" data-effort="">
    <button type="button" class="route-trigger" aria-label="思考强度：默认" aria-haspopup="listbox" aria-expanded="false" aria-controls="${id}">
      <span class="route-trigger-text"><span class="route-prefix">思考</span><span class="route-trigger-name">默认</span></span>
      <span class="route-icon" aria-hidden="true">${ICONS.chevron}</span>
    </button>
    <div class="route-panel effort-panel" id="${id}" popover="manual" hidden>
      <div class="route-panel-heading"><h2>思考强度</h2></div>
      <div class="route-list" role="listbox" tabindex="-1" aria-label="思考强度">
        ${levels.map(([value, name], index) => `<div class="route-option" role="option" id="${id}-${index}" data-level="${value}" aria-selected="${index === 0}">
          <span class="route-option-text">${name}</span><span class="route-icon route-check" aria-hidden="true">${ICONS.check}</span>
        </div>`).join("")}
      </div>
      <p class="effort-note">仅影响发送后的这一轮</p>
    </div>
  </div>`;
}

export function readChatEffort(root) {
  return root.querySelector(".chat-effort")?.dataset.effort || undefined;
}

function openPicker(root) {
  dismissActive?.();
  const trigger = root.querySelector(".route-trigger");
  const panel = root.querySelector(".route-panel");
  const list = panel.querySelector("[role=listbox]");
  const rows = [...list.children];
  const listeners = new AbortController();
  const opts = { signal: listeners.signal };
  let active = 0;
  const anchor = () => {
    if (!root.isConnected) { dismiss(); return; }
    positionPicker(trigger, panel, { width: 186, height: 340 });
  };
  function highlight(index, reveal) {
    active = (index + rows.length) % rows.length;
    rows.forEach((row, i) => row.classList.toggle("is-highlighted", i === active));
    list.setAttribute("aria-activedescendant", rows[active].id);
    if (reveal) rows[active].scrollIntoView({ block: "nearest" });
  }
  function dismiss(restore = false) {
    if (dismissActive === dismiss) dismissActive = null;
    listeners.abort();
    if (panel.matches(":popover-open")) panel.hidePopover();
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (restore) trigger.focus({ preventScroll: true });
  }
  function choose(row) {
    const value = row.dataset.level;
    const name = levels.find(([v]) => v === value)[1];
    root.dataset.effort = value;
    rows.forEach(option => option.setAttribute("aria-selected", String(option === row)));
    trigger.querySelector(".route-trigger-name").textContent = name;
    trigger.setAttribute("aria-label", "思考强度：" + name);
    dismiss(true);
  }

  dismissActive = dismiss;
  panel.hidden = false;
  trigger.setAttribute("aria-expanded", "true");
  anchor();
  panel.showPopover?.();
  highlight(rows.findIndex(row => row.dataset.level === root.dataset.effort), false);
  list.focus({ preventScroll: true });
  document.addEventListener("pointerdown", event => { if (!root.contains(event.target)) dismiss(); }, opts);
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    event.preventDefault(); event.stopPropagation(); dismiss(true);
  }, { capture: true, ...opts });
  root.addEventListener("focusout", event => {
    if (event.relatedTarget && !root.contains(event.relatedTarget)) dismiss();
  }, opts);
  list.addEventListener("keydown", event => {
    if (["ArrowDown", "ArrowUp", "Home", "End", "Enter", " "].includes(event.key)) {
      event.preventDefault();
      if (event.key === "Enter" || event.key === " ") choose(rows[active]);
      else highlight(event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : active + (event.key === "ArrowDown" ? 1 : -1), true);
    }
  }, opts);
  list.addEventListener("click", event => {
    const row = event.target.closest("[data-level]");
    if (row) choose(row);
  }, opts);
  list.addEventListener("pointerdown", event => { if (event.target.closest("[data-level]")) event.preventDefault(); }, opts);
  window.addEventListener("resize", anchor, opts);
  document.addEventListener("scroll", event => { if (!panel.contains(event.target)) anchor(); }, { capture: true, ...opts });
}

function toggle(button) {
  if (button.getAttribute("aria-expanded") === "true") dismissActive?.(true);
  else openPicker(button.closest(".chat-effort"));
}
document.addEventListener("click", event => {
  const button = event.target.closest?.(".chat-effort .route-trigger");
  if (button) toggle(button);
});
document.addEventListener("keydown", event => {
  const button = event.target.closest?.(".chat-effort .route-trigger");
  if (event.key === "ArrowDown" && button && button.getAttribute("aria-expanded") === "false") {
    event.preventDefault(); toggle(button);
  }
});
