import { startUpdateNotifications } from "./updates.js";
/* App shell: sidebar, rail tooltips, routing, inspector, command search, shortcuts. */

import {
  state, boot, subscribe, openRoom, openChief, openBot, openWorkspace, createRoom,
  roomLastPreview, roomTitle, profileOf,
  sortedRooms, refreshHealth, pendingApprovalCount, applyTheme,
  activeProject, activateProject, dmLastPreview, toggleInspector,
} from "./store.js";
import { avatar, groupAvatar, profileFor, escapeHtml, brandMarkSvg } from "./avatars.js";
import {
  ICONS, $, $$, toast, openModal, closeModal, formatTokens, escapeAttr, debounce, roomSkeletonHTML,
} from "./ui.js";
import { ChiefView, chiefInspectorHTML } from "./views/chief.js";
import { GroupView, groupInspectorHTML, bindGroupInspector } from "./views/group.js";
import { BotView } from "./views/bot.js";
import { WorkspaceView, taskStatusHTML, workspaceTasks } from "./views/workspace.js";
import { TaskView } from "./views/task.js";
import { openSettings } from "./views/settings.js";
import { openProjectModal, projectInspectorHTML, bindProjectInspector } from "./views/projects.js";
import { setMentionColorizer } from "./markdown.js";
import { formatModelShort } from "./models.js";

let currentView = null;
let currentKey = "";
let inspectorKey = "";
let inspectorSig = "";
let railTooltipEl = null;
let roomsWereSkeleton = false;

const SIDEBAR_STORAGE_KEY = "agent_fusion:sidebar_mode";

const els = {};

function cacheEls() {
  els.app = $("#app");
  els.sidebar = $("#sidebar");
  els.btnToggleSidebar = $("#btn-toggle-sidebar");
  els.sideConnBadge = $("#side-conn-badge");
  els.sideConnDot = $("#side-conn-dot");
  els.sideConnText = $("#side-conn-text");
  els.btnThemeToggle = $("#btn-theme-toggle");
  els.roomList = $("#room-list");
  els.botList = $("#bot-list");
  els.roomEmpty = $("#room-empty");
  els.chiefCard = $("#chief-card");
  els.chiefOrb = $("#chief-orb");
  els.view = $("#view");
  els.inspector = $("#inspector");
  els.tbTitle = $("#tb-title");
  els.connPill = $("#conn-pill");
  els.connText = $("#conn-text");
  els.footUsage = $("#foot-usage");
  els.footModel = $("#foot-model");
  els.approvalBadge = $("#approval-badge");
  els.btnProjectSwitch = $("#btn-project-switch");
  els.btnProjectFiles = $("#btn-project-files");
  els.projSwName = $("#proj-sw-name");
  els.projSwPath = $("#proj-sw-path");
}

function initSidebarMode() {
  let mode = "expanded";
  try {
    mode = localStorage.getItem(SIDEBAR_STORAGE_KEY) || (window.innerWidth < 900 ? "rail" : "expanded");
  } catch (_) {}
  setSidebarMode(mode, false);
}

function setSidebarMode(mode, persist = true) {
  const isRail = mode === "rail";
  els.sidebar?.classList.toggle("is-rail", isRail);
  if (els.sidebar) els.sidebar.dataset.mode = mode;
  if (els.btnToggleSidebar) {
    els.btnToggleSidebar.setAttribute("aria-expanded", isRail ? "false" : "true");
    els.btnToggleSidebar.title = isRail ? "展开侧边栏（Ctrl+B）" : "折叠侧边栏（Ctrl+B）";
  }
  hideRailTooltip();
  if (persist) {
    try { localStorage.setItem(SIDEBAR_STORAGE_KEY, mode); } catch (_) {}
  }
}

function toggleSidebar() {
  const isRail = els.sidebar?.classList.contains("is-rail");
  setSidebarMode(isRail ? "expanded" : "rail");
}

function showRailTooltip(target) {
  if (!els.sidebar?.classList.contains("is-rail")) return;
  const text = target?.getAttribute("data-tooltip") || target?.getAttribute("title");
  if (!text) return;
  if (!railTooltipEl) {
    railTooltipEl = document.createElement("div");
    railTooltipEl.className = "rail-tooltip";
    document.body.appendChild(railTooltipEl);
  }
  const rect = target.getBoundingClientRect();
  railTooltipEl.textContent = text;
  railTooltipEl.style.left = `${rect.right + 10}px`;
  railTooltipEl.style.top = `${rect.top + rect.height / 2}px`;
  railTooltipEl.style.transform = "translateY(-50%)";
  railTooltipEl.classList.add("is-visible");
}

