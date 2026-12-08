import {
  activeProject, createWorkbenchTask, openRoom, pendingApprovalCount, refreshRooms,
  roomTitle, sortedRooms, state, updateSettings,
} from "../store.js";
import { escapeHtml, avatar, profileFor } from "../avatars.js";
import { escapeAttr, ICONS, relTime, toast } from "../ui.js";
import { formatModelShort } from "../models.js";
import { modelPickerMarkup, mountModelPicker } from "../model_picker.js";

const DRAFT_KEY = "agentfusion:task-draft";
const MODES = {
  collaborate: { label: "协作执行", icon: ICONS.layers, lead: "coder" },
  document: { label: "文档交付", icon: ICONS.file, lead: "writer" },
  review: { label: "资料审阅", icon: ICONS.shieldCheck, lead: "coder" },
  research: { label: "深度调研", icon: ICONS.compass, lead: "explore" },
};
const STARTERS = [
  ["document", "撰写项目说明", "根据当前项目现有材料撰写一份项目说明，包含用途、上手步骤和需要确认的事项。保存为 project-brief.md。"],
  ["review", "梳理交接材料", "检查当前项目中的 README 和交接材料，列出信息缺口、前后矛盾和需要确认的事项。给出具体文件依据。"],
  ["collaborate", "规划下一步", "梳理当前项目已有功能和未完成事项，给出按优先级排列的落地计划，并为每项定义验收标准。"],
  ["research", "开展有来源的调研", "围绕下面的主题分线调查，直接核对关键来源。把结论、可点击引用和未解决问题写成 Markdown 报告。主题与时间范围："],
];
const LABELS = {
  queued: "排队中", running: "执行中", waiting: "待审批", ready: "待验收", accepted: "已验收",
  attention: "待处理", stopped: "已停止", interrupted: "已中断",
};
const draft = { prompt: "", preset: "collaborate", inputs: [], requestId: null };
try {
  draft.prompt = sessionStorage.getItem(DRAFT_KEY) || "";
} catch { /* storage may be unavailable */ }

export function workspaceTasks(projectId = activeProject()?.id) {
  return sortedRooms().filter((room) => room.settings?.workbench &&
    (room.project_id === projectId || (!room.project_id && (!projectId || projectId === "default-workspace"))));
}

export function taskStatus(room) {
  const activity = state.activity[room?.room_id];
  const status = activity?.sending ? "queued" : activity?.round ? "running" : room?.settings?.workbench?.state;
  if (status === "running" && state.approvals.approvals.some((request) => request.room_id === room.room_id)) {
    return "waiting";
  }
  return Object.hasOwn(LABELS, status) ? status : "interrupted";
}

export function taskStatusHTML(room) {
  const status = taskStatus(room);
  return `<span class="task-state is-${status}"><i aria-hidden="true"></i>${LABELS[status]}</span>`;
}

export function taskModeLabel(room) {
  return MODES[room?.settings?.workbench?.preset]?.label || "协作任务";
}

function storeDraft() {
  try { sessionStorage.setItem(DRAFT_KEY, draft.prompt); } catch { /* use in-memory draft */ }
}

export class WorkspaceView {
  constructor(root, actions) {
    this.root = root;
    this.actions = actions;
    this.filter = "all";
    this.query = "";
    this.limit = 8;
  }

