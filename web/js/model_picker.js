import { positionPicker } from "./picker-anchor.js";
import { escapeHtml } from "./avatars.js";
import { groupModels, promptCustomModel } from "./models.js";
import { $, $$, ICONS, formatTokens } from "./ui.js";

export function filterModelGroups(groups, query) {
  const words = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  return groups.map((group) => ({ ...group, items: group.items.filter((model) => {
    const haystack = [model.id, model.displayName, model.ownedBy, group.label].join(" ").toLowerCase();
    return words.every((word) => haystack.includes(word));
  }) })).filter((group) => group.items.length);
}

export function modelPickerMarkup(id, { personal = false } = {}) {
  return `<div class="route-picker" id="${id}">
    <button type="button" class="route-trigger" aria-description="切换模型" aria-haspopup="dialog" aria-expanded="false" aria-controls="${id}-panel">
      <span class="route-trigger-text"><span class="route-trigger-name">选择模型</span><span class="route-trigger-provider" hidden></span></span>
      <span class="route-icon" aria-hidden="true">${ICONS.chevron}</span>
    </button>
    <section class="route-panel" popover="manual" id="${id}-panel" role="dialog" aria-label="选择推理模型" hidden>
      <div class="route-panel-heading"><h2>推理模型</h2><span>${personal ? "此成员" : "全局默认"}</span></div>
      <label class="route-search"><span class="route-icon" aria-hidden="true">${ICONS.search}</span>
        <input aria-label="搜索模型或网关路由" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="${id}-list" placeholder="搜索模型或网关路由" autocomplete="off" spellcheck="false">
      </label>
      <div class="route-list" id="${id}-list" role="listbox" aria-label="可用模型"></div>
      <p class="route-empty" hidden>没有匹配的模型。可换个关键词，或输入完整模型 ID。</p>
      <button type="button" class="route-custom"><span class="route-icon" aria-hidden="true">${ICONS.plus}</span> 输入自定义模型 ID</button>
    </section>
  </div>`;
}