function hideRailTooltip() {
  if (railTooltipEl) railTooltipEl.classList.remove("is-visible");
}

function bindRailTooltips() {
  if (!els.sidebar) return;
  els.sidebar.addEventListener("pointerenter", (ev) => {
    const target = ev.target.closest?.("[data-tooltip]");
    if (target) showRailTooltip(target);
  }, true);
  els.sidebar.addEventListener("pointerleave", (ev) => {
    if (ev.target.closest?.("[data-tooltip]")) hideRailTooltip();
  }, true);
  els.sidebar.addEventListener("scroll", hideRailTooltip, true);
}

function openProjectFiles() {
  const project = activeProject();
  if (!project) return openProjectModal();
  toggleInspector("project", project.id);
  renderInspector(true);
}

function bindShell() {
  $("#skip-content").addEventListener("click", (event) => {
    event.preventDefault();
    $("#main").focus();
  });
  initSidebarMode();
  bindRailTooltips();
  els.btnToggleSidebar?.addEventListener("click", toggleSidebar);
  const mobile = window.matchMedia("(max-width: 780px)");
  const menuButton = $("#btn-mobile-menu");
  const scrim = $("#mobile-scrim");
  const closeMobileMenu = (restoreFocus = false) => {
    els.app.classList.remove("has-mobile-nav");
    menuButton.setAttribute("aria-expanded", "false");
    menuButton.setAttribute("aria-label", "打开导航");
    $("#main").inert = false;
    scrim.hidden = true;
    if (restoreFocus) menuButton.focus();
  };
  const syncMobileMenu = () => {
    menuButton.hidden = !mobile.matches;
    closeMobileMenu();
    if (mobile.matches) setSidebarMode("expanded", false);
    else initSidebarMode();
  };
  syncMobileMenu();
  mobile.addEventListener("change", syncMobileMenu);
  menuButton.addEventListener("click", () => {
    if (els.app.classList.contains("has-mobile-nav")) {
      closeMobileMenu(true);
      return;
    }
    els.app.classList.add("has-mobile-nav");
    menuButton.setAttribute("aria-expanded", "true");
    menuButton.setAttribute("aria-label", "关闭导航");
    $("#main").inert = true;
    scrim.hidden = false;
    $("#btn-workspace").focus();
  });
  scrim.addEventListener("click", () => closeMobileMenu(true));
  els.sidebar.addEventListener("click", (ev) => {
    if (mobile.matches && ev.target.closest("button")) closeMobileMenu(true);
  }, true);
  $("#btn-workspace").addEventListener("click", openWorkspace);
  els.chiefCard.addEventListener("click", () => openChief());
  $("#btn-new").addEventListener("click", focusNewTask);
  $("#btn-new-room").addEventListener("click", openNewGroup);
  $("#btn-settings").addEventListener("click", () => openSettings());
  $("#btn-usage").addEventListener("click", () => openSettings({ tab: "usage" }));
  $("#btn-search").addEventListener("click", openSearch);
  els.btnProjectSwitch?.addEventListener("click", () => openProjectModal());
  els.btnProjectFiles?.addEventListener("click", openProjectFiles);
  $("#btn-manage-projects").addEventListener("click", () => openProjectModal());
  $("#workspace-projects").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-workspace-project]");
    if (!button || button.getAttribute("aria-busy") === "true") return;
    const id = button.dataset.workspaceProject;
    button.setAttribute("aria-busy", "true");
    try {
      if (id !== activeProject()?.id) await activateProject(id);
      openWorkspace();
    } catch (error) {
      toast(error.message || "无法切换项目", "error");
    } finally {
      button.removeAttribute("aria-busy");
    }
  });
  els.btnThemeToggle?.addEventListener("click", () => {
    const next = state.theme === "dark" ? "light" : "dark";
    applyTheme(next);
  });

  els.roomList.addEventListener("click", (ev) => {
    const row = ev.target.closest("[data-room-id]");
    if (row) openRoom(row.dataset.roomId);
  });
  $("#sidebar-tasks").addEventListener("click", (ev) => {
    const id = ev.target.closest("[data-sidebar-task]")?.dataset.sidebarTask;
    if (id) openRoom(id).catch((err) => toast(err.message, "error"));
  });
  els.botList.addEventListener("click", (ev) => {
    const row = ev.target.closest("[data-bot-id]");
    if (row) openBot(row.dataset.botId);
  });

  document.addEventListener("ah:inspector", () => renderInspector(true));
  document.addEventListener("ah:settings", (ev) => openSettings(ev.detail || {}));

  document.addEventListener("keydown", (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    const mod = ev.ctrlKey || ev.metaKey;
    const key = ev.key.toLowerCase();
    if (mod && ["k", "b", ","].includes(key)) {
      const dispatch = $("#task-create-dialog[open]");
      if (dispatch) {
        closeModal();
        dispatch.close();
      }
    }
    if (mod && key === "k") { ev.preventDefault(); openSearch(); }
    if (mod && key === "n") { ev.preventDefault(); focusNewTask(); }
    if (mod && key === "b") { ev.preventDefault(); mobile.matches ? menuButton.click() : toggleSidebar(); }
    if (mod && key === ",") { ev.preventDefault(); openSettings(); }
    if (ev.key === "Escape" && els.app.classList.contains("has-mobile-nav")) {
      ev.preventDefault();
      closeMobileMenu(true);
      return;
    }
    if (ev.key === "Escape" && state.inspector && !document.querySelector(".modal-backdrop")) {
      state.inspector = null;
      renderInspector(true);
      document.dispatchEvent(new CustomEvent("ah:inspector", { detail: null }));
    }
  });

  const hw = window.harnessWindow;
  if (hw?.isElectron) {
    $("#win-btns").hidden = false;
    $("#win-min").addEventListener("click", () => hw.minimize());
    $("#win-max").addEventListener("click", () => hw.maximizeToggle());
    $("#win-close").addEventListener("click", () => hw.close());
  }
}