  mount() {
    this.root.innerHTML = `<div class="task-home">
      <header class="task-home-top">
        <button class="task-location" type="button" data-action="project">${ICONS.folder}<span id="task-project"></span>${ICONS.chevron}</button>
        <button class="task-link" type="button" data-action="approvals">${ICONS.bell}<span id="task-approval-label">审批</span></button>
      </header>
      <div class="task-home-grid">
        <section class="task-work" aria-labelledby="task-work-title">
          <h1 id="task-work-title">发起任务</h1>
          <p class="task-home-intro">写下目标、参考资料和期望的交付物，交给智能体团队执行。</p>
          <form class="task-compose" id="task-form">
            <fieldset class="task-modes">
              <legend class="task-sr-only">任务方式</legend>
              ${Object.entries(MODES).map(([id, mode]) => `<label><input type="radio" name="task-mode" value="${id}" ${draft.preset === id ? "checked" : ""}><span>${mode.icon}${mode.label}</span></label>`).join("")}
            </fieldset>
            <textarea id="task-prompt" aria-label="任务描述" maxlength="16000" rows="6" placeholder="例如，阅读项目说明，归纳上线前需要确认的事项，并整理成一份检查清单。"></textarea>
            <ul class="task-inputs" id="task-inputs" aria-label="输入资料" hidden></ul>
            <p class="task-inline-error" id="task-form-error" role="alert" hidden></p>
            <div class="task-compose-foot">
              <button class="task-link" type="button" data-action="attach" title="最多 3 份文本资料，每份 100 KB">${ICONS.paperclip}添加资料</button>
              <input id="task-picker" type="file" multiple accept=".txt,.md,.csv,.json,.yaml,.yml,.log" hidden>
              ${modelPickerMarkup("task-model")}
              <kbd class="task-submit-key" aria-hidden="true">Ctrl ↵</kbd>
              <button class="task-start" id="task-submit" type="submit" aria-keyshortcuts="Control+Enter Meta+Enter">开始执行 ${ICONS.arrowRight}</button>
            </div>
          </form>
          <p class="task-connect" id="task-connect" hidden><span>模型网关暂不可用。</span><button class="task-link" type="button" data-action="settings">配置模型</button></p>
          <p class="task-connect" id="task-research-note" hidden>侦察员将使用内置调研流程。联网取决于已配置并获准的搜索或页面读取工具；也可以添加资料进行离线调研。</p>
          <div class="task-team" id="task-team"></div>
          <section class="task-examples" aria-labelledby="task-examples-title">
            <h2 id="task-examples-title">常用起点</h2>
            ${STARTERS.map((entry, index) => `<button type="button" data-starter="${index}">${MODES[entry[0]].icon}<span>${entry[1]}</span>${ICONS.arrowRight}</button>`).join("")}
          </section>
        </section>
        <section class="task-history" aria-labelledby="task-history-title">
          <div class="task-history-title"><h2 id="task-history-title">项目任务</h2><button class="task-icon" type="button" data-action="refresh" aria-label="刷新任务列表" title="刷新任务列表">${ICONS.refresh}</button></div>
          <div class="task-history-search">${ICONS.search}<input id="task-query" type="search" placeholder="搜索此项目的任务" aria-label="搜索此项目的任务"></div>
          <div class="task-filters" id="task-filters" role="group" aria-label="筛选任务">
            <button type="button" data-filter="all">全部</button>
            <button type="button" data-filter="active">执行中</button>
            <button type="button" data-filter="review">待验收</button>
          </div>
          <div id="task-history-results"></div>
        </section>
      </div>
    </div>`;
    this.prompt = this.root.querySelector("#task-prompt");
    this.prompt.value = draft.prompt;
    this.modelPicker = mountModelPicker(this.root.querySelector("#task-model"), {
      onChange: async (value) => {
        try {
          await updateSettings({ model: value });
          toast(`模型已切换为 ${formatModelShort(value, state.models)}`, "success");
        } catch (err) {
          toast(`切换失败：${err.message}`, "error");
        }
      },
    });
    this.root.addEventListener("click", this.click);
    this.root.addEventListener("input", this.input);
    this.root.addEventListener("change", this.change);
    this.root.addEventListener("submit", this.submit);
    this.prompt.addEventListener("keydown", this.shortcut);
    this.update();
  }

  destroy() {
    this.modelPicker?.destroy();
    this.root.removeEventListener("click", this.click);
    this.root.removeEventListener("input", this.input);
    this.root.removeEventListener("change", this.change);
    this.root.removeEventListener("submit", this.submit);
    this.prompt.removeEventListener("keydown", this.shortcut);
    this.destroyed = true;
  }

