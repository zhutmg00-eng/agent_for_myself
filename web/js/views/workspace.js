import {
  activeProject, openChief, openRoom, pendingApprovalCount,
  refreshApprovals, refreshHealth, refreshModels, refreshProjects, refreshRooms,
  roomTitle, sortedRooms, state,
} from "../store.js";
import { escapeHtml, groupAvatar, profileFor } from "../avatars.js";
import { escapeAttr, ICONS, relTime, toast } from "../ui.js";

const POLICY = { shared: "共享上下文", summary: "仅共享摘要", isolated: "上下文隔离" };
const MODE = { smart: "智能审批", ask: "严格审批", yolo: "宽松模式" };

function roomRow(room) {
  const id = room.room_id;
  const running = state.activity[id]?.round;
  return `<li>
    <button class="workspace-room" type="button" data-room="${escapeAttr(id)}">
      ${groupAvatar(room, 32, state.botsById)}
      <span class="workspace-row-copy">
        <strong>${escapeHtml(roomTitle(room))}</strong>
        <span>${room.members.length} 位成员 · ${POLICY[room.context_policy]}</span>
      </span>
      <span class="workspace-room-time ${running ? "is-live" : ""}">${running ? "执行中" : (room.updated_at ? escapeHtml(relTime(room.updated_at)) : "—")}</span>
      ${ICONS.chevronRight}
    </button>
  </li>`;
}

function metric(label, value, action = "") {
  return `<div class="workspace-metric">
    ${action ? `<button data-workspace-action="${action}" type="button">` : "<div>"}
      <span>${label}</span>
      <strong>${value}</strong>
    ${action ? "</button>" : "</div>"}
  </div>`;
}

export class WorkspaceView {
  constructor(root, actions) {
    this.root = root;
    this.actions = actions;
    this.markup = "";
    this.refreshing = false;
  }

  mount() {
    this.root.addEventListener("click", this.onClick);
    this.update();
  }

  destroy() {
    this.root.removeEventListener("click", this.onClick);
    this.destroyed = true;
  }

  onClick = async (event) => {
    const room = event.target.closest("[data-room]");
    if (room) {
      await openRoom(room.dataset.room).catch((err) => toast(err.message, "error"));
      return;
    }
    const action = event.target.closest("[data-workspace-action]")?.dataset.workspaceAction;
    if (action === "chief") openChief();
    else if (action === "refresh") {
      if (this.refreshing) return;
      this.refreshing = true;
      this.update();
      try {
        await Promise.all([
          refreshRooms().catch(() => {}),
          refreshApprovals(""),
          refreshModels({ refresh: true }).finally(refreshHealth),
          refreshProjects().catch(() => {
            if (!this.destroyed) toast("无法刷新项目列表", "error");
          }),
        ]);
      } finally {
        this.refreshing = false;
        if (!this.destroyed) this.update();
      }
    } else if (action) this.actions[action]?.();
  };