function renderRoomList() {
  if (!els.roomList) return;
  const rooms = sortedRooms().filter((room) => !room.settings?.workbench);
  const isLoading = Boolean(state.roomsLoading) && rooms.length === 0;
  if (isLoading) {
    els.roomList.setAttribute("aria-busy", "true");
    els.roomList.classList.add("is-loading");
    if (els.roomEmpty) els.roomEmpty.hidden = true;
    if (!roomsWereSkeleton || !els.roomList.querySelector(".room-skeleton-row")) {
      els.roomList.innerHTML = roomSkeletonHTML(4);
    }
    roomsWereSkeleton = true;
    return;
  }

  const animateIn = roomsWereSkeleton;
  roomsWereSkeleton = false;
  els.roomList.removeAttribute("aria-busy");
  els.roomList.classList.remove("is-loading");
  if (els.roomEmpty) els.roomEmpty.hidden = rooms.length > 0;
  els.roomList.innerHTML = rooms.map((room, idx) => {
    const active = state.view.type === "group" && state.view.id === room.room_id;
    const preview = roomLastPreview(room.room_id);
    const owner = profileOf(room.owner_id);
    const unread = state.unread[room.room_id] || 0;
    const sub = (room.parent_room_id ? "小群 · " : "") + (preview || `${(room.members || []).length} 位成员 · 群主 ${owner.name}`);
    const enterCls = animateIn ? " is-entering" : "";
    const enterStyle = animateIn ? ` style="--row-i:${Math.min(idx, 6)}"` : "";
    return `<button class="room-row${active ? " is-active" : ""}${enterCls}"${enterStyle} data-room-id="${escapeAttr(room.room_id)}" data-tooltip="${escapeAttr(roomTitle(room))}" title="${escapeAttr(roomTitle(room))}">
      ${groupAvatar(room, 32, state.botsById)}
      <span class="room-copy"><span class="room-name">${escapeHtml(roomTitle(room))}</span><span class="room-sub">${escapeHtml(sub)}</span></span>
      ${unread ? `<span class="room-unread">${unread > 99 ? "99+" : unread}</span>` : ""}
    </button>`;
  }).join("");
}

