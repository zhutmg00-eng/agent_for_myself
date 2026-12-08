import { api } from "../api.js";
import { emit, openWorkspace, projectById, roomTitle, state, subscribe } from "../store.js";
import { avatar, escapeHtml, profileFor } from "../avatars.js";
import { escapeAttr, fileName, ICONS, toast } from "../ui.js";
import { GroupView, openFilePreview } from "./group.js";
import { taskModeLabel, taskStatus, taskStatusHTML } from "./workspace.js";

function fileRows(roomId, files, downloadable) {
  return `<ul class="task-artifact-list">${files.map((file) => `<li>
    <button class="task-artifact" type="button" data-preview="${escapeAttr(file.file_id)}">
      ${ICONS.file}<span><strong>${escapeHtml(fileName(file.path))}</strong><small>${escapeHtml(file.description || file.path)}</small></span>
    </button>
    ${downloadable ? `<a class="task-icon" href="${escapeAttr(api.taskArtifactUrl(roomId, file.file_id))}" download aria-label="下载 ${escapeAttr(fileName(file.path))}" title="下载文件">${ICONS.download}</a>` : ""}
  </li>`).join("")}</ul>`;
}

export class TaskView {
  constructor(root, roomId, actions) {
    this.root = root;
    this.roomId = roomId;
    this.actions = actions;
  }

  mount() {
    this.root.innerHTML = `<div class="task-layout">
      <header class="task-detail-header" id="task-detail-header"></header>
      <div class="task-detail-body">
        <div class="task-conversation" id="task-conversation"></div>
        <aside class="task-detail-panel" id="task-detail-panel" aria-label="任务详情"></aside>
      </div>
    </div>`;
    this.header = this.root.querySelector("#task-detail-header");
    this.panel = this.root.querySelector("#task-detail-panel");
    this.conversation = new GroupView(this.root.querySelector("#task-conversation"), { task: true });
    this.conversation.mount(this.roomId);
    this.root.addEventListener("click", this.click);
    document.addEventListener("keydown", this.keydown);
    this.unsub = subscribe(() => this.update());
    this.update();
  }

  destroy() {
    this.destroyed = true;
    this.unsub?.();
    this.conversation?.destroy();
    this.root.removeEventListener("click", this.click);
    document.removeEventListener("keydown", this.keydown);
  }

  keydown = (event) => {
    if (event.key === "Escape" && this.panel.classList.contains("is-expanded") && !document.querySelector(".modal-backdrop")) {
      const toggle = this.header.querySelector("[data-task-action=details]");
      if (toggle && toggle.offsetWidth > 0) {
        this.setPanelOpen(false);
        toggle.focus();
      }
    }
  };

  setPanelOpen(open) {
    this.panel.classList.toggle("is-expanded", open);
    this.header.querySelector("[data-task-action=details]")?.setAttribute("aria-expanded", String(open));
    if (open) this.panel.querySelector("button")?.focus();
  }

  click = async (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const { taskAction, taskTab, preview } = button.dataset;
    if (taskTab) this.tab = taskTab;
    else if (preview) {
      const file = (state.files[this.roomId] || []).find((entry) => entry.file_id === preview);
      if (file) openFilePreview(this.roomId, file.file_id, file.path);
      return;
    } else if (taskAction === "home") return openWorkspace();
    else if (taskAction === "details") {
      this.setPanelOpen(!this.panel.classList.contains("is-expanded"));
      return;
    } else if (taskAction === "members") {
      state.inspector = { type: "group", id: this.roomId, tab: "members" };
      document.dispatchEvent(new CustomEvent("ah:inspector", { detail: state.inspector }));
      return;
    } else if (taskAction === "approvals") return this.actions.approvals();
    else if (taskAction === "accept") {
      if (this.accepting) return;
      this.accepting = true;
      this.update();
      try {
        const reply = await api.acceptWorkbenchTask(this.roomId);
        const room = state.roomById[this.roomId];
        if (room?.settings?.workbench?.state === "ready") room.settings.workbench = reply.settings.workbench;
        emit();
      } catch (err) {
        toast(err.message || "无法记录验收结果", "error");
      } finally {
        this.accepting = false;
      }
    } else return;
    if (!this.destroyed) this.update();
  };