  click = async (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.closest(".route-picker")) return;
    const { task, action, starter, filter, removeInput } = button.dataset;
    if (task) return openRoom(task).catch((err) => toast(err.message, "error"));
    if (starter != null) {
      const [preset, , prompt] = STARTERS[Number(starter)];
      draft.preset = preset;
      draft.prompt = prompt;
      draft.requestId = null;
      this.prompt.value = prompt;
      storeDraft();
      this.prompt.focus();
    } else if (filter) {
      this.filter = filter;
      this.limit = 8;
    } else if (removeInput != null) {
      draft.inputs.splice(Number(removeInput), 1);
      draft.requestId = null;
    } else if (action === "attach") this.root.querySelector("#task-picker").click();
    else if (action === "more") this.limit += 12;
    else if (action === "refresh") await refreshRooms().catch((err) => toast(err.message, "error"));
    else if (action) this.actions[action]?.();
    if (!this.destroyed) this.update();
  };

  input = (event) => {
    if (event.target === this.prompt) {
      draft.prompt = this.prompt.value;
      draft.requestId = null;
      storeDraft();
      this.setError("");
    } else if (event.target.id === "task-query") {
      this.query = event.target.value.trim().toLowerCase();
      this.limit = 8;
    } else return;
    this.update();
  };

  shortcut = (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      this.prompt.form.requestSubmit();
    }
  };

  change = async (event) => {
    if (event.target.name === "task-mode") {
      draft.preset = event.target.value;
      draft.requestId = null;
      this.update();
    }
    if (event.target.id !== "task-picker") return;
    const files = Array.from(event.target.files);
    event.target.value = "";
    if (files.length + draft.inputs.length > 3 || files.some((file) =>
      !/\.(txt|md|csv|json|ya?ml|log)$/i.test(file.name) || file.size > 100 * 1024)) {
      this.setError("最多添加 3 份文本资料，每份限 100 KB。");
      return;
    }
    this.loadingInputs = true;
    this.update();
    try {
      const inputs = await Promise.all(files.map(async (file) => ({ name: file.name, content: await file.text() })));
      if (this.destroyed) return;
      draft.inputs.push(...inputs);
      draft.requestId = null;
      this.setError("");
    } catch {
      if (!this.destroyed) this.setError("无法读取资料，请重新选择文件。");
    } finally {
      this.loadingInputs = false;
      if (!this.destroyed) this.update();
    }
  };

  setError(message) {
    const el = this.root.querySelector("#task-form-error");
    el.textContent = message;
    el.hidden = !message;
  }

  submit = async (event) => {
    if (event.target.id !== "task-form") return;
    event.preventDefault();
    const prompt = draft.prompt.trim();
    if (!prompt || this.loadingInputs || this.submitting) return;
    this.submitting = true;
    this.setError("");
    this.update();
    const projectId = activeProject()?.id ?? null;
    if (this.draftProject !== projectId) draft.requestId = null;
    this.draftProject = projectId;
    draft.requestId ||= crypto.randomUUID().replaceAll("-", "");
    try {
      const id = await createWorkbenchTask({
        prompt, preset: draft.preset, inputs: draft.inputs,
        project_id: projectId, request_id: draft.requestId,
      });
      Object.assign(draft, { prompt: "", inputs: [], requestId: null });
      storeDraft();
      if (!this.destroyed) await openRoom(id);
    } catch (err) {
      if (!this.destroyed) this.setError(err.message || "任务提交失败，请重试。");
    } finally {
      this.submitting = false;
      if (!this.destroyed) this.update();
    }
  };

  update() {
    const project = activeProject();
    this.root.querySelector("#task-project").textContent = project?.name || "默认工作区";
    this.root.querySelector("#task-project").title = project?.root_path || "";
    const approvalCount = pendingApprovalCount();
    this.root.querySelector("#task-approval-label").textContent = approvalCount ? `待审批 ${approvalCount}` : "审批";
    const model = state.settings?.model || state.health?.model;
    this.modelPicker?.update(state.models, model);
    this.root.querySelector("#task-connect").hidden = !(state.health && !state.health.gateway_ok);
    const submit = this.root.querySelector("#task-submit");
    submit.disabled = !draft.prompt.trim() || this.submitting || this.loadingInputs;
    submit.innerHTML = this.submitting ? "正在提交…" : `开始执行 ${ICONS.arrowRight}`;
    this.prompt.readOnly = this.submitting;
    this.root.querySelector("[data-action=attach]").disabled = this.loadingInputs || this.submitting;
    this.root.querySelectorAll("[name=task-mode]").forEach((radio) => {
      radio.disabled = this.submitting;
      radio.checked = radio.value === draft.preset;
    });
    this.root.querySelectorAll("[data-starter]").forEach((button) => { button.disabled = this.submitting; });
    const inputList = this.root.querySelector("#task-inputs");
    inputList.hidden = !draft.inputs.length;
    const inputMarkup = draft.inputs.map((file, index) => `<li>${ICONS.file}<span>${escapeHtml(file.name)}</span><button type="button" data-remove-input="${index}" aria-label="移除 ${escapeAttr(file.name)}" ${this.submitting ? "disabled" : ""}>${ICONS.close}</button></li>`).join("");
    if (inputMarkup !== this.inputMarkup) {
      inputList.innerHTML = inputMarkup;
      this.inputMarkup = inputMarkup;
    }
    const lead = MODES[draft.preset].lead;
    const isResearch = draft.preset === "research";
    this.root.querySelector("#task-research-note").hidden = !isResearch;
    const team = isResearch ? ["boss", "explore", "planner", "reviewer", "librarian"]
      : [...new Set(["boss", lead, "librarian", "reviewer"])];
    const teamMarkup = `<span>执行团队</span><div>${team.map((id) => `<span title="${escapeAttr(profileFor(id, state.botsById[id]).name)}">${avatar(id, 22)}${escapeHtml(profileFor(id, state.botsById[id]).name)}</span>`).join("")}</div>`;
    if (teamMarkup !== this.teamMarkup) {
      this.root.querySelector("#task-team").innerHTML = teamMarkup;
      this.teamMarkup = teamMarkup;
    }
    this.renderHistory(project?.id);
  }

  renderHistory(projectId) {
    const matching = workspaceTasks(projectId).filter((room) =>
      !this.query || roomTitle(room).toLowerCase().includes(this.query));
    const buckets = { all: matching, active: [], review: [] };
    for (const room of matching) {
      const status = taskStatus(room);
      if (["running", "queued", "waiting"].includes(status)) buckets.active.push(room);
      if (status === "ready") buckets.review.push(room);
    }
    const names = { all: "全部", active: "执行中", review: "待验收" };
    this.root.querySelectorAll("[data-filter]").forEach((button) => {
      const filter = button.dataset.filter;
      button.setAttribute("aria-pressed", String(filter === this.filter));
      const label = `${names[filter]} · ${buckets[filter].length}`;
      if (button.textContent !== label) button.textContent = label;
    });
    const rooms = buckets[this.filter];
    const rows = rooms.slice(0, this.limit).map((room) => `<li>
      <button type="button" class="task-history-row" data-task="${escapeAttr(room.room_id)}">
        <span class="task-history-copy"><strong>${escapeHtml(roomTitle(room))}</strong>
          <small>${taskModeLabel(room)}${room.updated_at ? ` · ${escapeHtml(relTime(room.updated_at))}` : ""}</small></span>
        ${taskStatusHTML(room)}${ICONS.chevronRight}
      </button></li>`).join("");
    const error = state.roomsError ? '<p class="task-history-empty" role="status">任务列表同步失败，请刷新重试。</p>' : "";
    const empty = this.query || this.filter !== "all"
      ? "没有符合条件的任务。试试其他筛选或搜索词。" : "这个项目还没有任务。写下目标，发起第一项任务。";
    const markup = error + (rows ? `<ul>${rows}</ul>` : error ? "" : `<p class="task-history-empty">${empty}</p>`) +
      (rooms.length > this.limit ? '<button type="button" class="task-link task-more" data-action="more">显示更多任务</button>' : "");
    if (markup !== this.historyMarkup) {
      const results = this.root.querySelector("#task-history-results");
      const focusedTask = results.contains(document.activeElement) ? document.activeElement.dataset.task : null;
      results.innerHTML = markup;
      this.historyMarkup = markup;
      if (focusedTask) Array.from(results.querySelectorAll("[data-task]"))
        .find((button) => button.dataset.task === focusedTask)?.focus({ preventScroll: true });
    }
  }
}