function renderSidebar() {
  const chief = profileFor("ChiefRouter", state.botsById.ChiefRouter);
  els.chiefOrb.innerHTML = avatar("ChiefRouter", 34);
  els.chiefCard.classList.toggle("is-active", state.view.type === "chief");
  els.chiefCard.querySelector(".chief-name").textContent = chief.name;
  els.chiefCard.querySelector(".chief-role").textContent = chief.role;
  els.chiefCard.setAttribute("aria-label", [chief.name, chief.role].filter(Boolean).join(" "));

  const curProj = activeProject();
  const projects = $("#workspace-projects");
  const projectsMarkup = state.projects.map((project) => `
    <button class="workspace-project-row" type="button" data-workspace-project="${escapeAttr(project.id)}"
      title="${escapeAttr(project.root_path || project.name)}"${project.id === curProj?.id ? ' aria-current="true"' : ""}>
      ${ICONS.folder}<span>${escapeHtml(project.name)}</span>
    </button>`).join("");
  if (projectsMarkup !== projects.dataset.markup) {
    const focused = projects.contains(document.activeElement) ? document.activeElement.dataset.workspaceProject : null;
    projects.innerHTML = projectsMarkup;
    projects.dataset.markup = projectsMarkup;
    if (focused) Array.from(projects.querySelectorAll("[data-workspace-project]"))
      .find((button) => button.dataset.workspaceProject === focused)?.focus({ preventScroll: true });
  }
  if (els.projSwName) {
    els.projSwName.textContent = curProj?.name || "默认工作区";
  }
  if (els.projSwPath) {
    const pathText = curProj?.root_path || state.health?.workspace_root || "点击绑定本地目录";
    els.projSwPath.textContent = curProj?.git_branch ? `${curProj.git_branch} · ${pathText}` : pathText;
  }
  if (els.btnProjectSwitch && curProj) {
    els.btnProjectSwitch.setAttribute("data-tooltip", `当前项目：${curProj.name} (${curProj.root_path})`);
    els.btnProjectSwitch.title = `${curProj.name} · ${curProj.root_path}`;
  }
  if (els.btnProjectFiles) {
    const filesOpen = state.inspector?.type === "project";
    els.btnProjectFiles.classList.toggle("is-active", filesOpen);
  }

  renderRoomList();
  const sidebarTasks = $("#sidebar-tasks");
  const taskMarkup = workspaceTasks(curProj?.id).slice(0, state.view.type === "workspace" ? 4 : 8).map((room) => `
    <button class="task-side-row" type="button" data-sidebar-task="${escapeAttr(room.room_id)}"
      title="${escapeAttr(roomTitle(room))}"
      ${state.view.id === room.room_id ? 'aria-current="page"' : ""}>
      ${ICONS.file}<span class="task-side-title">${escapeHtml(roomTitle(room))}</span>${taskStatusHTML(room)}
    </button>`).join("") || '<p class="task-side-empty">暂无项目任务</p>';
  if (sidebarTasks.innerHTML !== taskMarkup) sidebarTasks.innerHTML = taskMarkup;

  const bots = state.bots.filter((b) => b.id !== "ChiefRouter");
  els.botList.innerHTML = bots.map((bot) => {
    const p = profileFor(bot.id, bot);
    const active = state.view.type === "bot" && state.view.id === bot.id;
    const dmPrev = dmLastPreview(bot.id);
    const rawTag = String(p.tagline || "").trim();
    const cleanedTag = p.role && rawTag.startsWith(`${p.role} · `) ? rawTag.slice(p.role.length + 3) : rawTag;
    const roleLine = p.role && p.role !== p.name
      ? (cleanedTag ? `${p.role} · ${cleanedTag}` : p.role)
      : (cleanedTag || p.role || "");
    const sub = dmPrev || roleLine;
    return `<button class="bot-row${active ? " is-active" : ""}" data-bot-id="${escapeAttr(bot.id)}" data-tooltip="${escapeAttr(p.name)} · 私聊 (${escapeAttr(p.role)})" title="${escapeAttr(p.name)}">
      ${avatar(bot.id, 28)}
      <span class="bot-copy"><span class="bot-name">${escapeHtml(p.name)}</span><span class="bot-sub">${escapeHtml(sub)}</span></span>
      <span class="bot-state${bot.state === "working" ? " working" : ""}"></span>
    </button>`;
  }).join("");

  const ctx = state.context || {};
  els.footUsage.textContent = formatTokens(ctx.active_tokens);
  els.footModel.textContent = modelLabel();

  const pending = pendingApprovalCount();
  if (els.approvalBadge) {
    els.approvalBadge.hidden = pending <= 0;
    els.approvalBadge.textContent = pending > 99 ? "99+" : String(pending);
    els.approvalBadge.title = `${pending} 条审批待裁决`;
  }

  const connState = state.connected ? "connected" : state.connecting ? "syncing" : "offline";
  els.connPill.dataset.state = connState;
  els.connPill.classList.toggle("ok", state.connected);
  els.connPill.classList.toggle("syncing", state.connecting);
  els.connPill.classList.toggle("bad", !state.connected && !state.connecting);
  const connLabel = state.connected ? "本地服务已连接" : state.connecting ? "正在重连" : "本地服务离线";
  if (els.connText.textContent !== connLabel) els.connText.textContent = connLabel;

  if (els.sideConnBadge) {
    els.sideConnBadge.classList.toggle("ok", state.connected);
    els.sideConnBadge.classList.toggle("bad", !state.connected && !state.connecting);
    els.sideConnBadge.classList.toggle("syncing", state.connecting);
  }
  if (els.sideConnText) {
    els.sideConnText.textContent = state.connected ? "已连接" : state.connecting ? "重连中" : "离线";
  }
}

