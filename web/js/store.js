/* Central state + event reducer. No framework: views re-render on `emit`. */

import { api, openEventStream } from "./api.js";
import { profileFor, setCustomAvatars } from "./avatars.js";
import { hasThinkTag, splitThink } from "./thinking.js";

const listeners = new Set();
let eventSource = null;

export const state = {
  view: { type: "workspace", id: null },
  ready: false,
  connected: false,
  connecting: true,
  error: "",
  bots: [],
  botsById: {},
  avatars: {},
  rooms: [],
  roomById: {},
  roomsLoading: true,
  roomsLoaded: false,
  roomsError: "",
  messages: {},          // roomId -> message[] (chat + cards)
  files: {},             // roomId -> file[]
  activity: {},          // roomId -> { round: bool, typing: Set, tools: Map }
  unread: {},            // roomId -> count
  chief: {
    messages: [],
    active: false,
    plan: null,
    streamText: "",
    tools: [],
    ticketId: null,
    threadId: null,
    thinkStartedAt: null,
    thinkEndedAt: null,
  },
  settings: null,
  health: null,          // normalised /api/health (kernel, gateway, data root)
  models: [],
  skills: [],
  hooks: null,
  context: null,
  stats: null,
  approvals: {           // E26 审批：默认全空，等 refreshApprovals() 填充
    mode: null,
    approvals: [],
    stats: {},
    audit: [],
    roomId: "",
    at: null,
    error: "",
  },
  evidence: {},          // roomId -> { summary, records, at, error }（E29 证据阶梯）
  skillProposals: {      // E27 技能提案（学习闭环）：面板打开时才拉，失败静默
    proposals: [],
    report: {},
    status: "",
    at: null,
    error: null,
    open: false,
  },
  automation: null,
  projects: [],
  activeProjectId: null,
  dms: {},               // botId -> { bot_id, message_count, last_content, last_ts, project_id, busy }
  dmMessages: {},        // botId -> message[]
  dmActivity: {},        // botId -> { busy, streamText, tools: [] }
  dmProjects: {},        // botId -> projectId|null
  theme: localStorage.getItem("ah-theme") || "light",
  inspector: null,       // { type: 'group'|'bot'|'usage'|'project', id }
};

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function emit() {
  for (const fn of Array.from(listeners)) {
    if (!listeners.has(fn)) continue;
    try { fn(); } catch (err) { console.error("[store] listener failed", err); }
  }
}

/* Coalesce high-frequency streaming events (tool_invoked/tool_result deltas,
 * synthesis deltas) into one view update per animation frame. Emitting per
 * token made every intermediate frame a full diff pass for nothing. */