  update() {
    const room = state.roomById[this.roomId];
    if (!room) return;
    const status = taskStatus(room);
    const project = projectById(room.project_id);
    const expanded = this.panel.classList.contains("is-expanded");
    const header = `<div>
        <button class="task-link task-back" type="button" data-task-action="home">返回工作台</button>
        <h1>${escapeHtml(roomTitle(room))}</h1>
        <div class="task-detail-meta"><span>${escapeHtml(project?.name || "本地项目")}</span><span>${taskModeLabel(room)}</span>${taskStatusHTML(room)}</div>
      </div>
      <div class="task-detail-actions">
        <button class="task-link task-panel-toggle" type="button" data-task-action="details" aria-controls="task-detail-panel" aria-expanded="${expanded}">查看详情</button>
        ${status === "ready" ? `<button class="task-start task-accept" type="button" data-task-action="accept" ${this.accepting ? "disabled" : ""}>${ICONS.check}标记已验收</button>` : ""}
      </div>`;
    if (header !== this.headerMarkup) {
      this.headerMarkup = header;
      this.header.innerHTML = header;
    }

    const files = state.files[this.roomId] || [];
    const inputs = files.filter((file) => file.tags?.includes("workbench-input"));
    const outputs = files.filter((file) => !file.tags?.includes("workbench-input"));
    const tab = this.tab || ((status === "ready" || status === "accepted") && outputs.length ? "files" : "progress");
    const approvals = (state.approvals.approvals || []).filter((request) => request.room_id === this.roomId);
    const issue = room.settings?.workbench?.error;
    const content = `<div class="task-detail-tabs" role="group" aria-label="任务详情视图">
        <button type="button" data-task-tab="progress" aria-pressed="${tab === "progress"}">执行进度</button>
        <button type="button" data-task-tab="files" aria-pressed="${tab === "files"}">交付物${outputs.length ? ` (${outputs.length})` : ""}</button>
      </div>
      <div class="task-detail-scroll">
        ${approvals.length ? `<button type="button" class="task-approval-callout" data-task-action="approvals">${ICONS.bell}<span>需要审批 (${approvals.length})</span>${ICONS.chevronRight}</button>` : ""}
        ${issue ? `<p class="task-notice" role="status">${escapeHtml(issue)}。可以补充要求并再次执行。</p>`
          : status === "interrupted" ? '<p class="task-notice">本地服务重启，上一回合中断。可以在下方发送消息继续。</p>' : ""}
        ${tab === "files"
          ? `<h2>交付物</h2>${outputs.length ? fileRows(this.roomId, outputs, true) : '<p class="task-panel-empty">团队交付的文件会显示在这里。</p>'}
            ${inputs.length ? `<h2>输入资料</h2>${fileRows(this.roomId, inputs, false)}` : ""}`
          : this.progressHTML(room, status)}
      </div>`;
    if (content !== this.panelMarkup) {
      const focus = this.panel.contains(document.activeElement) ? document.activeElement.dataset.taskTab : null;
      this.panelMarkup = content;
      this.panel.innerHTML = content;
      if (focus) this.panel.querySelector(`[data-task-tab="${focus}"]`)?.focus({ preventScroll: true });
    }
  }

  progressHTML(room, status) {
    const activities = state.activity[this.roomId];
    const messages = state.messages[this.roomId] || [];
    const latest = messages.slice(messages.findLastIndex((message) => message.speaker === "user") + 1);
    const assignments = latest.filter((message) => message.type === "assign");
    return `<h2>本轮步骤</h2>
      ${assignments.length ? `<ol class="task-steps">${assignments.map((step) => {
        const active = activities?.typing.has(step.member);
        const replied = latest.slice(latest.indexOf(step) + 1).some((message) => message.speaker === step.member);
        const progress = active ? "执行中" : replied ? "已回复" : ["running", "waiting"].includes(status) ? "待执行" : "待核对";
        return `<li><div><strong>${escapeHtml(profileFor(step.member, state.botsById[step.member]).name)}</strong><span>${progress}</span></div><p>${escapeHtml(step.task)}</p></li>`;
      }).join("")}</ol>` : `<p class="task-panel-empty">${["queued", "running", "waiting"].includes(status) ? "等待协调员分派步骤。" : "本轮未记录分派步骤。"}</p>`}
      <div class="task-roster-head"><h2>执行团队</h2><button class="task-link" type="button" data-task-action="members">成员与模型</button></div>
      <ul class="task-roster">${room.members.map((id) => {
        const profile = profileFor(id, state.botsById[id]);
        return `<li>${avatar(id, 26)}<strong>${escapeHtml(profile.name)}</strong><span>${activities?.typing.has(id) ? "执行中" : escapeHtml(profile.role)}</span></li>`;
      }).join("")}</ul>`;
  }
}