function modelLabel() {
  const raw = state.settings?.model || state.health?.model || "";
  if (!raw) return "pi 内核";
  return formatModelShort(raw, state.models);
}

function renderTitle() {
  let title = "";
  if (state.view.type === "workspace") title = "工作台";
  else if (state.view.type === "chief") title = "Chief";
  else if (state.view.type === "group") title = roomTitle(state.roomById[state.view.id]);
  else if (state.view.type === "bot") title = profileOf(state.view.id).name;
  els.tbTitle.textContent = title;
  if (state.view.type === "workspace") $("#btn-workspace").setAttribute("aria-current", "page");
  else $("#btn-workspace").removeAttribute("aria-current");
  document.title = title ? `${title} · AgentFusion` : "AgentFusion";
  const taskId = state.view.type === "group" && state.roomById[state.view.id]?.settings?.workbench ? state.view.id : null;
  const hash = taskId ? `#${encodeURIComponent(taskId)}` : "";
  if (window.location.hash !== hash) history.replaceState(null, "", window.location.pathname + window.location.search + hash);
}

function focusNewTask() {
  openWorkspace();
  currentView?.openCompose?.();
}

function renderView() {
  const { type, id } = state.view;
  const isTask = type === "group" && Boolean(state.roomById[id]?.settings?.workbench);
  const key = type === "workspace" ? `workspace:${activeProject()?.id || ""}` : `${isTask ? "task" : type}:${id || ""}`;
  if (key !== currentKey) {
    if (currentView && currentView.destroy) currentView.destroy();
    currentView = null;
    currentKey = key;
    els.view.innerHTML = "";
    if (type === "workspace") {
      currentView = new WorkspaceView(els.view, {
        project: openProjectModal,
        files: openProjectFiles,
        approvals: () => openSettings({ tab: "approvals" }),
        settings: openSettings,
      });
      currentView.mount();
    } else if (type === "chief") {
      currentView = new ChiefView(els.view);
      currentView.mount();
    } else if (isTask) {
      currentView = new TaskView(els.view, id, { approvals: () => openSettings({ tab: "approvals", roomId: id }) });
      currentView.mount();
    } else if (type === "group") {
      currentView = new GroupView(els.view);
      currentView.mount(id);
    } else if (type === "bot") {
      currentView = new BotView(els.view, id);
      currentView.mount();
    }
  } else if (type === "workspace") currentView.update();
}

