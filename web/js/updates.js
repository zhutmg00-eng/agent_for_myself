
const RELEASES = "https://github.com/zhutmg00-eng/agent_for_myself/releases";
const CHECK_INTERVAL = 4 * 60 * 60 * 1000;
const PREF_KEY = "agentfusion:update-notifications";
const DISMISS_KEY = "agentfusion:dismissed-update-versions";
const watchers = new Set();
const knownStatuses = new Set(["available", "current", "unavailable", "unsupported"]);

function readPreference(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function savePreference(key, value) {
  try { localStorage.setItem(key, value); } catch { /* use in-memory settings */ }
}
function readDismissed() {
  try {
    const list = JSON.parse(readPreference(DISMISS_KEY));
    return new Set(Array.isArray(list) ? list.filter((entry) => typeof entry === "string") : []);
  } catch { return new Set(); }
}

let auto = readPreference(PREF_KEY) !== "off";
const dismissed = readDismissed();
let report = null;
let pending = null;
let lastAttempt = null;
let timer = null;
let preferencesReady = false;
let preferenceWrites = Promise.resolve();
let previousSettingsPaint = null;
const PREFERENCE_PATH = "/api/update/preferences";

export function safeReleaseUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === "https://github.com" && !url.username && !url.password && !url.search && !url.hash &&
        /^\/zhutmg00-eng\/agent_for_myself\/releases(?:\/(?:latest|tag\/[a-zA-Z0-9][a-zA-Z0-9._+-]{0,100}))?\/?$/.test(url.pathname)) return url.href;
  } catch { /* use the canonical releases page */ }
  return RELEASES;
}

function updateWatchers() {
  for (const update of watchers) update();
}

export function checkForUpdate({ manual = false } = {}) {
  if (pending) return pending;
  lastAttempt = Date.now();
  pending = (async () => {
    try {
      const reply = await fetch("/api/update/status" + (manual ? "?refresh=1" : ""), {
        signal: AbortSignal.timeout(18_000), cache: "no-store",
      });
      if (!reply.ok) throw Error("check failed");
      const data = await reply.json();
      if (!knownStatuses.has(data?.status)) throw Error("unknown update response");
      report = data;
    } catch {
      report = { ...report, status: "unavailable", stale: Boolean(report?.checked_at) };
    } finally {
      pending = null;
      updateWatchers();
    }
    return report;
  })();
  updateWatchers();
  return pending;
}

function checkIfDue() {
  if (preferencesReady && auto && (lastAttempt === null || Date.now() - lastAttempt >= CHECK_INTERVAL)) void checkForUpdate();
}

async function loadPreferences() {
  try {
    const response = await fetch(PREFERENCE_PATH, { signal: AbortSignal.timeout(3500), cache: "no-store" });
    if (!response.ok) throw Error("preferences unavailable");
    const data = await response.json();
    if (typeof data?.enabled === "boolean") {
      auto = data.enabled;
      savePreference(PREF_KEY, auto ? "on" : "off");
    }
    if (typeof data?.dismissed_version === "string") {
      dismissed.add(data.dismissed_version);
      savePreference(DISMISS_KEY, JSON.stringify([...dismissed].slice(-30)));
    }
  } catch { /* keep the origin-local fallback */ }
  finally {
    preferencesReady = true;
    updateWatchers();
    checkIfDue();
  }
}

function persistPreferences(change) {
  preferenceWrites = preferenceWrites.then(async () => {
    try {
      await fetch(PREFERENCE_PATH, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change), signal: AbortSignal.timeout(3500),
      });
    } catch { /* localStorage already holds the preference */ }
  });
}

function dismiss(version) {
  dismissed.add(version);
  savePreference(DISMISS_KEY, JSON.stringify([...dismissed].slice(-30)));
  persistPreferences({ dismissed_version: version });
  updateWatchers();
}

