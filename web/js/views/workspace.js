import {
  activeMembers, activeProject, createWorkbenchTask, emit, openBot, openRoom, pendingApprovalCount,
  refreshRooms, roomTitle, sortedRooms, state, updateSettings,
} from "../store.js";
import { escapeHtml, avatar, profileFor } from "../avatars.js";
import { closeModal, escapeAttr, ICONS, relTime, toast } from "../ui.js";
import { formatModelShort } from "../models.js";
import { modelPickerMarkup, mountModelPicker } from "../model_picker.js";

const DRAFT_KEY = "agentfusion:task-draft";
const MODES = {
  operate: { label: "浏览器与桌面", hint: "由一位智能体直接操作应用", lead: "boss" },
  collaborate: { label: "协作执行", hint: "拆分步骤并完成任务", lead: "coder" },
  document: { label: "文档交付", hint: "撰写、整理并保存文档", lead: "writer" },
  review: { label: "资料审阅", hint: "核对材料并列出问题", lead: "coder" },
  research: { label: "深度调研", hint: "核对来源并整理结论", lead: "explore" },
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
const TASK_GROUPS = [
  { label: "需要关注", states: ["waiting", "attention", "ready"], priority: true },
  { label: "正在推进", states: ["running", "queued"] },
  { label: "历史任务", states: ["accepted", "stopped", "interrupted"] },
];
const projectDrafts = new Map();

function draftFor(projectId) {
  if (projectDrafts.has(projectId)) return projectDrafts.get(projectId);
  const key = `${DRAFT_KEY}:${projectId ?? ""}`;
  const draft = { key, prompt: "", preset: "collaborate", inputs: [], requestId: null, submitting: false };
  try {
    draft.prompt = sessionStorage.getItem(key) || "";
    if (projectId && !draft.prompt) {
      const legacy = sessionStorage.getItem(DRAFT_KEY);
      if (legacy) {
        draft.prompt = legacy;
        sessionStorage.setItem(key, legacy);
        sessionStorage.removeItem(DRAFT_KEY);
      }
    }
  } catch { /* storage may be unavailable */ }
  projectDrafts.set(projectId, draft);
  return draft;
}

export function workspaceTasks(projectId = activeProject()?.id) {
  return sortedRooms(state.rooms.filter((room) => room.settings?.workbench &&
    (room.project_id === projectId || (!room.project_id && (!projectId || projectId === "default-workspace")))));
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
  return `<span class="task-state is-${status}">${LABELS[status]}</span>`;
}

export function taskModeLabel(room) {
  return MODES[room?.settings?.workbench?.preset]?.label || "协作任务";
}

function storeDraft(draft) {
  try { sessionStorage.setItem(draft.key, draft.prompt); } catch { /* use in-memory draft */ }
}

export class WorkspaceView {
  constructor(root, actions) {
    this.projectId = activeProject()?.id ?? null;
    this.draft = draftFor(this.projectId);
    this.root = root;
    this.actions = actions;
    this.filter = "all";
    this.query = "";
    this.limit = 8;
  }

  mount() {
    this.root.innerHTML = `<div class="task-home">
      <div class="workspace-sheet">
        <header class="task-home-top">
          <div class="workspace-title">
            <button class="task-location" type="button" data-action="project">${ICONS.folder}<span id="task-project"></span>${ICONS.chevron}</button>
            <h1>协作工作台</h1>
            <p id="workspace-summary"></p>
          </div>
          <div class="task-home-actions">
            <button class="task-link workspace-secondary" type="button" data-action="files">${ICONS.file}项目文件</button>
            <button class="task-start" type="button" data-action="compose" aria-controls="task-create-dialog" aria-expanded="false" aria-haspopup="dialog" aria-keyshortcuts="Control+N Meta+N">${ICONS.plus}发起任务</button>
          </div>
        </header>
        <div class="workspace-deck">
          <section class="task-history" aria-labelledby="task-history-title">
            <div class="task-history-title">
              <h2 id="task-history-title">任务队列</h2>
              <div class="task-history-tools">
                <label class="task-history-search">${ICONS.search}<input id="task-query" type="search" placeholder="查找任务" aria-label="搜索此项目的任务"></label>
                <button class="task-icon" type="button" data-action="refresh" aria-label="刷新任务列表" title="刷新任务列表">${ICONS.refresh}</button>
              </div>
            </div>
            <div class="task-filters" id="task-filters" role="group" aria-label="筛选任务">
              <button type="button" data-filter="all">全部 <span></span></button>
              <button type="button" data-filter="active">进行中 <span></span></button>
              <button type="button" data-filter="waiting">待审批 <span></span></button>
              <button type="button" data-filter="review">待验收 <span></span></button>
            </div>
            <p class="task-sr-only" id="task-history-announcement" role="status"></p>
            <div id="task-history-results"></div>
          </section>
          <aside class="workspace-context" aria-labelledby="workspace-team-title">
            <section class="workspace-roster">
              <div class="workspace-roster-head">
                <h2 id="workspace-team-title">协作成员</h2>
                <span id="workspace-roster-status"></span>
              </div>
              <ul id="workspace-roster-list"></ul>
            </section>
            <button class="workspace-approval" type="button" data-action="approvals">
              ${ICONS.bell}<span><strong id="task-approval-label">审批</strong><small>查看权限请求</small></span>${ICONS.chevronRight}
            </button>
          </aside>
        </div>
      </div>
      <dialog class="task-work" id="task-create-dialog" aria-labelledby="task-work-title">
          <header class="task-dialog-head">
            <div><h2 id="task-work-title">发起任务</h2><p id="task-dialog-project"></p></div>
            <button class="task-icon" type="button" data-action="close-compose" aria-label="关闭任务表单" title="关闭">${ICONS.close}</button>
          </header>
          <form class="task-compose" id="task-form">
            <div class="task-compose-body">
              <div class="task-editor">
                <label class="task-field-label" for="task-prompt">任务描述</label>
                <textarea id="task-prompt" autofocus maxlength="16000" rows="5" placeholder="写下要完成的工作、参考材料，以及你希望收到的结果。"></textarea>
                <ul class="task-inputs" id="task-inputs" aria-label="输入资料" hidden></ul>
                <details class="task-examples">
                  <summary>使用任务模板</summary>
                  <div class="task-example-list">
                    ${STARTERS.map((entry, index) => `<button type="button" data-starter="${index}">${entry[1]}</button>`).join("")}
                  </div>
                </details>
                <p id="task-template-feedback" class="task-template-feedback" role="status"></p>
              </div>
              <div class="task-plan">
                <fieldset class="task-modes">
                  <legend class="task-field-label">执行方式</legend>
                  <div class="task-mode-list">
                    ${Object.entries(MODES).map(([id, mode]) => `<label><input type="radio" name="task-mode" value="${id}" aria-label="${mode.label}" aria-describedby="task-mode-${id}-hint"><span><strong>${mode.label}</strong><small id="task-mode-${id}-hint">${mode.hint}</small></span></label>`).join("")}
                  </div>
                </fieldset>
                <p class="task-connect task-research-note" id="task-research-note" hidden>联网调研需要可用且获准的搜索工具。也可添加资料进行离线调研。</p>
                <div class="task-team" id="task-team"></div>
              </div>
            </div>
            <div class="task-dialog-feedback">
              <p class="task-inline-error" id="task-form-error" role="alert" hidden></p>
              <p class="task-connect task-gateway" id="task-connect" hidden><span>模型服务暂不可用。</span><button class="task-link" type="button" data-action="settings">配置模型</button></p>
            </div>
            <div class="task-compose-foot">
              <button class="task-link" type="button" data-action="attach" title="最多 3 份文本资料，每份 100 KB">${ICONS.paperclip}<span id="task-attach-label">添加资料</span></button>
              <input id="task-picker" type="file" multiple accept=".txt,.md,.csv,.json,.yaml,.yml,.log" hidden>
              ${modelPickerMarkup("task-model")}
              <kbd class="task-submit-key" aria-hidden="true">Ctrl ↵</kbd>
              <button class="task-start" id="task-submit" type="submit" aria-keyshortcuts="Control+Enter Meta+Enter">开始执行</button>
            </div>
          </form>
      </dialog>
    </div>`;
    this.dialog = this.root.querySelector("#task-create-dialog");
    this.root.querySelector(".workspace-sheet").insertBefore(this.dialog, this.root.querySelector(".workspace-deck"));
    this.composeLauncher = this.root.querySelector("[data-action=compose]");
    this.dialog.addEventListener("close", () => this.composeLauncher.setAttribute("aria-expanded", "false"));
    this.dialog.addEventListener("keydown", this.composeKeys);
    this.prompt = this.root.querySelector("#task-prompt");
    this.prompt.value = this.draft.prompt;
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
    if (this.dialog.querySelector(".modal-backdrop:not([inert])")) closeModal();
    this.dialog.close();
    this.modelPicker?.destroy();
    this.root.removeEventListener("click", this.click);
    this.root.removeEventListener("input", this.input);
    this.root.removeEventListener("change", this.change);
    this.root.removeEventListener("submit", this.submit);
    this.prompt.removeEventListener("keydown", this.shortcut);
    this.destroyed = true;
  }

  openCompose({ dock = false } = {}) {
    if (!this.dialog.open) {
      if (dock && matchMedia("(min-width: 900px)").matches) this.dialog.show();
      else this.dialog.showModal();
    }
    this.composeLauncher.setAttribute("aria-expanded", "true");
    this.prompt.focus();
  }

  composeKeys = (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || this.dialog.matches(":modal") ||
        this.dialog.querySelector(".modal-backdrop:not([inert]), .route-picker [aria-expanded=true]")) return;
    event.preventDefault();
    this.closeCompose();
  };

  closeCompose() {
    const docked = this.dialog.open && !this.dialog.matches(":modal");
    this.dialog.close();
    if (docked) this.composeLauncher.focus({ preventScroll: true });
  }

  click = async (event) => {
    const draft = this.draft;
    const button = event.target.closest("button");
    if (!button) return;
    if (button.closest(".route-picker")) return;
    const { task, action, starter, filter, removeInput, workspaceBot } = button.dataset;
    if (task) return openRoom(task).catch((err) => toast(err.message, "error"));
    if (workspaceBot) return openBot(workspaceBot);
    if (starter != null) {
      const [preset, , prompt] = STARTERS[Number(starter)];
      const hasDraft = Boolean(draft.prompt.trim());
      const present = draft.prompt.split("\n\n").includes(prompt);
      const nextPrompt = present ? draft.prompt : hasDraft ? `${draft.prompt.trimEnd()}\n\n${prompt}` : prompt;
      if (nextPrompt.length > this.prompt.maxLength) {
        this.setError("任务描述超过 16000 字，请删减后再插入模板。");
        return;
      }
      if (!hasDraft) draft.preset = preset;
      draft.prompt = nextPrompt;
      draft.requestId = null;
      this.prompt.value = nextPrompt;
      button.closest("details").open = false;
      this.root.querySelector("#task-template-feedback").textContent = present ? "该模板已在草稿中。" : "已加入草稿。";
      storeDraft(draft);
      this.setError("");
      this.prompt.focus();
      this.prompt.setSelectionRange(nextPrompt.length, nextPrompt.length);
    } else if (filter) {
      this.filter = filter;
      this.limit = 8;
    } else if (removeInput != null) {
      draft.inputs.splice(Number(removeInput), 1);
      draft.requestId = null;
      this.root.querySelector("[data-action=attach]").focus();
    } else if (action === "attach") this.root.querySelector("#task-picker").click();
    else if (action === "more") this.limit += 12;
    else if (action === "refresh") {
      if (button.getAttribute("aria-busy") === "true") return;
      button.setAttribute("aria-busy", "true");
      try { await refreshRooms(); } catch { /* the task list shows the sync error */ }
      finally { button.removeAttribute("aria-busy"); }
    }
    else if (action === "compose") this.openCompose({ dock: true });
    else if (action === "close-compose") this.closeCompose();
    else if (action === "clear-search") {
      this.query = "";
      this.filter = "all";
      this.limit = 8;
      const input = this.root.querySelector("#task-query");
      input.value = "";
      input.focus();
    }
    else if (action) {
      if (action === "settings" && this.dialog.open) this.dialog.close();
      this.actions[action]?.();
    }
    if (!this.destroyed) this.update();
  };

  input = (event) => {
    const draft = this.draft;
    if (event.target === this.prompt) {
      draft.prompt = this.prompt.value;
      this.root.querySelector("#task-template-feedback").textContent = "";
      draft.requestId = null;
      storeDraft(draft);
      this.setError("");
      this.root.querySelector("#task-submit").disabled = !draft.prompt.trim() || draft.submitting || this.loadingInputs;
      return;
    } else if (event.target.id === "task-query") {
      this.query = event.target.value.trim().toLowerCase();
      this.limit = 8;
    } else return;
    this.update();
  };

  shortcut = (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      this.prompt.form.requestSubmit();
    }
  };

  change = async (event) => {
    const draft = this.draft;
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
    const draft = this.draft;
    const prompt = draft.prompt.trim();
    if (!prompt || this.loadingInputs || draft.submitting) return;
    draft.submitting = true;
    this.setError("");
    this.update();
    try {
      draft.requestId ||= crypto.randomUUID().replaceAll("-", "");
      const id = await createWorkbenchTask({
        prompt, preset: draft.preset, inputs: draft.inputs,
        project_id: this.projectId, request_id: draft.requestId,
      });
      Object.assign(draft, { prompt: "", inputs: [], requestId: null });
      storeDraft(draft);
      if (!this.destroyed) await openRoom(id).catch((err) => toast(`任务已创建，打开失败：${err.message}`, "error"));
      else toast("任务已创建，可在原项目的任务队列中查看。", "success");
    } catch (err) {
      const message = err.message || "任务提交失败，请重试。";
      if (this.destroyed || !this.dialog.open) toast(message, "error");
      else this.setError(message);
    } finally {
      draft.submitting = false;
      emit();
    }
  };

  update() {
    const draft = this.draft;
    const project = activeProject();
    const projectName = project?.name || "默认工作区";
    this.root.querySelector("#task-project").textContent = projectName;
    this.root.querySelector("#task-dialog-project").textContent = projectName;
    const projectButton = this.root.querySelector("[data-action=project]");
    projectButton.title = project?.root_path || "切换项目目录";
    projectButton.setAttribute("aria-label", `切换项目目录，当前为${projectName}`);
    const approvalCount = pendingApprovalCount();
    this.root.querySelector("#task-approval-label").textContent = approvalCount ? `${approvalCount} 项待审批` : "权限审批";
    this.root.querySelector(".workspace-approval").classList.toggle("is-pending", approvalCount > 0);
    const model = state.settings?.model || state.health?.model;
    this.modelPicker?.update(state.models, model);
    this.root.querySelector("#task-connect").hidden = !(state.health && !state.health.gateway_ok);
    const submit = this.root.querySelector("#task-submit");
    submit.disabled = !draft.prompt.trim() || draft.submitting || this.loadingInputs;
    submit.textContent = draft.submitting ? "正在提交…" : "开始执行";
    this.prompt.readOnly = draft.submitting;
    if (this.prompt.value !== draft.prompt) this.prompt.value = draft.prompt;
    this.root.querySelector("[data-action=attach]").disabled = this.loadingInputs || draft.submitting;
    this.root.querySelector("#task-attach-label").textContent = this.loadingInputs ? "正在读取…" : "添加资料";
    this.root.querySelectorAll("[name=task-mode]").forEach((radio) => {
      radio.disabled = draft.submitting;
      radio.checked = radio.value === draft.preset;
    });
    this.root.querySelectorAll("[data-starter]").forEach((button) => { button.disabled = draft.submitting; });
    const inputList = this.root.querySelector("#task-inputs");
    inputList.hidden = !draft.inputs.length;
    const inputMarkup = draft.inputs.map((file, index) => `<li>${ICONS.file}<span>${escapeHtml(file.name)}</span><button type="button" data-remove-input="${index}" aria-label="移除 ${escapeAttr(file.name)}" ${draft.submitting ? "disabled" : ""}>${ICONS.close}</button></li>`).join("");
    if (inputMarkup !== this.inputMarkup) {
      inputList.innerHTML = inputMarkup;
      this.inputMarkup = inputMarkup;
    }
    const lead = MODES[draft.preset].lead;
    const isResearch = draft.preset === "research";
    this.root.querySelector("#task-research-note").hidden = !isResearch;
    const team = draft.preset === "operate" ? ["boss"] : isResearch ? ["boss", "explore", "planner", "reviewer", "librarian"]
      : [...new Set(["boss", lead, "librarian", "reviewer"])];
    const teamMarkup = `<span class="task-field-label">执行团队</span><ul>${team.map((id) =>
      `<li>${avatar(id, 16)}${escapeHtml(profileFor(id, state.botsById[id]).name)}</li>`).join("")}</ul>`;
    if (teamMarkup !== this.teamMarkup) {
      this.root.querySelector("#task-team").innerHTML = teamMarkup;
      this.teamMarkup = teamMarkup;
    }
    const rooms = workspaceTasks(project?.id);
    const tasks = rooms.map((room) => ({ room, status: taskStatus(room) }));
    const needsReview = tasks.filter(({ status }) => TASK_GROUPS[0].states.includes(status)).length;
    const activeCount = tasks.filter(({ status }) => TASK_GROUPS[1].states.includes(status)).length;
    this.root.querySelector("#workspace-summary").textContent = state.roomsLoading ? "正在同步项目任务…"
      : needsReview ? `${needsReview} 项任务需要关注，${activeCount} 项正在推进。`
      : activeCount ? `${activeCount} 项任务正在推进。`
      : rooms.length ? "当前没有需要处理的任务。" : "在这里调度任务、跟进进度和验收交付。";
    this.renderRoster(rooms);
    this.renderHistory(tasks);
  }

  renderRoster(rooms) {
    const active = new Set(rooms.flatMap((room) => activeMembers(room.room_id).map(({ id }) => id)));
    const roster = state.bots.filter(({ id }) => id !== "ChiefRouter")
      .sort((a, b) => Number(active.has(b.id)) - Number(active.has(a.id)));
    this.root.querySelector("#workspace-roster-status").textContent = active.size ? `${active.size} 位执行中` : `${roster.length} 位成员`;
    const markup = roster.map(({ id }) => {
      const profile = profileFor(id, state.botsById[id]);
      const working = active.has(id);
      return `<li><button type="button" class="workspace-member" data-workspace-bot="${escapeAttr(id)}">
        ${avatar(id, 32)}<span class="workspace-member-identity"><strong>${escapeHtml(profile.name)}</strong>
        ${profile.role && profile.role !== profile.name ? `<small>${escapeHtml(profile.role)}</small>` : ""}</span>
        ${working ? '<span class="workspace-member-working">执行中</span>' : ICONS.chevronRight}
      </button></li>`;
    }).join("");
    if (markup === this.rosterMarkup) return;
    const list = this.root.querySelector("#workspace-roster-list");
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.workspaceBot : null;
    list.innerHTML = markup || '<li class="workspace-roster-empty">暂无协作成员</li>';
    this.rosterMarkup = markup;
    if (focused) Array.from(list.querySelectorAll("[data-workspace-bot]"))
      .find((button) => button.dataset.workspaceBot === focused)?.focus({ preventScroll: true });
  }

  renderHistory(tasks) {
    const matching = tasks.filter(({ room }) => !this.query ||
      `${roomTitle(room)} ${taskModeLabel(room)}`.toLowerCase().includes(this.query));
    const buckets = { all: matching, active: [], waiting: [], review: [] };
    for (const task of matching) {
      if (TASK_GROUPS[1].states.includes(task.status)) buckets.active.push(task);
      if (task.status === "waiting") buckets.waiting.push(task);
      if (task.status === "ready") buckets.review.push(task);
    }
    this.root.querySelectorAll("[data-filter]").forEach((button) => {
      const filter = button.dataset.filter;
      button.setAttribute("aria-pressed", String(filter === this.filter));
      const count = button.querySelector("span");
      const value = state.roomsLoading ? "…" : String(buckets[filter].length);
      if (count.textContent !== value) count.textContent = value;
    });
    const visible = buckets[this.filter];
    const rowHTML = ({ room, status }) => {
      const members = room.members || [];
      const names = members.map((id) => profileFor(id, state.botsById[id]).name);
      return `<li>
      <button type="button" class="task-history-row" data-task="${escapeAttr(room.room_id)}">
        <span class="workspace-task-icon is-${status}" aria-hidden="true">${status === "accepted" ? ICONS.checkCircle : status === "waiting" ? ICONS.bell : ICONS.file}</span>
        <span class="task-history-copy"><strong>${escapeHtml(roomTitle(room))}</strong>
          <span class="task-history-mode">${taskModeLabel(room)}${room.updated_at ? `<span>${escapeHtml(relTime(room.updated_at))}</span>` : ""}</span></span>
        ${names.length ? `<span class="workspace-members-stack" aria-label="协作成员：${escapeAttr(names.join("、"))}" title="${escapeAttr(names.join("、"))}">
          ${members.slice(0, 3).map((id) => avatar(id, 23)).join("")}${members.length > 3 ? `<small>+${members.length - 3}</small>` : ""}</span>` : ""}
        <span class="workspace-task-state">${taskStatusHTML(room)}</span>
        <span class="workspace-task-open" aria-hidden="true">${ICONS.chevronRight}</span>
      </button></li>`;
    };
    let remaining = this.limit;
    const sections = TASK_GROUPS.map(({ label, states, priority }) => {
      const group = visible.filter(({ status }) => states.includes(status));
      if (priority) group.sort((a, b) => states.indexOf(a.status) - states.indexOf(b.status));
      const rows = group.slice(0, remaining).map(rowHTML).join("");
      remaining -= Math.min(remaining, group.length);
      return rows ? `<section class="workspace-task-group"><h3>${label}<span>${group.length}</span></h3><ul>${rows}</ul></section>` : "";
    }).join("");
    const error = state.roomsError ? '<p class="task-history-empty" role="status">任务列表同步失败，请刷新重试。</p>' : "";
    const filtered = this.query || this.filter !== "all";
    const empty = filtered ? '<strong>没有符合条件的任务</strong><button type="button" class="task-link" data-action="clear-search">清除筛选</button>'
      : `<span class="workspace-empty-icon" aria-hidden="true">${ICONS.layers}</span><strong>这个项目还没有任务</strong>
        <p>写下目标，选择协作方式。任务进度和交付会汇集在这里。</p><button type="button" class="task-link workspace-secondary" data-action="compose">${ICONS.plus}发起第一个任务</button>`;
    const statusText = state.roomsLoading ? "正在读取任务…" : `${visible.length} 项任务`;
    const announcement = this.root.querySelector("#task-history-announcement");
    if (announcement.textContent !== statusText) announcement.textContent = statusText;
    const markup = error + (sections ? sections
      : error ? "" : `<div class="task-history-empty">${state.roomsLoading ? statusText : empty}</div>`) +
      (visible.length > this.limit ? '<button type="button" class="task-link task-more" data-action="more">显示更多任务</button>' : "");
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