function renderInspector(force = false) {
  const insp = state.inspector;
  if (!insp) {
    els.inspector.hidden = true;
    els.inspector.innerHTML = "";
    inspectorKey = "";
    inspectorSig = "";
    return;
  }
  const key = `${insp.type}:${insp.id || ""}:${insp.tab || ""}:${insp.member || ""}`;
  let sig = key;
  if (insp.type === "group") {
    const room = state.roomById[insp.id];
    if (!room) { els.inspector.hidden = true; return; }
    sig = JSON.stringify({
      key,
      title: room.title,
      policy: room.context_policy,
      project_id: room.project_id || null,
      projectsSig: (state.projects || []).map((p) => `${p.id}:${p.name}`).join(","),
      perms: room.member_permissions,
      selectedMember: insp.member || null,
      defaultModel: state.settings?.model || state.health?.model || "",
      modelsSig: (state.models || []).map((m) => m.id).join(","),
      botModels: (room.members || []).map((id) => `${id}:${state.botsById[id]?.model_override || ""}:${state.botsById[id]?.model || ""}`),
      files: (state.files[insp.id] || []).map((f) => [f.file_id, f.path, f.description]),
      subs: state.rooms.filter((r) => r.parent_room_id === insp.id).map((r) => r.room_id),
      evidence: state.evidence?.[insp.id]?.summary || null,
      evidenceMismatch: (state.evidence?.[insp.id]?.records || []).filter((r) => r.status === "mismatch").length,
    });
  } else if (insp.type === "chief") {
    sig = JSON.stringify({ key, ctx: state.context, stats: state.stats });
  } else if (insp.type === "project") {
    sig = JSON.stringify({ key, active: state.activeProjectId, projects: (state.projects || []).map((p) => p.id) });
  }
  if (!force && sig === inspectorSig && key === inspectorKey) return;

  inspectorKey = key;
  inspectorSig = sig;
  els.inspector.hidden = false;
  els.inspector.classList.add("inspector-drawer");
  if (insp.type === "group") {
    els.inspector.innerHTML = groupInspectorHTML(insp.id, insp.tab || "members", insp.member);
    bindGroupInspector(els.inspector, insp.id, insp.tab, () => renderInspector(true), insp.member);
  } else if (insp.type === "chief") {
    els.inspector.innerHTML = chiefInspectorHTML();
    bindInspectorCommon();
  } else if (insp.type === "project") {
    els.inspector.innerHTML = projectInspectorHTML(insp.id);
    bindProjectInspector(els.inspector, insp.id, () => renderInspector(true));
  }
}

function bindInspectorCommon() {
  $("[data-insp-close]", els.inspector)?.addEventListener("click", () => {
    state.inspector = null;
    renderInspector(true);
    document.dispatchEvent(new CustomEvent("ah:inspector", { detail: null }));
  });
}

function render() {
  if (!state.ready) return;
  renderSidebar();
  renderTitle();
  renderView();
  renderInspector();
}

/* --------------------------------------------------------------- modals */