  update() {
    const project = activeProject();
    const rooms = sortedRooms().filter((room) => room.project_id === project?.id ||
      (!room.project_id && (!project || project.id === "default-workspace")));
    const running = rooms.filter((room) => state.activity[room.room_id]?.round).length;
    const approval = state.approvals;
    const pending = approval.at ? pendingApprovalCount() : "—";
    const requests = approval.roomId ? [] : approval.approvals.slice(0, 3);
    const health = state.health;
    const services = [
      ["实时事件", state.connected ? "已连接" : "重连中", state.connected ? "good" : "warn"],
      ["智能体内核", health?.wiring?.engine === "ok" ? "就绪" : health ? "未就绪" : "—", health?.wiring?.engine === "ok" ? "good" : "muted"],
      ["模型网关", health ? (health.gateway_ok ? "已连接" : "不可用") : "—", health ? (health.gateway_ok ? "good" : "warn") : "muted"],
      ["审批模式", MODE[approval.mode] || "—", approval.mode === "yolo" ? "warn" : "muted"],
    ];

    const markup = `<div class="workspace">
      <header class="workspace-head">
        <div>
          <h1>工作台</h1>
          <div class="workspace-scope">${ICONS.folder}<button data-workspace-action="project" type="button" title="切换项目">${escapeHtml(project?.name || "默认工作区")}</button>
            ${project?.git_branch ? `<span class="workspace-branch">${escapeHtml(project.git_branch)}</span>` : ""}
          </div>
        </div>
        <div class="workspace-actions">
          <button class="btn" type="button" data-workspace-action="chief">打开 Chief</button>
          <button class="btn primary" type="button" data-workspace-action="create">${ICONS.plus}新建群聊</button>
        </div>
      </header>

      <div class="workspace-metrics" aria-label="协作概况">
        ${metric("项目群聊", state.roomsLoaded && !state.roomsError ? rooms.length : "—")}
        ${metric("执行中的群聊", state.connected && state.roomsLoaded && !state.roomsError ? running : "—")}
        ${metric("全局待审批", pending, "approvals")}
      </div>

      <div class="workspace-columns">
        <section class="workspace-panel" aria-labelledby="workspace-rooms">
          <header><h2 id="workspace-rooms">最近群聊</h2><button class="workspace-link" type="button" data-workspace-action="search">搜索群聊</button></header>
          ${state.roomsError ? '<p class="workspace-note" role="status">群聊列表同步失败，请刷新状态。</p>' : ""}
          ${rooms.length ? `<ul class="workspace-list">${rooms.slice(0, 6).map(roomRow).join("")}</ul>`
            : state.roomsError ? "" : '<p class="workspace-note">当前项目还没有群聊。在群里为智能体分派任务、共享文件并查看执行进度。</p>'}
        </section>
        <section class="workspace-panel" aria-labelledby="workspace-approvals">
          <header><h2 id="workspace-approvals">审批队列</h2><button class="workspace-link" type="button" data-workspace-action="approvals">打开审批</button></header>
          ${approval.error ? '<p class="workspace-note" role="status">审批队列同步失败，请刷新状态。</p>' : ""}
          ${requests.length ? `<ul class="workspace-list">${requests.map((request) => `
            <li class="workspace-request">
              <strong>${escapeHtml(request.tool || "工具请求")}</strong>
              <span>${escapeHtml(request.bot_id ? profileFor(request.bot_id, state.botsById[request.bot_id]).name : "智能体")}</span>
            </li>`).join("")}</ul>`
            : approval.error ? "" : `<p class="workspace-note">${pending === 0 ? "暂无待处理的审批。" : pending === "—" ? "正在读取审批请求。" : "请在审批面板查看待处理的工具请求。"}</p>`}
        </section>
      </div>

      <section class="workspace-panel workspace-system" aria-labelledby="workspace-system">
        <header>
          <h2 id="workspace-system">运行环境</h2>
          <button class="workspace-link" type="button" data-workspace-action="refresh" aria-disabled="${this.refreshing}">${this.refreshing ? "刷新中…" : "刷新状态"}</button>
        </header>
        ${state.error ? '<p class="workspace-note" role="status">无法读取本地服务状态。请检查服务并重试。</p>' : ""}
        <dl class="workspace-health">${services.map(([label, value, tone]) => `
          <div><dt>${label}</dt><dd class="is-${tone}">${value}</dd></div>`).join("")}</dl>
        <footer>
          <span class="workspace-path" title="${escapeAttr(project?.root_path || health?.workspace_root || "")}">${escapeHtml(project?.root_path || health?.workspace_root || "工作目录不可用")}</span>
          <button class="workspace-link" type="button" data-workspace-action="settings">工作台设置</button>
        </footer>
      </section>
    </div>`;
    if (markup === this.markup) return;
    const focused = this.root.contains(document.activeElement) ? document.activeElement.dataset : null;
    this.markup = markup;
    this.root.innerHTML = markup;
    if (focused) {
      const candidates = this.root.querySelectorAll("[data-workspace-action], [data-room]");
      Array.from(candidates).find((el) => focused.room
        ? el.dataset.room === focused.room
        : el.dataset.workspaceAction === focused.workspaceAction)?.focus({ preventScroll: true });
    }
  }
}