export function startUpdateNotifications() {
  if (timer !== null) return;
  const notice = document.createElement("aside");
  notice.className = "update-notice";
  notice.hidden = true;
  notice.setAttribute("aria-label", "应用更新");
  notice.innerHTML = `<p role="status" aria-live="polite"></p><div class="update-notice-actions">
    <a class="btn sm" target="_blank" rel="noopener noreferrer" href="${RELEASES}">查看发行页</a>
    <button class="btn sm ghost" type="button">关闭此版本提醒</button></div>`;
  const message = notice.querySelector("p");
  const link = notice.querySelector("a");
  const close = notice.querySelector("button");
  close.addEventListener("click", () => { if (report?.latest_version) dismiss(report.latest_version); });
  document.body.append(notice);
  const paint = () => {
    const next = report?.latest_version;
    const visible = Boolean(auto && report?.status === "available" && !report.stale && next && !dismissed.has(next));
    const copy = visible ? `有新版本：${next}（当前 ${report.current_version || "未知"}）` : "";
    if (message.textContent !== copy) message.textContent = copy;
    if (visible) link.href = safeReleaseUrl(report.release_url);
    notice.hidden = !visible;
  };
  watchers.add(paint);
  timer = setInterval(checkIfDue, CHECK_INTERVAL);
  window.addEventListener("focus", checkIfDue);
  document.addEventListener("visibilitychange", checkIfDue);
  paint();
  void loadPreferences();
}

export function updateSettingsHTML() {
  return `<section class="settings-section" aria-labelledby="update-heading">
    <h3 id="update-heading">软件更新</h3>
    <div class="set-card" data-update-settings>
      <div class="set-row">
        <div class="set-copy"><div class="set-name">检查 GitHub 发行版</div>
          <div class="set-desc">仅检查版本；如有更新，由你在发行页下载与安装。</div></div>
        <button class="btn sm" data-update-check type="button">检查更新</button>
      </div>
      <div class="set-row">
        <div class="set-copy"><p class="set-name" data-update-state role="status" aria-live="polite"></p>
          <div class="set-desc" data-update-time></div></div>
        <a class="btn sm" data-update-link href="${RELEASES}" target="_blank" rel="noopener noreferrer">查看 GitHub 发行页</a>
      </div>
      <div class="set-row">
        <div class="set-copy"><label class="set-name" for="update-auto">自动提醒新版本</label>
          <div class="set-desc">启动时检查，应用打开期间约每 4 小时检查。</div></div>
        <input data-update-auto id="update-auto" type="checkbox">
      </div>
    </div>
  </section>`;
}

export function bindUpdateSettings(root) {
  const list = root.querySelector("[data-update-settings]");
  if (!list) return;
  const toggle = list.querySelector("[data-update-auto]");
  const button = list.querySelector("[data-update-check]");
  const message = list.querySelector("[data-update-state]");
  const time = list.querySelector("[data-update-time]");
  const link = list.querySelector("[data-update-link]");
  const paint = () => {
    if (!list.isConnected) { watchers.delete(paint); return; }
    toggle.checked = auto;
    toggle.disabled = !preferencesReady;
    button.disabled = Boolean(pending);
    button.textContent = pending ? "正在检查…" : "检查更新";
    const version = report?.current_version;
    const copy = report?.status === "available" ? `有新版本 ${report.latest_version}（当前 ${version}）`
      : report?.status === "current" ? (String(report.latest_version || "").replace(/^v/i, "") === String(version || "").replace(/^v/i, "")
        ? `已是最新版本（${version}）` : `当前版本不低于 GitHub 最新版（${version}）`)
      : report?.status === "unsupported" ? "此版本不支持检查 GitHub 发行版。"
      : report?.status === "unavailable" ? "未能确认最新版本，请稍后重试。"
      : "尚未检查更新。";
    message.textContent = pending ? "正在查询 GitHub 发行版…" : copy;
    const stamp = report?.checked_at ? new Date(report.checked_at) : null;
    time.textContent = stamp && Number.isFinite(stamp.valueOf())
      ? `${report.stale ? "缓存结果" : "最近检查"} · ${stamp.toLocaleString("zh-CN")}` : "";
    link.href = safeReleaseUrl(report?.release_url);
  };
  watchers.delete(previousSettingsPaint);
  previousSettingsPaint = paint;
  watchers.add(paint);
  toggle.addEventListener("change", () => {
    auto = toggle.checked;
    savePreference(PREF_KEY, auto ? "on" : "off");
    persistPreferences({ enabled: auto });
    updateWatchers();
    if (auto) checkIfDue();
  });
  button.addEventListener("click", () => void checkForUpdate({ manual: true }));
  paint();
}
