// Read public release metadata only. An update check never downloads or executes an installer.
export const UPDATE_REPOSITORY = "zhutmg00-eng/AgentFusion";
export const RELEASES_URL = "https://github.com/" + UPDATE_REPOSITORY + "/releases";
// Use the immutable repository ID so a future rename cannot redirect this metadata request.
export const LATEST_RELEASE_API = "https://api.github.com/repositories/1448093091/releases/latest";
const NORMAL_TTL = 20 * 60_000;
const RETRY_TTL = 5 * 60_000;
const MANUAL_TTL = 20_000;

function parseVersion(input) {
  const text = typeof input === "string" ? input : "";
  if (!/^(?:0|[1-9][0-9]{0,7})\.(?:0|[1-9][0-9]{0,7})\.(?:0|[1-9][0-9]{0,7})$/.test(text)) return null;
  return text.split(".").map(Number);
}

function compareVersion(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return Math.sign(a[i] - b[i]);
  return 0;
}

export function createUpdateChecker({ currentVersion, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const version = parseVersion(currentVersion);
  const empty = { status: version ? "unavailable" : "unsupported", current_version: String(currentVersion || ""), latest_version: null, release_url: RELEASES_URL, checked_at: null, stale: false };
  let state = empty, lastSuccess = null, lastAttempt = -Infinity, failed = false, inFlight;
  async function request() {
    try {
      const response = await fetchImpl(LATEST_RELEASE_API, {
        redirect: "error", signal: AbortSignal.timeout(5000),
        headers: { accept: "application/vnd.github+json", "user-agent": "AgentFusion-Update-Checker" },
      });
      if (!response.ok) throw new Error("Release index unavailable");
      const release = await response.json();
      const tag = release?.tag_name;
      const latest = typeof tag === "string" && tag.startsWith("v") ? parseVersion(tag.slice(1)) : null;
      if (!latest || release.draft !== false || release.prerelease !== false || !release.published_at) throw new Error("Not an official release");
      const installer = "AgentFusion-" + tag.slice(1) + "-win-x64-setup.exe";
      const has = (name) => Array.isArray(release.assets) && release.assets.some(asset =>
        asset?.name === name && asset.state === "uploaded" && Number.isSafeInteger(asset.size) && asset.size > 0);
      // Both published files must be ready; don't notify for a tag with no distribution yet.
      if (!has(installer) || !has(installer + ".sha256")) throw new Error("Release has no complete Windows package");
      state = {
        ...empty, status: compareVersion(latest, version) > 0 ? "available" : "current",
        latest_version: tag.slice(1), release_url: RELEASES_URL + "/tag/" + tag,
        checked_at: new Date(now()).toISOString(),
      };
      lastSuccess = state; failed = false;
    } catch {
      failed = true;
      state = lastSuccess
        ? { ...lastSuccess, status: lastSuccess.status === "available" ? "available" : "unavailable", stale: true }
        : empty;
    }
    return { ...state };
  }
  return {
    async check({ refresh = false } = {}) {
      if (!version) return { ...empty };
      if (inFlight) return inFlight;
      const time = now();
      if (time - lastAttempt < (refresh ? MANUAL_TTL : failed ? RETRY_TTL : NORMAL_TTL)) return { ...state };
      lastAttempt = time;
      inFlight = request().finally(() => { inFlight = null; });
      return inFlight;
    },
  };
}