let emitQueued = false;
export function emitSoon() {
  if (emitQueued) return;
  emitQueued = true;
  const flush = () => {
    emitQueued = false;
    emit();
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(flush);
  else setTimeout(flush, 16);
}

function uid(prefix = "l") {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function applyTheme(theme = state.theme) {
  state.theme = theme;
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("ah-theme", theme);
}

/* ------------------------------------------------------------------ boot */

export async function boot() {
  applyTheme();
  state.roomsLoading = true;
  try {
    const [bots, rooms, settings, models, skills, hooks, context, stats, avatars, health, approvals, automation, projects, dms] = await Promise.allSettled([
      api.bots(), api.rooms(), api.settings(), api.models(), api.skills(), api.hooks(), api.context(), api.stats(), api.avatars(), api.health(), api.approvals(), api.automationStatus(), api.projects(), api.dms(),
    ]);
    if (bots.status === "fulfilled") setBots(bots.value.bots || []);
    if (rooms.status === "fulfilled") setRooms(rooms.value.rooms || []);
    else state.roomsError = rooms.reason?.message || "无法加载群聊";
    if (settings.status === "fulfilled") state.settings = settings.value;
    if (health.status === "fulfilled") state.health = health.value;
    else state.error = health.reason?.message || "无法连接本地服务";
    if (models.status === "fulfilled") state.models = models.value.data || models.value.models || [];
    if (skills.status === "fulfilled") state.skills = skills.value.skills || [];
    if (hooks.status === "fulfilled") state.hooks = hooks.value;
    if (context.status === "fulfilled") state.context = context.value;
    if (stats.status === "fulfilled") state.stats = stats.value;
    if (approvals.status === "fulfilled") applyApprovalsPayload(approvals.value);
    else state.approvals.error = approvals.reason?.message || "无法加载待审批请求";
    if (automation.status === "fulfilled") state.automation = automation.value;
    if (projects.status === "fulfilled") setProjects(projects.value?.projects || [], projects.value?.active_project_id || null);
    if (dms.status === "fulfilled") setDms(dms.value?.dms || []);
    if (avatars.status === "fulfilled") {
      state.avatars = avatars.value.avatars || {};
      setCustomAvatars(state.avatars);
    }
  } catch (err) {
    state.error = err.message || String(err);
  } finally {
    state.roomsLoading = false;
    state.roomsLoaded = true;
  }
  state.ready = true;
  emit();
  connectEvents();
}

function setBots(bots) {
  state.bots = bots.map((b) => ({ ...b, id: String(b.id || b.bot_id || "") })).filter((b) => b.id);
  state.botsById = Object.fromEntries(state.bots.map((b) => [b.id, b]));
}

/* Rooms arrive from two sources (list + single snapshot) and the backend may
 * omit optional fields (member_permissions, file_count, updated_at...).
 * Normalise once so views can trust the shape. */
export function normalizeRoom(raw) {
  if (!raw || typeof raw !== "object") return null;
  const roomId = String(raw.room_id || raw.roomId || raw.id || "");
  if (!roomId) return null;
  const members = Array.isArray(raw.members)
    ? raw.members
      .map((m) => String((m && typeof m === "object" ? m.bot_id || m.id || "" : m) || ""))
      .filter(Boolean)
    : [];
  const perms = raw.member_permissions && typeof raw.member_permissions === "object"
    ? raw.member_permissions
    : {};
  return {
    ...raw,
    room_id: roomId,
    title: String(raw.title || ""),
    topic: String(raw.topic || ""),
    owner_id: raw.owner_id || null,
    parent_room_id: raw.parent_room_id || null,
    project_id: raw.project_id || null,
    context_policy: ["shared", "summary", "isolated"].includes(raw.context_policy) ? raw.context_policy : "shared",
    status: raw.status || "active",
    members,
    member_permissions: perms,
    file_count: Number(raw.file_count || 0),
    message_count: Number(raw.message_count || 0),
    updated_at: raw.updated_at || raw.updatedAt || raw.created_at || null,
  };
}

function roomTime(room) {
  const t = Date.parse(room?.updated_at || "");
  return Number.isNaN(t) ? 0 : t;
}

/* Rooms have no guaranteed ordering from the API; sort by updated_at with a
 * created_at/insertion fallback so a missing timestamp never reorders wildly. */
export function sortedRooms(list = state.rooms) {
  return [...list].sort((a, b) => roomTime(b) - roomTime(a));
}

let roomActivityRevision = 0;

function applyRoomActivitySnapshot(room, activityRevision) {
  const activity = state.activity[room.room_id] ??= newActivity();
  if (typeof room.round_running !== "boolean" || (activity.revision || 0) > activityRevision) return;
  const roundId = room.active_round_id ?? null;
  if (!room.round_running || activity.roundId !== roundId) {
    activity.typing.clear();
    activity.tools.clear();
    activity.memberStarted.clear();
  }
  activity.round = room.round_running;
  activity.roundId = roundId;
  if (Object.hasOwn(room, "active_member_id")) {
    activity.typing.clear();
    if (room.active_member_id) activity.typing.add(room.active_member_id);
  }
}

function setRooms(rawRooms, activityRevision = roomActivityRevision) {
  const rooms = (Array.isArray(rawRooms) ? rawRooms : []).map(normalizeRoom).filter(Boolean);
  state.rooms = sortedRooms(rooms);
  state.roomById = Object.fromEntries(rooms.map((r) => [r.room_id, r]));
  for (const room of rooms) {
    if (!state.messages[room.room_id]) state.messages[room.room_id] = [];
    if (!state.files[room.room_id]) state.files[room.room_id] = [];
    applyRoomActivitySnapshot(room, activityRevision);
    if (state.unread[room.room_id] == null) state.unread[room.room_id] = 0;
  }
}

export function newActivity() {
  return {
    round: false, roundId: null, typing: new Set(), tools: new Map(), turnTools: new Map(),
    memberStarted: new Map(), // botId -> ts when their turn began (thinking timer)
  };
}

let latestRoomRefresh = 0;

export async function refreshRooms({ showSkeleton = false } = {}) {
  const revision = ++latestRoomRefresh;
  const shouldShowSkeleton = Boolean(showSkeleton || (!state.roomsLoaded && state.rooms.length === 0));
  if (shouldShowSkeleton) {
    state.roomsLoading = true;
    emit();
  }
  try {
    const activityRevision = roomActivityRevision;
    const data = await api.rooms();
    if (revision !== latestRoomRefresh) return;
    setRooms(data.rooms || (Array.isArray(data) ? data : []), activityRevision);
    state.roomsError = "";
  } catch (err) {
    if (revision === latestRoomRefresh) state.roomsError = err.message || "无法加载群聊";
    throw err;
  } finally {
    if (revision === latestRoomRefresh) {
      state.roomsLoading = false;
      state.roomsLoaded = true;
      emit();
    }
  }
}

export async function refreshHealth() {
  try {
    state.health = await api.health();
    state.error = "";
  } catch (err) {
    state.error = err.message || "无法连接本地服务";
  }
  emit();
}

export async function refreshModels({ refresh = false } = {}) {
  try {
    const data = await api.models({ refresh });
    state.models = data.data || data.models || [];
    if (state.health && typeof data.gateway_ok === "boolean") {
      state.health = {
        ...state.health,
        gateway_ok: data.gateway_ok,
        gateway_models: state.models.length,
        gateway_url: data.gateway_url || state.health.gateway_url,
      };
    }
    emit();
    return data;
  } catch (err) {
    return { data: state.models, gateway_ok: false, gateway_error: err?.message || String(err) };
  }
}

export async function refreshBots() {
  const data = await api.bots();
  setBots(data.bots || []);
  emit();
}

export async function updateBotModel(botId, model) {
  const clean = typeof model === "string" ? model.trim() : "";
  const updated = await api.updateBot(botId, { model: clean });
  await Promise.allSettled([refreshBots(), refreshModels()]);
  return updated;
}

export async function updateBotCapabilities(botId, patch = {}) {
  const body = {};
  if (patch.can_use_browser !== undefined) body.can_use_browser = Boolean(patch.can_use_browser);
  if (patch.can_use_computer !== undefined) body.can_use_computer = Boolean(patch.can_use_computer);
  const updated = await api.updateBot(botId, body);
  await Promise.allSettled([refreshBots(), refreshRooms()]);
  return updated;
}

export async function refreshAutomation({ refresh = false } = {}) {
  try {
    state.automation = await api.automationStatus({ refresh });
    emit();
    return state.automation;
  } catch (err) {
    return state.automation;
  }
}

export async function setAutomationKill(stopped = true) {
  const res = await api.setAutomationKill(Boolean(stopped));
  if (res && typeof res === "object") {
    state.automation = {
      ...(state.automation || {}),
      emergency_stopped: Boolean(res.emergency_stopped),
      browser: res.browser || state.automation?.browser,
      computer: res.computer || state.automation?.computer,
    };
  }
  emit();
  return res;
}

/* --------------------------------------------------------------- projects */

function setProjects(list, activeId) {
  state.projects = Array.isArray(list) ? list : [];
  if (activeId !== undefined) {
    state.activeProjectId = activeId || (state.projects[0]?.id || null);
  } else if (!state.activeProjectId && state.projects.length) {
    state.activeProjectId = state.projects[0].id;
  }
}

export function projectById(id) {
  if (!id) return null;
  return (state.projects || []).find((p) => p.id === id) || null;
}

export function activeProject() {
  return projectById(state.activeProjectId) || (state.projects || [])[0] || null;
}

export async function refreshProjects() {
  const data = await api.projects();
  setProjects(data?.projects || [], data?.active_project_id || null);
  emit();
  return state.projects;
}

export async function createProject(payload) {
  const res = await api.createProject(payload);
  await refreshProjects();
  return res?.project || res;
}

export async function activateProject(id) {
  const res = await api.activateProject(id);
  state.activeProjectId = res?.active_project_id || id;
  await refreshProjects();
  return res;
}

export async function deleteProject(id) {
  const res = await api.deleteProject(id);
  if (state.inspector?.type === "project" && state.inspector.id === id) {
    state.inspector = null;
  }
  await refreshProjects();
  return res;
}

/* ----------------------------------------------------------- direct chats */

function newDmActivity() {
  return { busy: false, streamText: "", tools: [] };
}

export function dmActivityFor(botId) {
  if (!state.dmActivity[botId]) state.dmActivity[botId] = newDmActivity();
  return state.dmActivity[botId];
}

function setDms(list) {
  const map = {};
  for (const item of Array.isArray(list) ? list : []) {
    if (!item?.bot_id) continue;
    map[item.bot_id] = item;
    if (item.project_id !== undefined) state.dmProjects[item.bot_id] = item.project_id || null;
    if (item.busy) {
      const act = dmActivityFor(item.bot_id);
      act.busy = true;
    }
  }
  state.dms = map;
}

export async function refreshDms() {
  try {
    const data = await api.dms();
    setDms(data?.dms || []);
    emit();
  } catch { /* non-fatal */ }
}

export async function loadDm(botId) {
  if (!botId) return [];
  const data = await api.dmMessages(botId, 200);
  const msgs = Array.isArray(data?.messages) ? data.messages : [];
  state.dmMessages[botId] = msgs;
  if (data?.project_id !== undefined) {
    state.dmProjects[botId] = data.project_id || null;
  }
  const act = dmActivityFor(botId);
  act.busy = Boolean(data?.busy);
  if (msgs.length) {
    const last = msgs[msgs.length - 1];
    state.dms[botId] = {
      ...(state.dms[botId] || { bot_id: botId }),
      message_count: msgs.length,
      last_content: last.content,
      last_ts: last.ts,
      project_id: state.dmProjects[botId] ?? null,
    };
  }
  emit();
  return msgs;
}

export async function sendDmMessage(botId, content, projectId = undefined, thinkingLevel) {
  const text = String(content || "").trim();
  if (!botId || !text) return;
  if (!state.dmMessages[botId]) state.dmMessages[botId] = [];
  const act = dmActivityFor(botId);
  act.busy = true;
  act.streamText = "";
  act.tools = [];

  const optimistic = {
    id: uid("dmu"),
    bot_id: botId,
    speaker: "user",
    content: text,
    ts: new Date().toISOString(),
    pending: true,
  };
  state.dmMessages[botId].push(optimistic);
  emit();
  try {
    await api.dmSay(botId, text, projectId, thinkingLevel);
  } catch (err) {
    optimistic.pending = false;
    optimistic.failed = true;
    act.busy = false;
    emit();
    throw err;
  }
}

export async function setDmProject(botId, projectId) {
  const res = await api.dmSetProject(botId, projectId || null);
  state.dmProjects[botId] = res?.project_id ?? (projectId || null);
  emit();
  return res;
}

export async function clearDm(botId) {
  await api.dmClear(botId);
  state.dmMessages[botId] = [];
  state.dmActivity[botId] = newDmActivity();
  if (state.dms[botId]) {
    state.dms[botId] = { ...state.dms[botId], message_count: 0, last_content: "", last_ts: null };
  }
  emit();
}

export async function abortDm(botId) {
  const res = await api.dmAbort(botId);
  const act = dmActivityFor(botId);
  act.busy = false;
  emit();
  return res;
}

function cleanPreviewText(raw) {
  const s = splitThink(String(raw ?? ""));
  const body = s.hasThink ? (s.answer || s.thinking) : String(raw ?? "");
  return body.replace(/\s+/g, " ").trim();
}

export function dmLastPreview(botId) {
  const list = state.dmMessages[botId];
  if (Array.isArray(list) && list.length) {
    const last = list[list.length - 1];
    return cleanPreviewText(last?.content || "").slice(0, 48);
  }
  const summary = state.dms?.[botId];
  if (summary?.last_content) {
    return cleanPreviewText(summary.last_content).slice(0, 48);
  }
  return "";
}

export async function refreshContext() {
  try {
    const [context, stats] = await Promise.all([api.context(), api.stats()]);
    state.context = context;
    state.stats = stats;
    emit();
  } catch { /* non-fatal */ }
}

/* ------------------------------------------------------------- approvals */
/* E26 审批面板的数据来自三个端点（列表带 mode/stats、审计、裁决走 POST）。
 * 合并式刷新：单个请求失败只写 error，不清空旧列表——一次网络抖动不该让
 * 房间里真实的挂起审批从界面上消失。 */
function applyApprovalsPayload(data) {
  const prev = state.approvals || {};
  const stats = data && typeof data.stats === "object" && data.stats ? data.stats : prev.stats || {};
  state.approvals = {
    ...prev,
    mode: data?.mode || prev.mode || null,
    approvals: Array.isArray(data?.approvals) ? data.approvals : prev.approvals || [],
    stats,
    at: new Date().toISOString(),
    error: "",
  };
}

export async function refreshApprovals(roomId = state.approvals.roomId || "") {
  const rid = roomId ? String(roomId) : "";
  state.approvals.roomId = rid;
  const [list, audit] = await Promise.allSettled([
    api.approvals({ roomId: rid }),
    api.approvalAudit(10),
  ]);
  if (list.status === "fulfilled") applyApprovalsPayload(list.value);
  else state.approvals.error = list.reason?.message || String(list.reason || "审批列表加载失败");
  if (audit.status === "fulfilled" && Array.isArray(audit.value)) state.approvals.audit = audit.value;
  emit();
  return state.approvals;
}

/* 徽标与面板共用：优先用后端 stats.pending（全局口径，不受列表过滤影响）。 */
export function pendingApprovalCount() {
  const a = state.approvals || {};
  const n = Number(a.stats?.pending);
  if (Number.isFinite(n) && n >= 0) return n;
  return Array.isArray(a.approvals) ? a.approvals.length : 0;
}

/* -------------------------------------------------------------- evidence */
/* E09/E29 证据阶梯：只有三态，其他一律当"没判定"（null），不猜。 */
export const EVIDENCE_STATUSES = ["observed", "prepared", "mismatch"];

export function normalizeEvidenceStatus(raw) {
  const value = String(raw ?? "").toLowerCase();
  return EVIDENCE_STATUSES.includes(value) ? value : null;
}

const EVIDENCE_TTL_MS = 15_000;
const evidenceInflight = new Map();
const evidenceTimers = new Map();

/* 汇总刷新：房间级缓存 + 在途去重 + 失败静默。
 * 失败时保留旧数据（不让 head 的汇总闪没），同时记 error 供调试；绝不 toast，
 * 因为证据只是"附加说明"，不能盖过群聊本身。force=true 时绕过 TTL。 */
export async function refreshEvidence(roomId, { force = false, maxAge = EVIDENCE_TTL_MS } = {}) {
  const id = String(roomId || "").trim();
  if (!id) return null;
  const current = state.evidence?.[id];
  if (!force && current && Date.now() - Number(current.at || 0) < maxAge) return current;
  if (evidenceInflight.has(id)) return evidenceInflight.get(id);

  const task = (async () => {
    try {
      const data = await api.roomEvidence(id);
      state.evidence[id] = {
        summary: data.summary,
        records: Array.isArray(data.records) ? data.records : [],
        at: Date.now(),
        error: "",
      };
    } catch (err) {
      state.evidence[id] = {
        summary: current?.summary || { observed: 0, prepared: 0, mismatch: 0, total: 0 },
        records: current?.records || [],
        at: Date.now(),
        error: err?.message || String(err || "证据汇总加载失败"),
      };
    } finally {
      evidenceInflight.delete(id);
    }
    emit();
    return state.evidence[id];
  })();
  evidenceInflight.set(id, task);
  return task;
}

/* SSE 一个回合会连发多条 turn_completed（每个成员一条），防抖成一次拉取。 */
function scheduleEvidenceRefresh(roomId, delay = 350) {
  const id = String(roomId || "");
  if (!id) return;
  clearTimeout(evidenceTimers.get(id));
  evidenceTimers.set(id, setTimeout(() => {
    evidenceTimers.delete(id);
    refreshEvidence(id, { force: true }).catch(() => {});
  }, delay));
}

export function evidenceSummaryOf(roomId) {
  const summary = state.evidence?.[roomId]?.summary;
  if (!summary || !Number(summary.total)) return null;
  return summary;
}

/* -------------------------------------------------------- skill proposals */
/* 学习闭环（E27）：真实回合里自动 propose -> 人工 review -> adopt 落盘。
 * 列表只在面板打开时拉；失败静默（保留旧数据，只记 error），端点 404 时面板
 * 退化成空态而不是红屏。 */
export async function refreshSkillProposals(status = state.skillProposals?.status || "") {
  const value = status ? String(status) : "";
  state.skillProposals.status = value;
  try {
    const data = await api.skillProposals({ status: value });
    state.skillProposals = {
      ...state.skillProposals,
      proposals: data.proposals,
      report: data.report,
      at: new Date().toISOString(),
      error: null,
    };
  } catch (err) {
    state.skillProposals = {
      ...state.skillProposals,
      at: new Date().toISOString(),
      error: err?.message || String(err || "技能提案加载失败"),
    };
  }
  emit();
  return state.skillProposals;
}

/* 本地先替换一行，避免 review 后整表闪烁；随后仍以服务端列表为准。 */
function patchProposal(proposal) {
  if (!proposal || !proposal.id) return;
  const list = state.skillProposals.proposals || [];
  const idx = list.findIndex((item) => item.id === proposal.id);
  if (idx >= 0) list[idx] = proposal;
  else list.unshift(proposal);
}

/* review：adopt(通过) / reject(拒绝) / defer(延后)，可带 reason。 */
export async function reviewSkillProposal(id, { decision, reason = "", by = "user" } = {}) {
  const res = await api.reviewSkillProposal(id, { decision, reason, by });
  if (res?.proposal) patchProposal(res.proposal);
  await refreshSkillProposals();
  return res;
}

/* 两段式采纳：先 review(adopt) 把状态推到 approved，再 adopt 落盘（guard 在
 * adopt 阶段把关）。任一步失败都返回结构化结果，绝不在半途报成功。 */
export async function adoptSkillProposal(id, { by = "user" } = {}) {
  try {
    const reviewed = await api.reviewSkillProposal(id, { decision: "adopt", by });
    if (reviewed && reviewed.ok === false) {
      return { ok: false, stage: "review", error: reviewed.error || "review 失败" };
    }
    if (reviewed?.proposal) patchProposal(reviewed.proposal);
  } catch (err) {
    await refreshSkillProposals();
    return { ok: false, stage: "review", error: err?.message || String(err), status: err?.status };
  }

  let result;
  try {
    const adopted = await api.adoptSkillProposal(id, { by });
    result = { ok: true, skill: adopted?.skill || null, guard: adopted?.guard || null };
  } catch (err) {
    // 409 = guard 阻断或状态不对；error 文案已经是中文原因，guard 明细在 body 里。
    result = { ok: false, stage: "adopt", error: err?.message || String(err), guard: err?.body?.guard || null, status: err?.status };
  }
  await refreshSkillProposals();
  if (result.ok) await refreshSkills();
  return result;
}

/* 采纳后服务端会 reload 技能库，前端跟着重拉一次「能力」分区用的列表。 */
export async function refreshSkills() {
  try {
    const data = await api.skills();
    state.skills = data.skills || [];
    emit();
  } catch { /* 技能列表是附加信息，失败静默 */ }
}

/* ------------------------------------------------------------- messages */

function roomEventTs(evt) {
  if (evt.payload?.timestamp) return evt.payload.timestamp;
  if (evt.ts) {
    const d = new Date(Number(evt.ts) * 1000);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

function mapRoomEvents(events, roomId) {
  const items = [];
  for (const evt of evtList(events)) {
    const topic = evt.topic || "";
    const match = topic.match(/^room\.([^.]+)\.([a-zA-Z_]+)$/);
    if (!match || (roomId && match[1] !== roomId)) continue;
    const kind = match[2];
    const p = evt.payload || {};
    const base = { id: `ev_${evt.seq}`, seq: evt.seq, ts: roomEventTs(evt) };
    if (kind === "turn_completed" && (p.speaker || p.member)) {
      items.push({
        ...base, type: "msg", speaker: String(p.speaker || p.member), content: String(p.content ?? ""),
        messageSeq: Number(p.seq) || null,
        evidence: normalizeEvidenceStatus(p.evidence),
        tools: Array.isArray(p.tools) ? p.tools : [],
      });
    } else if (kind === "task_assigned" && (p.member || p.bot_id || p.assignee)) {
      items.push({
        ...base, type: "assign",
        member: String(p.member || p.bot_id || p.assignee),
        from: typeof p.assigned_by === "string" ? p.assigned_by : null,
        thinkingLevel: typeof p.thinking_level === "string" ? p.thinking_level : null,
        task: String(p.task || p.instruction || ""),
      });
    } else if (kind === "file_saved" && (p.file_id || p.fileId)) {
      items.push({
        ...base, type: "file",
        fileId: String(p.file_id || p.fileId), path: p.path,
        description: p.description,
      });
    } else if (kind === "file_moved" && (p.file_id || p.fileId)) {
      items.push({
        ...base, type: "file_moved",
        fileId: String(p.file_id || p.fileId),
        oldPath: p.old_path || p.from || p.oldPath,
        newPath: p.new_path || p.to || p.newPath,
      });
    } else if (kind === "subgroup_report") {
      items.push({
        ...base, type: "subgroup",
        subRoomId: p.sub_room_id || p.child_room_id || p.room_id,
        topic: p.topic || p.title,
        report: p.report ?? p.summary ?? p.content,
        members: Array.isArray(p.members) ? p.members : [],
      });
    } else if (kind === "permission_changed" && (p.member || p.bot_id)) {
      items.push({
        ...base, type: "notice",
        content: `${String(p.member || p.bot_id)} 的权限已更新`,
      });
    } else if (kind === "context_policy_changed" && p.policy) {
      const label = { shared: "共享全文", summary: "仅摘要", isolated: "各自独立" }[p.policy] || p.policy;
      items.push({ ...base, type: "notice", content: `上下文共享策略切换为「${label}」` });
    } else if (kind === "circuit_breaker_tripped") {
      items.push({ ...base, type: "notice", content: "本轮发言达到上限，房间已暂停。发送新消息可继续。" });
    }
  }
  return items.sort((a, b) => (a.seq || 0) - (b.seq || 0));
}

function evtList(events) {
  if (Array.isArray(events)) return events;
  if (events && Array.isArray(events.events)) return events.events;
  return [];
}

export async function loadRoom(roomId) {
  if (!state.roomById[roomId]) {
    const activityRevision = roomActivityRevision;
    const room = normalizeRoom(await api.room(roomId));
    if (room) {
      state.roomById[roomId] = room;
      applyRoomActivitySnapshot(room, activityRevision);
      if (!state.rooms.some((r) => r.room_id === roomId)) state.rooms = sortedRooms([...state.rooms, room]);
    }
  }
  const workbench = Boolean(state.roomById[roomId]?.settings?.workbench);
  const [events, files] = await Promise.allSettled([
    workbench ? api.taskTimeline(roomId) : api.roomEvents(roomId),
    api.files(roomId),
  ]);
  if (events.status === "fulfilled" && (events.value.events || []).length) {
    const mapped = mapRoomEvents(events.value.events, roomId);
    const lastSeq = mapped.reduce((max, item) => Math.max(max, Number(item.seq) || 0), 0);
    const seenIds = new Set(mapped.map((item) => item.id).filter(Boolean));
    const newerLive = (state.messages[roomId] || []).filter(
      (item) => item.live && !seenIds.has(item.id) && (!Number.isSafeInteger(item.seq) || item.seq > lastSeq),
    );
    state.messages[roomId] = [...mapped, ...newerLive];
  } else {
    try {
      const msgs = await api.messages(roomId);
      state.messages[roomId] = (msgs.messages || []).map((m) => ({
        id: `seq_${m.seq}`, seq: m.seq, type: "msg", speaker: String(m.speaker || ""),
        content: String(m.content ?? ""), ts: m.ts || new Date().toISOString(),
        messageSeq: Number(m.seq) || null,
        evidence: normalizeEvidenceStatus(m.evidence),
      }));
    } catch { /* keep whatever is in memory */ }
  }
  if (files.status === "fulfilled") state.files[roomId] = (files.value.files || []).map(normalizeFile);
  if (!state.activity[roomId]) state.activity[roomId] = newActivity();
  state.unread[roomId] = 0;
  emit();
  // 证据汇总是附加信息：异步补，失败静默，不阻塞进房。
  refreshEvidence(roomId, { force: true }).catch(() => {});
}

export function normalizeFile(raw) {
  if (!raw || typeof raw !== "object") return { file_id: "", path: "", description: "", tags: [] };
  return {
    ...raw,
    file_id: String(raw.file_id || raw.fileId || raw.id || ""),
    path: String(raw.path || raw.name || ""),
    description: String(raw.description || ""),
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    updated_at: raw.updated_at || raw.updatedAt || null,
  };
}

function appendRoomEvent(roomId, event) {
  if (!state.messages[roomId]) state.messages[roomId] = [];
  const list = state.messages[roomId];
  if (event.id && list.some((m) => m.id === event.id)) return false;
  list.push(event);
  if (list.length > 1200) list.splice(0, list.length - 1200);
  return true;
}

function isViewingRoom(roomId) {
  return state.view.type === "group" && state.view.id === roomId;
}

function bumpUnread(roomId) {
  if (!isViewingRoom(roomId) && !(state.inspector && state.inspector.type === "group" && state.inspector.id === roomId)) {
    state.unread[roomId] = (state.unread[roomId] || 0) + 1;
  }
}

/* --------------------------------------------------------------- actions */

export async function openRoom(roomId) {
  state.view = { type: "group", id: roomId };
  if (state.inspector?.type === "group" && state.inspector.id !== roomId) state.inspector = null;
  state.unread[roomId] = 0;
  emit();
  await loadRoom(roomId);
}

export function openWorkspace() {
  state.view = { type: "workspace", id: null };
  state.inspector = null;
  emit();
}

export function openChief() {
  state.view = { type: "chief", id: null };
  if (state.inspector?.type === "group") state.inspector = null;
  emit();
}

export function openBot(botId) {
  state.view = { type: "bot", id: botId };
  if (state.inspector?.type === "group") state.inspector = null;
  emit();
  loadDm(botId).catch(() => {});
}

export function toggleInspector(type, id) {
  if (state.inspector && state.inspector.type === type && state.inspector.id === id) {
    state.inspector = null;
  } else {
    state.inspector = { type, id };
  }
  emit();
}

export function closeInspector() {
  state.inspector = null;
  emit();
}

export async function sendRoomMessage(roomId, content, thinkingLevel) {
  const text = String(content || "").trim();
  if (!text) return;
  state.activity[roomId] = state.activity[roomId] || newActivity();
  state.activity[roomId].round = true;
  state.activity[roomId].sending = true;
  const optimistic = {
    id: uid("u"), type: "msg", speaker: "user", content: text,
    ts: new Date().toISOString(), pending: true,
  };
  appendRoomEvent(roomId, optimistic);
  markRoomUpdated(roomId);
  emit();
  try {
    await api.say(roomId, text, thinkingLevel);
  } catch (err) {
    optimistic.pending = false;
    optimistic.failed = true;
    state.activity[roomId].round = false;
    emit();
    throw err;
  } finally {
    state.activity[roomId].sending = false;
    emit();
  }
}

export async function submitChief(prompt, thinkingLevel) {
  const text = String(prompt || "").trim();
  if (!text || state.chief.active) return;
  state.chief.active = true;
  state.chief.plan = null;
  state.chief.streamText = "";
  state.chief.tools = [];
  state.chief.messages.push({
    id: uid("u"), type: "msg", speaker: "user", content: text, ts: new Date().toISOString(),
  });
  emit();
  try {
    const res = await api.submitTask(text, thinkingLevel);
    state.chief.ticketId = res.ticket_id;
    state.chief.threadId = res.thread_id;
  } catch (err) {
    state.chief.active = false;
    state.chief.messages.push({
      id: uid("e"), type: "msg", speaker: "system", content: `任务提交失败：${err.message}`, ts: new Date().toISOString(), error: true,
    });
    emit();
    throw err;
  }
}

export async function createRoom(payload) {
  const res = await api.createRoom(payload);
  const roomId = res?.room_id || res?.roomId || res?.id;
  if (roomId && res && typeof res === "object") {
    const room = normalizeRoom(res);
    if (room) state.roomById[roomId] = room;
  }
  await refreshRooms();
  return roomId;
}

export async function createWorkbenchTask(payload) {
  const activityRevision = roomActivityRevision;
  const room = normalizeRoom(await api.createWorkbenchTask(payload));
  if (!room) throw new Error("任务服务没有返回有效回执");
  state.roomById[room.room_id] = room;
  state.rooms = sortedRooms([...state.rooms.filter((previous) => previous.room_id !== room.room_id), room]);
  applyRoomActivitySnapshot(room, activityRevision);
  return room.room_id;
}

export async function updateRoomMeta(roomId, payload) {
  const raw = await api.updateRoom(roomId, payload);
  const updated = normalizeRoom({ ...(state.roomById[roomId] || {}), ...(raw || {}), room_id: roomId });
  state.roomById[roomId] = updated;
  const idx = state.rooms.findIndex((r) => r.room_id === roomId);
  if (idx >= 0) state.rooms[idx] = updated;
  else state.rooms = sortedRooms([...state.rooms, updated]);
  emit();
  return updated;
}

export async function refreshFiles(roomId) {
  const data = await api.files(roomId);
  state.files[roomId] = (data.files || []).map(normalizeFile);
  emit();
}

export async function updateSettings(payload) {
  const next = await api.updateSettings(payload);
  state.settings = { ...state.settings, ...next };
  emit();
  return next;
}

export async function reloadHooks() {
  const res = await api.reloadHooks();
  const hooks = await api.hooks();
  state.hooks = hooks;
  emit();
  return res;
}

export async function uploadAvatar(kind, id, dataUrl) {
  const result = await api.uploadAvatar(kind, id, dataUrl);
  state.avatars = { ...state.avatars, [`${kind}:${id}`]: result };
  setCustomAvatars(state.avatars);
  emit();
  return result;
}

export async function resetAvatar(kind, id) {
  await api.deleteAvatar(kind, id);
  const next = { ...state.avatars };
  delete next[`${kind}:${id}`];
  state.avatars = next;
  setCustomAvatars(state.avatars);
  emit();
}

/* ------------------------------------------------------------------ SSE */

let approvalsTimer = null;
let everConnected = false;

/* SSE 可能在一轮里连发多条审批事件（多个成员同时卡在 tool_call），
 * 防抖后再拉一次列表，避免每个事件各打一次 HTTP。 */
function scheduleApprovalsRefresh(delay = 200) {
  clearTimeout(approvalsTimer);
  approvalsTimer = setTimeout(() => {
    approvalsTimer = null;
    refreshApprovals().catch(() => { /* 列表失败已在 state.approvals.error 里体现 */ });
  }, delay);
}

let skillProposalsTimer = null;

/* room.<id>.skill_proposed：只在「技能提案」面板打开时防抖刷新；
 * 面板没开就丢弃事件，别为后台房间白打接口。 */
function scheduleSkillProposalsRefresh(delay = 400) {
  clearTimeout(skillProposalsTimer);
  skillProposalsTimer = setTimeout(() => {
    skillProposalsTimer = null;
    refreshSkillProposals().catch(() => { /* 失败已记在 state.skillProposals.error */ });
  }, delay);
}

function connectEvents() {
  if (eventSource) return;
  state.connecting = true;
  emit();
  eventSource = openEventStream({
    onOpen: () => {
      state.connected = true;
      state.connecting = false;
      state.error = "";
      // 断线期间可能有人裁决过审批：重连时补一次拉取（首连由 boot() 负责）。
      if (everConnected || state.roomsError || !state.approvals.at) {
        scheduleApprovalsRefresh(60);
        refreshRooms().catch(() => {});
        refreshProjects().catch(() => {});
        refreshBots().catch(() => {});
        refreshHealth();
      }
      everConnected = true;
      emit();
    },
    onError: () => {
      state.connected = false;
      state.connecting = true;
      emit();
    },
    onEvent: (evt) => {
      try {
        applyEvent(evt);
      } catch (err) {
        console.error("[store] event apply failed", evt.topic, err);
      }
    },
  });
}

export function applyEvent(evt) {
  const { topic, payload } = evt;
  let changed = false;

  // room.<id>.skill_proposed —— 学习闭环新提案：面板开着才刷新，且落在 room
  // 分支之前处理（房间可能还没加载，事件仍然应当被消费掉）。
  if (/^room\.[^.]+\.skill_proposed$/.test(topic)) {
    if (state.skillProposals?.open) scheduleSkillProposalsRefresh(400);
    return;
  }

  // dm.<botId>.<kind> —— 1v1 私聊实时事件
  const dmMatch = topic.match(/^dm\.([^.]+)\.([a-zA-Z_]+)$/);
  if (dmMatch) {
    const [, botId, kind] = dmMatch;
    if (!state.dmMessages[botId]) state.dmMessages[botId] = [];
    const list = state.dmMessages[botId];
    const act = dmActivityFor(botId);

    switch (kind) {
      case "user_message": {
        const body = String(payload?.content ?? "");
        const stamp = payload?.ts || new Date().toISOString();
        const pending = [...list].reverse().find((m) => m.speaker === "user" && m.pending && m.content === body);
        if (pending) {
          pending.pending = false;
          pending.id = payload?.id || pending.id;
          pending.ts = stamp;
        } else if (!list.some((m) => m.id === payload?.id && payload?.id)) {
          list.push({
            id: payload?.id || uid("dmu"),
            bot_id: botId,
            speaker: "user",
            content: body,
            project_id: payload?.project_id || null,
            ts: stamp,
          });
        }
        state.dms[botId] = {
          ...(state.dms[botId] || { bot_id: botId }),
          message_count: list.length,
          last_content: body,
          last_ts: stamp,
        };
        changed = true;
        break;
      }
      case "turn_started": {
        act.busy = true;
        act.streamText = "";
        act.tools = [];
        const bot = state.botsById[botId];
        if (bot) bot.state = "working";
        changed = true;
        break;
      }
      case "delta": {
        act.busy = true;
        act.streamText += String(payload?.delta || "");
        changed = true;
        break;
      }
      case "tool_invoked": {
        act.busy = true;
        act.tools.push({
          id: payload?.call_id || uid("dmt"),
          tool: payload?.tool || "tool",
          name: payload?.tool || "tool",
          params: payload?.args || {},
          args: payload?.args || {},
          status: "running",
          state: "running",
          ts: Date.now(),
        });
        changed = true;
        break;
      }
      case "tool_result": {
        const running = [...act.tools].reverse().find(
          (t) =>
            (payload?.call_id ? t.id === payload.call_id : (t.tool === payload?.tool || t.name === payload?.tool)) &&
            (t.status === "running" || t.state === "running"),
        );
        if (running) {
          running.status = payload?.ok ? "ok" : "error";
          running.state = payload?.ok ? "success" : "error";
          running.ok = Boolean(payload?.ok);
          running.duration = payload?.ms ?? null;
          running.ms = payload?.ms ?? null;
          if (payload?.summary) running.output = payload.summary;
        }
        changed = true;
        break;
      }
      case "turn_completed": {
        act.busy = false;
        const body = String(payload?.content ?? act.streamText ?? "");
        const tools = Array.isArray(payload?.tools) && payload.tools.length ? payload.tools : [...act.tools];
        act.streamText = "";
        act.tools = [];
        const msgId = payload?.id || uid("dma");
        if (!list.some((m) => m.id === msgId)) {
          list.push({
            id: msgId,
            bot_id: botId,
            speaker: botId,
            content: body,
            tools,
            telemetry: payload?.telemetry || null,
            model: payload?.model || "",
            project_id: payload?.project_id || null,
            ts: payload?.ts || new Date().toISOString(),
          });
        }
        state.dms[botId] = {
          ...(state.dms[botId] || { bot_id: botId }),
          message_count: list.length,
          last_content: body,
          last_ts: payload?.ts || new Date().toISOString(),
        };
        const bot = state.botsById[botId];
        if (bot) bot.state = "idle";
        refreshContext();
        changed = true;
        break;
      }
      case "updated": {
        if (payload?.project_id !== undefined) {
          state.dmProjects[botId] = payload.project_id || null;
          changed = true;
        }
        break;
      }
      case "cleared": {
        state.dmMessages[botId] = [];
        state.dmActivity[botId] = newDmActivity();
        if (state.dms[botId]) {
          state.dms[botId] = { ...state.dms[botId], message_count: 0, last_content: "", last_ts: null };
        }
        changed = true;
        break;
      }
    }
    if (changed) emit();
    return;
  }

  // room.<id>.<kind>
  const roomMatch = topic.match(/^room\.([^.]+)\.([a-zA-Z_]+)$/);
  if (roomMatch) {
    const [, roomId, kind] = roomMatch;
    const room = state.roomById[roomId];
    const act = state.activity[roomId] || (state.activity[roomId] = newActivity());
    if (room) {
      switch (kind) {
        case "turn_completed": {
          const speaker = payload?.speaker || payload?.member;
          if (speaker) {
            /* Some gateways return reasoning as a separate field instead of
             * inline <think> tags — normalise both into one inline form. */
            const rawBody = String(payload?.content ?? "");
            const body = typeof payload?.reasoning === "string" && payload.reasoning.trim()
              ? `<think>${payload.reasoning}</think>${rawBody}`
              : rawBody;
            const stamp = payload?.timestamp || new Date().toISOString();
            if (String(speaker) === "user") {
              // Reconcile the optimistic bubble instead of duplicating it.
              const list = state.messages[roomId] || [];
              const pending = [...list].reverse().find((m) => m.type === "msg" && m.pending && m.content === body);
              if (pending) {
                pending.pending = false;
                pending.ts = stamp;
                changed = true;
                break;
              }
            }
            const turnToolsList = act.turnTools?.get(speaker) || [];
            const completedTools = turnToolsList.length ? [...turnToolsList] : (Array.isArray(payload?.tools) ? payload.tools : []);
            act.turnTools?.delete(speaker);
            const msg = {
              id: Number.isSafeInteger(evt.seq) ? `ev_${evt.seq}` : uid("m"),
              ...(Number.isSafeInteger(evt.seq) ? { seq: evt.seq } : {}),
              live: true, type: "msg", speaker: String(speaker), content: body, ts: stamp,
              messageSeq: Number(payload?.seq) || null,
              evidence: normalizeEvidenceStatus(payload?.evidence),
              tools: completedTools,
            };
            /* Reasoning models inline their chain-of-thought; record how long
             * they were visibly "thinking" so the pill can show "(Xs)".
             * Tool calls make the typing window unreliable → fall back to TTFT. */
            if (hasThinkTag(body)) {
              const startedAt = act.memberStarted?.get(String(speaker));
              const elapsed = startedAt ? Date.now() - startedAt : 0;
              const ttft = Number(payload?.telemetry?.ttft_ms) || undefined;
              msg.thinkMs = completedTools.length ? ttft : (elapsed || ttft);
            }
            act.memberStarted?.delete(String(speaker));
            changed = appendRoomEvent(roomId, msg) || changed;
            act.typing.delete(speaker);
            act.tools.delete(speaker);
            if (speaker !== "user") bumpUnread(roomId);
            lastMessageCache[roomId] = body;
            // 成员回合刚落库一条证据记录：合并刷新本群汇总（防抖，不打断渲染）。
            if (String(speaker) !== "user" && payload?.evidence) scheduleEvidenceRefresh(roomId);
          }
          break;
        }
        case "round_started": {
          act.revision = ++roomActivityRevision;
          act.round = true;
          act.roundId = payload?.round_id || null;
          if (payload?.workbench) room.settings = { ...room.settings, workbench: payload.workbench };
          changed = true;
          break;
        }
        case "round_completed": {
          act.revision = ++roomActivityRevision;
          act.round = false;
          act.roundId = null;
          act.typing.clear();
          act.tools.clear();
          if (payload?.workbench) room.settings = { ...room.settings, workbench: payload.workbench };
          changed = true;
          refreshRooms().catch(() => {});
          refreshContext();
          break;
        }
        case "member_started": {
          act.revision = ++roomActivityRevision;
          if (payload?.member) {
            act.typing.add(payload.member);
            act.memberStarted?.set(String(payload.member), Date.now());
          }
          act.round = true;
          changed = true;
          break;
        }
        case "member_finished": {
          act.revision = ++roomActivityRevision;
          if (payload?.member) {
            act.typing.delete(payload.member);
            act.tools.delete(payload.member);
            act.memberStarted?.delete(String(payload.member));
          }
          changed = true;
          break;
        }
        case "task_assigned": {
          const member = payload?.member || payload?.bot_id || payload?.assignee;
          if (!member) break;
          changed = appendRoomEvent(roomId, {
            id: Number.isSafeInteger(evt.seq) ? `ev_${evt.seq}` : uid("a"),
            ...(Number.isSafeInteger(evt.seq) ? { seq: evt.seq } : {}),
            type: "assign", member: String(member), live: true,
            from: typeof payload?.assigned_by === "string" ? payload.assigned_by : null,
            thinkingLevel: typeof payload?.thinking_level === "string" ? payload.thinking_level : null,
            task: String(payload?.task || payload?.instruction || ""),
            ts: new Date().toISOString(),
          }) || changed;
          break;
        }
        case "file_saved": {
          const fileId = payload?.file_id || payload?.fileId;
          if (!fileId) break;
          changed = appendRoomEvent(roomId, {
            id: uid("f"), type: "file", fileId: String(fileId), path: payload?.path,
            description: payload?.description, ts: new Date().toISOString(),
          }) || changed;
          refreshFiles(roomId).catch(() => {});
          break;
        }
        case "file_moved": {
          const fileId = payload?.file_id || payload?.fileId;
          if (!fileId) break;
          changed = appendRoomEvent(roomId, {
            id: uid("fm"), type: "file_moved", fileId: String(fileId),
            oldPath: payload?.old_path || payload?.from, newPath: payload?.new_path || payload?.to,
            ts: new Date().toISOString(),
          }) || changed;
          refreshFiles(roomId).catch(() => {});
          break;
        }
        case "permission_changed": {
          const member = payload?.member || payload?.bot_id;
          if (member) {
            room.member_permissions = room.member_permissions || {};
            room.member_permissions[member] = payload?.permissions || payload?.patch || room.member_permissions[member];
            changed = true;
          }
          break;
        }
        case "context_policy_changed": {
          if (room && payload?.policy) { room.context_policy = payload.policy; changed = true; }
          break;
        }
        case "subgroup_report": {
          changed = appendRoomEvent(roomId, {
            id: uid("sg"), type: "subgroup",
            subRoomId: payload?.sub_room_id || payload?.child_room_id || payload?.room_id,
            topic: payload?.topic || payload?.title,
            report: payload?.report ?? payload?.summary ?? payload?.content ?? "",
            ts: new Date().toISOString(),
          }) || changed;
          refreshRooms().catch(() => {});
          break;
        }
        case "updated": {
          const patch = payload && typeof payload === "object" ? payload : {};
          const merged = normalizeRoom({ ...room, ...patch, room_id: roomId });
          if (merged) {
            state.roomById[roomId] = merged;
            const idx = state.rooms.findIndex((r) => r.room_id === roomId);
            if (idx >= 0) state.rooms[idx] = merged;
            else state.rooms = sortedRooms([...state.rooms, merged]);
            changed = true;
          }
          break;
        }
        case "circuit_breaker_tripped": {
          act.round = false;
          changed = appendRoomEvent(roomId, {
            id: uid("cb"), type: "notice",
            content: "本轮发言达到上限，房间已暂停。发送新消息可继续。",
            ts: new Date().toISOString(),
          }) || changed;
          break;
        }
        case "circuit_breaker_reset": {
          act.round = false;
          changed = true;
          break;
        }
      }
    }
    if (changed) { markRoomUpdated(roomId); emit(); }
    return;
  }

  // worker.<bot>.approval_requested / approval_resolved —— 只触发防抖刷新，
  // 具体行与徽标数字以服务端为准（多端同时打开时也保持一致）。
  const approvalMatch = topic.match(/^(?:worker|agent)\.[^.]+\.(approval_requested|approval_resolved)$/);
  if (approvalMatch) {
    scheduleApprovalsRefresh(approvalMatch[1] === "approval_resolved" ? 120 : 250);
    return;
  }

  // worker.<bot>.turn_started / agent.<bot>.tool_invoked
  const agentMatch = topic.match(/^(?:worker|agent)\.([^.]+)\.(turn_started|turn_completed|tool_invoked|tool_result|state_changed)$/);
  if (agentMatch) {
    const [, botId, kind] = agentMatch;
    const threadRoom = evt.thread_id?.startsWith("room:") ? evt.thread_id.slice(5) : null;
    const targetRoomIds = threadRoom ? [threadRoom] : activeRoomIdsFor(botId);
    for (const roomId of targetRoomIds) {
      const act = state.activity[roomId];
      if (!act) continue;
      if (!act.turnTools) act.turnTools = new Map();
      if (!act.memberStarted) act.memberStarted = new Map();
      if (kind === "turn_started") {
        act.typing.add(botId);
        act.memberStarted.set(botId, Date.now());
        act.turnTools.set(botId, []);
      }
      if (kind === "turn_completed") {
        act.typing.delete(botId);
        act.tools.delete(botId);
        act.memberStarted.delete(botId);
      }
      if (kind === "tool_invoked") {
        const item = {
          id: payload?.call_id || uid("tc"),
          tool: payload?.tool || "tool",
          name: payload?.tool || "tool",
          params: payload?.args || {},
          args: payload?.args || {},
          status: "running",
          state: "running",
          ts: Date.now(),
        };
        act.tools.set(botId, item);
        const list = act.turnTools.get(botId) || [];
        list.push(item);
        act.turnTools.set(botId, list);
      }
      if (kind === "tool_result") {
        act.tools.delete(botId);
        const list = act.turnTools.get(botId) || [];
        const running = [...list].reverse().find(
          (t) =>
            (payload?.call_id ? t.id === payload.call_id : (t.tool === payload?.tool || t.name === payload?.tool)) &&
            (t.status === "running" || t.state === "running")
        );
        if (running) {
          running.status = payload?.ok ? "ok" : "error";
          running.state = payload?.ok ? "success" : "error";
          running.ok = Boolean(payload?.ok);
          running.duration = payload?.ms ?? null;
          running.ms = payload?.ms ?? null;
          running.durationMs = payload?.ms ?? null;
          running.output = payload?.summary || payload?.result || payload?.output || "";
        }
      }
      changed = true;
    }
    const bot = state.botsById[botId];
    if (bot) {
      bot.state = kind === "turn_started" ? "working" : (kind === "turn_completed" ? "idle" : bot.state);
    }
    if (state.chief.active) {
      if (kind === "tool_invoked") {
        state.chief.tools.push({ name: payload?.tool, args: payload?.args, ts: Date.now() });
        state.chief.tools = state.chief.tools.slice(-8);
        changed = true;
      }
    }
    if (changed) emitSoon();
    return;
  }

  switch (topic) {
    case "router.goal_received": {
      state.chief.active = true;
      state.chief.plan = null;
      state.chief.streamText = "";
      state.chief.thinkStartedAt = null;
      state.chief.thinkEndedAt = null;
      changed = true;
      break;
    }
    case "router.plan_decomposed": {
      state.chief.plan = {
        goal: payload?.goal || "",
        subtasks: (payload?.subtasks || []).map((s) => ({ ...s, status: "pending" })),
        startedAt: Date.now(),
      };
      changed = true;
      break;
    }
    case "router.subtask.dispatched": {
      updatePlanStep(payload?.subtask_id, "active");
      changed = true;
      break;
    }
    case "router.subtask.completed": {
      updatePlanStep(payload?.subtask_id, "done");
      changed = true;
      break;
    }
    case "router.subtask.failed": {
      updatePlanStep(payload?.subtask_id, "failed");
      changed = true;
      break;
    }
    case "router.synthesis_delta": {
      state.chief.active = true;
      state.chief.streamText += String(payload?.delta || "");
      /* Reasoning window: from the first <think> fragment until real answer
       * text starts, so the collapsed pill can show "已深度思考 (Xs)".
       * hasThinkTag is a cheap includes-guard; splitThink only runs once the
       * stream actually contains reasoning markers. Coalesce the resulting
       * re-render into one animation frame (skip the synchronous emit below). */
      if (!state.chief.thinkStartedAt && hasThinkTag(state.chief.streamText)) {
        state.chief.thinkStartedAt = Date.now();
      }
      if (state.chief.thinkStartedAt && !state.chief.thinkEndedAt) {
        if (splitThink(state.chief.streamText).answer) state.chief.thinkEndedAt = Date.now();
      }
      emitSoon();
      return;
    }
    case "router.synthesis_completed": {
      if (payload?.error) state.chief.messages.push({ id: uid("e"), type: "msg", speaker: "system", content: String(payload.error), error: true, ts: new Date().toISOString() });
      const summary = String(payload?.summary || "");
      const text = state.chief.streamText || summary;
      if (text) {
        state.chief.messages.push({
          id: uid("c"), type: "msg", speaker: "ChiefRouter", content: text, ts: new Date().toISOString(),
          thinkMs: state.chief.thinkStartedAt && state.chief.thinkEndedAt
            ? state.chief.thinkEndedAt - state.chief.thinkStartedAt
            : null,
        });
      }
      state.chief.active = false;
      state.chief.streamText = "";
      state.chief.plan = null;
      state.chief.tools = [];
      state.chief.thinkStartedAt = null;
      state.chief.thinkEndedAt = null;
      changed = true;
      refreshContext();
      break;
    }
    case "harness.task.completed":
    case "harness.task.failed":
    case "harness.task.rejected": {
      state.chief.active = false;
      refreshContext();
      changed = true;
      break;
    }
    case "context.stats.updated": {
      if (payload) { state.context = { ...(state.context || {}), ...payload }; changed = true; }
      break;
    }
    case "harness.room.created": {
      refreshRooms().catch(() => {});
      break;
    }
    case "harness.automation.updated": {
      if (payload && typeof payload === "object") {
        state.automation = { ...(state.automation || {}), ...payload };
        changed = true;
      } else {
        refreshAutomation().catch(() => {});
      }
      break;
    }
    case "harness.projects.updated": {
      refreshProjects().catch(() => {});
      break;
    }
  }

  if (changed) emit();
}

const lastMessageCache = {};

function markRoomUpdated(roomId) {
  const room = state.roomById[roomId];
  if (!room) return;
  room.updated_at = new Date().toISOString();
  const idx = state.rooms.findIndex((r) => r.room_id === roomId);
  if (idx >= 0) state.rooms[idx] = room;
  else state.rooms = sortedRooms([...state.rooms, room]);
}

function activeRoomIdsFor(botId) {
  const ids = [];
  for (const room of state.rooms) {
    if ((room.members || []).includes(botId)) {
      const act = state.activity[room.room_id];
      if (act && (act.round || act.typing.has(botId))) ids.push(room.room_id);
    }
  }
  return ids;
}

function updatePlanStep(subtaskId, status) {
  if (!state.chief.plan || !subtaskId) return;
  const step = state.chief.plan.subtasks.find((s) => s.id === subtaskId);
  if (step) step.status = status;
}

export function roomLastPreview(roomId) {
  if (lastMessageCache[roomId]) {
    return cleanPreviewText(lastMessageCache[roomId]).slice(0, 60);
  }
  const list = state.messages[roomId] || [];
  const msg = [...list].reverse().find((m) => m.type === "msg" && m.speaker !== "user");
  return msg ? cleanPreviewText(msg.content).slice(0, 60) : "";
}

export function activeMembers(roomId) {
  const act = state.activity[roomId];
  if (!act) return [];
  const ids = new Set([...act.typing.keys(), ...act.tools.keys()]);
  return Array.from(ids).map((id) => ({
    id,
    tool: act.tools.get(id)?.name || null,
  }));
}

export function profileOf(botId) {
  return profileFor(botId, state.botsById[botId]);
}

/* Identity/badge/tagline for a member, using backend bot records with local
 * archetype fallbacks. Emojis are intentionally suppressed for vector UI consistency. */
export function memberIdentity(botId) {
  const bot = state.botsById[botId] || {};
  const p = profileOf(botId);
  return {
    id: botId,
    name: p.name,
    role: p.role,
    emoji: "",
    badge: bot.badge || p.badge || "",
    tagline: bot.tagline || p.tagline || "",
    color: p.color || bot.color || "var(--text-2)",
  };
}

export function roomTitle(room) {
  if (!room) return "群聊";
  return room.title || `群聊 ${room.room_id}`;
}

export function childRooms(roomId) {
  return state.rooms.filter((r) => r.parent_room_id === roomId);
}