export function mountModelPicker(root, { onChange, inherit = false }) {
  const trigger = $(".route-trigger", root);
  const label = $(".route-trigger-name", root);
  const route = $(".route-trigger-provider", root);
  const panel = $(".route-panel", root);
  const search = $("input", panel);
  const list = $(".route-list", panel);
  const empty = $(".route-empty", panel);
  const custom = $(".route-custom", panel);
  const lifetime = new AbortController();
  const opts = { signal: lifetime.signal };
  let models, selected = "", inherited = "", groups = [], visible = [], active = -1;
  let open = false, pending = false, openListeners;

  function position() { positionPicker(trigger, panel, { width: 350, height: 390 }); }

  function setActive(index, reveal = false) {
    active = visible.length ? (index + visible.length) % visible.length : -1;
    $$(".route-option", list).forEach((el, i) => el.classList.toggle("is-highlighted", i === active));
    if (active < 0) search.removeAttribute("aria-activedescendant");
    else {
      const el = document.getElementById(`${root.id}-option-${active}`);
      search.setAttribute("aria-activedescendant", el.id);
      if (reveal) el.scrollIntoView({ block: "nearest" });
    }
  }

  function results() {
    const filtered = filterModelGroups(groups, search.value);
    visible = filtered.flatMap((group) => group.items);
    let index = 0;
    list.innerHTML = filtered.map((group) => `<div role="group" aria-label="${escapeHtml(group.label)}">
      <div class="route-family" aria-hidden="true">${escapeHtml(group.label)}</div>
      ${group.items.map((model) => {
        const i = index++;
        const chosen = model.id === selected;
        return `<div class="route-option" role="option" id="${root.id}-option-${i}" data-route-index="${i}" aria-selected="${chosen}">
          <div class="route-option-text"><span>${escapeHtml(model.displayName)}</span>${model.hint || (model.id && model.id !== model.displayName) ? `<small>${escapeHtml(model.hint || model.id)}</small>` : ""}</div>
          ${model.contextLength ? `<span class="route-capacity">${formatTokens(model.contextLength)}</span>` : ""}
          <span class="route-icon route-check" aria-hidden="true">${chosen ? ICONS.check : ""}</span>
        </div>`;
      }).join("")}</div>`).join("");
    empty.hidden = visible.length > 0;
    list.hidden = !visible.length;
    list.scrollTop = 0;
    const chosen = visible.findIndex((m) => m.id === selected);
    setActive(visible.length ? (search.value ? 0 : Math.max(0, chosen)) : -1, open);
  }

  function dismiss(restore = false) {
    if (!open) return;
    open = false;
    openListeners?.abort();
    if (typeof panel.hidePopover === "function") panel.hidePopover();
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    search.setAttribute("aria-expanded", "false");
    search.removeAttribute("aria-activedescendant");
    if (restore) trigger.focus();
  }

  function show() {
    if (pending || open) return;
    open = true;
    search.value = "";
    trigger.setAttribute("aria-expanded", "true");
    search.setAttribute("aria-expanded", "true");
    panel.hidden = false;
    position();
    if (typeof panel.showPopover === "function") panel.showPopover();
    results();
    search.focus({ preventScroll: true });
    openListeners = new AbortController();
    const during = { signal: openListeners.signal };
    document.addEventListener("pointerdown", (event) => { if (!root.contains(event.target)) dismiss(); }, during);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss(true);
      }
    }, { capture: true, ...during });
    window.addEventListener("resize", position, during);
    document.addEventListener("scroll", (event) => { if (!panel.contains(event.target)) position(); }, { capture: true, ...during });
  }

  async function choose(value) {
    dismiss(true);
    if (value == null || value === selected || pending) return;
    pending = true;
    trigger.setAttribute("aria-busy", "true");
    try { await onChange(value); }
    finally { pending = false; trigger.removeAttribute("aria-busy"); }
  }

  trigger.addEventListener("click", () => open ? dismiss(true) : show(), opts);
  trigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" && !open) { event.preventDefault(); show(); }
  }, opts);
  search.addEventListener("input", results, opts);
  search.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive(active < 0 ? (event.key === "ArrowDown" ? 0 : visible.length - 1) : active + (event.key === "ArrowDown" ? 1 : -1), true);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (visible[active]) void choose(visible[active].id);
    }
  }, opts);
  list.addEventListener("pointerdown", (event) => { if (event.target.closest("[data-route-index]")) event.preventDefault(); }, opts);
  list.addEventListener("click", (event) => {
    const node = event.target.closest("[data-route-index]");
    if (node) void choose(visible[Number(node.dataset.routeIndex)]?.id);
  }, opts);
  custom.addEventListener("click", async () => {
    dismiss(true);
    const value = await promptCustomModel({ current: "" });
    if (value && !lifetime.signal.aborted) await choose(value);
    if (!lifetime.signal.aborted) trigger.focus({ preventScroll: true });
  }, opts);
  root.addEventListener("focusout", (event) => {
    if (open && event.relatedTarget && !root.contains(event.relatedTarget)) dismiss();
  }, opts);

  return {
    update(catalog, id, defaultId = "") {
      const next = String(id || "");
      if (models === catalog && next === selected && defaultId === inherited) return;
      inherited = defaultId;
      models = catalog;
      selected = next;
      groups = groupModels(models, [selected, inherited]);
      if (inherit) {
        const effective = groups.flatMap(group => group.items).find(model => model.id === inherited);
        groups.unshift({ label: "默认设置", items: [{ id: "", displayName: "跟随全局模型", ownedBy: effective?.displayName, hint: effective?.displayName }] });
      }
      const current = groups.flatMap((group) => group.items).find((model) => model.id === selected);
      label.textContent = current?.hint || current?.displayName || "选择模型";
      const suffix = current?.id.includes("/") ? current.id.split("/")[0] : "";
      route.textContent = suffix;
      route.hidden = !suffix || suffix.toLowerCase() === "auto";
      trigger.setAttribute("title", current?.id || (inherit ? "跟随全局模型" : "选择推理模型"));
      trigger.setAttribute("aria-label", "模型：" + label.textContent);
      if (open) results();
    },
    destroy() { dismiss(); lifetime.abort(); },
  };
}