function openNewGroup() {
  const memberBots = state.bots.filter((b) => !["ChiefRouter", "chief", "boss", "librarian"].includes(b.id));
  let selected = new Set(["coder", "reviewer"].filter((id) => memberBots.some((b) => b.id === id)));
  let policy = "shared";

  const renderPicker = () => memberBots.map((b) => {
    const p = profileFor(b.id, b);
    return `<button class="pick-card${selected.has(b.id) ? " is-on" : ""}" data-pick="${escapeAttr(b.id)}" type="button">
      ${avatar(b.id, 28)}
      <span class="pick-copy"><span class="pick-name">${escapeHtml(p.name)}</span><span class="pick-role">${escapeHtml(p.role)}</span></span>
      <span class="pick-check">${ICONS.check}</span>
    </button>`;
  }).join("");

  openModal(`
    <div class="modal modal-md" role="dialog" aria-modal="true">
      <div class="modal-head">
        <div><h2>新建群聊</h2><p>Boss 会自动作为群主，Librarian 负责群文件空间。</p></div>
        <span class="spacer"></span>
        <button class="modal-close" data-close aria-label="关闭">${ICONS.close}</button>
      </div>
      <div class="modal-body">
        <div class="field">
          <label for="ng-title">群名称</label>
          <input class="input" id="ng-title" placeholder="例如：产品发布准备" maxlength="40" autofocus>
        </div>
        <div class="field">
          <label>选择协作成员</label>
          <div class="member-pick" id="ng-members">${renderPicker()}</div>
          <div class="field-hint">群主 Boss 与文件管家 Librarian 已固定加入，无需手动勾选。</div>
        </div>
        <div class="field">
          <label for="ng-project">绑定项目目录</label>
          <select class="select" id="ng-project">
            <option value="">跟随当前全局项目（${escapeHtml(activeProject()?.name || "默认工作区")}）</option>
            ${(state.projects || []).map((pr) => `<option value="${escapeAttr(pr.id)}"${pr.id === state.activeProjectId ? " selected" : ""}>${escapeHtml(pr.name)} · ${escapeHtml(pr.root_path)}</option>`).join("")}
          </select>
          <div class="field-hint">群内成员的文件读写与终端命令将默认在绑定目录中执行。</div>
        </div>
        <div class="field">
          <label>上下文共享策略</label>
          <div class="seg" id="ng-policy">
            <button type="button" data-policy="shared" class="is-on">共享全文</button>
            <button type="button" data-policy="summary">仅摘要</button>
            <button type="button" data-policy="isolated">各自独立</button>
          </div>
          <div class="field-hint" id="ng-policy-hint">所有成员都能看到完整群聊记录，适合大多数协作。</div>
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn ghost" data-close>取消</button>
        <button class="btn primary" id="ng-create">创建群聊</button>
      </div>
    </div>`, {
    onMount(root) {
      $$("[data-close]", root).forEach((b) => b.addEventListener("click", closeModal));
      $("#ng-members", root).addEventListener("click", (ev) => {
        const card = ev.target.closest("[data-pick]");
        if (!card) return;
        const id = card.dataset.pick;
        if (selected.has(id)) selected.delete(id); else selected.add(id);
        card.classList.toggle("is-on", selected.has(id));
      });
      $("#ng-policy", root).addEventListener("click", (ev) => {
        const btn = ev.target.closest("[data-policy]");
        if (!btn) return;
        policy = btn.dataset.policy;
        $$("[data-policy]", root).forEach((b) => b.classList.toggle("is-on", b === btn));
        const hints = {
          shared: "所有成员都能看到完整群聊记录，适合大多数协作。",
          summary: "成员只看到最近几条与摘要，节省上下文。",
          isolated: "成员互相看不到发言，只接收群主分派，适合敏感任务。",
        };
        $("#ng-policy-hint", root).textContent = hints[policy];
      });
      const submitCreate = async () => {
        const title = $("#ng-title", root).value.trim() || "新群聊";
        const projectId = $("#ng-project", root)?.value || null;
        const btn = $("#ng-create", root);
        btn.disabled = true;
        try {
          const roster = ["boss", "librarian", ...Array.from(selected).filter((id) => id !== "boss" && id !== "librarian")];
          const roomId = await createRoom({
            members: roster,
            owner_id: "boss",
            title,
            context_policy: policy,
            ...(projectId ? { project_id: projectId } : {}),
          });
          if (!roomId) throw new Error("后端没有返回房间号");
          closeModal();
          await openRoom(roomId);
          toast("群聊已创建 · Boss 已作为群主就位", "success");
        } catch (err) {
          btn.disabled = false;
          toast(`创建失败：${err.message}`, "error");
        }
      };
      $("#ng-create", root).addEventListener("click", submitCreate);
      $("#ng-title", root).addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); submitCreate(); }
      });
      setTimeout(() => $("#ng-title", root)?.focus(), 30);
    },
  });
}

function openSearch() {
  openModal(`
    <div class="modal modal-search" role="dialog" aria-modal="true">
      <div class="search-modal-head">
        <span class="search-modal-icon" aria-hidden="true">${ICONS.search}</span>
        <input id="search-input" aria-label="搜索群聊和成员" class="search-modal-input" placeholder="搜索群聊、成员或快速跳转…" autofocus>
        <kbd class="shortcut-hint">ESC</kbd>
        <button class="modal-close" data-close aria-label="关闭">${ICONS.close}</button>
      </div>
      <div class="modal-body search-modal-body" id="search-results"></div>
    </div>`, {
    onMount(root) {
      const input = $("#search-input", root);
      const results = $("#search-results", root);
      let activeIdx = 0;
      let renderedQuery;

      const highlight = () => {
        const rows = $$(".search-item", results);
        if (!rows.length) return;
        activeIdx = ((activeIdx % rows.length) + rows.length) % rows.length;
        rows.forEach((r, idx) => r.classList.toggle("is-active", idx === activeIdx));
      };

      const draw = () => {
        const q = input.value.trim().toLowerCase();
        if (q === renderedQuery) return;
        renderedQuery = q;
        const rooms = state.rooms.filter((r) => !q || roomTitle(r).toLowerCase().includes(q));
        const bots = state.bots.filter((b) => b.id !== "ChiefRouter" && (!q || profileFor(b.id, b).name.toLowerCase().includes(q) || b.id.toLowerCase().includes(q) || profileFor(b.id, b).role.toLowerCase().includes(q)));
        activeIdx = 0;
        results.innerHTML = `
          ${rooms.length ? `<div class="section-label is-first">群聊</div>` + rooms.map((r) => `<button class="bot-row search-item" data-go-room="${escapeAttr(r.room_id)}">
            ${groupAvatar(r, 28, state.botsById)}<span class="bot-copy"><span class="bot-name">${escapeHtml(roomTitle(r))}</span><span class="bot-sub">${(r.members || []).length} 位成员</span></span>
          </button>`).join("") : ""}
          ${bots.length ? `<div class="section-label${rooms.length ? "" : " is-first"}">团队成员</div>` + bots.map((b) => {
            const p = profileFor(b.id, b);
            return `<button class="bot-row search-item" data-go-bot="${escapeAttr(b.id)}">
              ${avatar(b.id, 28)}<span class="bot-copy"><span class="bot-name">${escapeHtml(p.name)}</span><span class="bot-sub">${escapeHtml(p.role)} · ${escapeHtml(p.tagline)}</span></span>
            </button>`;
          }).join("") : ""}
          ${!rooms.length && !bots.length ? `<div class="empty-mini">没有找到匹配项</div>` : ""}`;
        highlight();
      };

      results.addEventListener("click", (event) => {
        const row = event.target.closest(".search-item");
        if (!row) return;
        closeModal();
        if (row.dataset.goRoom) openRoom(row.dataset.goRoom).catch((err) => toast(err.message, "error"));
        else openBot(row.dataset.goBot);
      });
      input.addEventListener("input", debounce(draw, 80));
      input.addEventListener("keydown", (ev) => {
        if (ev.isComposing || ev.keyCode === 229 || !["ArrowDown", "ArrowUp", "Enter"].includes(ev.key)) return;
        draw();
        const rows = $$(".search-item", results);
        if (!rows.length) return;
        if (ev.key === "ArrowDown") { ev.preventDefault(); activeIdx += 1; highlight(); }
        else if (ev.key === "ArrowUp") { ev.preventDefault(); activeIdx -= 1; highlight(); }
        else if (ev.key === "Enter") { ev.preventDefault(); rows[activeIdx]?.click(); return; }
        rows[activeIdx]?.scrollIntoView({ block: "nearest" });
      });
      $$("[data-close]", root).forEach((b) => b.addEventListener("click", closeModal));
      draw();
      setTimeout(() => input.focus(), 30);
    },
  });
}

/* ---------------------------------------------------------------- start */

function renderLoading() {
  renderRoomList();
  els.view.innerHTML = `
    <div class="chat-body"><div class="chat-inner is-empty">
      <div class="welcome">
        <div class="welcome-brand-badge">${brandMarkSvg(34)}</div>
        <h1>AgentFusion</h1>
        <p class="welcome-status" role="status">${state.error ? `本地服务连接失败：${escapeHtml(state.error)}` : "正在连接本地服务…"}</p>
        ${state.error ? `<div class="welcome-actions"><button class="btn primary" id="retry-boot">重试连接</button></div>` : ""}
      </div>
    </div></div>`;
  $("#retry-boot")?.addEventListener("click", () => window.location.reload());
}

async function start() {
  const restoredTask = /^#(task-[0-9a-f]{32})$/.exec(window.location.hash)?.[1];
  cacheEls();
  bindShell();
  // Let Escape dismiss a browser-owned picker before closing an app dialog.
  if (CSS.supports('selector(select:open)')) document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && document.querySelector('select:open')) event.stopImmediatePropagation();
  }, { capture: true });
  setMentionColorizer((name) => profileFor(name).color);
  renderLoading();
  subscribe(() => {
    if (!state.ready) { renderLoading(); return; }
    render();
  });
  await boot();
  startUpdateNotifications();
  if (restoredTask && state.roomById[restoredTask]?.settings?.workbench) {
    openRoom(restoredTask).catch((err) => toast(err.message, "error"));
  }
  render();
  refreshHealth();
  setInterval(() => { if (!document.hidden) refreshHealth(); }, 30000);
}

start();
