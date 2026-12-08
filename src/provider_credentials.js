const PREFIX = "provider_credential_v1:";

function idFor(connection) {
  return JSON.stringify([connection.provider, connection.gatewayUrl]);
}

export function checkedApiKey(raw) {
  if (typeof raw !== "string" || raw.length > 8192 || /[\x00-\x1f\x7f]/.test(raw)) {
    const error = new Error("API Key 格式无效。");
    error.status = 400;
    throw error;
  }
  const key = raw.trim();
  if (key && !/^[\x21-\x7e]+$/.test(key)) {
    const error = new Error("API Key 格式无效。");
    error.status = 400;
    throw error;
  }
  return key;
}

/** Secret values are available only to the backend. No plaintext fallback on disk. */
export function createProviderVault({ store, crypto, environment } = {}) {
  const active = new Map();
  const cleared = new Set();
  const storageKey = (id) => PREFIX + id;
  return {
    async load(connection) {
      const id = idFor(connection);
      if (active.has(id) || cleared.has(id)) return;
      if (crypto && typeof store?.getKV === "function") {
        try {
          const encrypted = store.getKV(storageKey(id), null);
          if (typeof encrypted === "string" && encrypted.length <= 64000) {
            const stored = JSON.parse(await crypto.decrypt(encrypted));
            if (stored.id === id && stored.key) {
              active.set(id, { key: checkedApiKey(stored.key), mode: "os" });
              return;
            }
          }
        } catch { /* fail closed on unreadable or copied encrypted credentials */ }
      }
      if (environment && id === idFor(environment) && environment.apiKey) {
        active.set(id, { key: environment.apiKey, mode: "environment" });
      }
    },
    async save(connection, rawKey) {
      const id = idFor(connection);
      const key = checkedApiKey(rawKey);
      let sealed = null;
      if (key && crypto && typeof store?.setKV === "function") {
        try {
          sealed = await crypto.encrypt(JSON.stringify({ id, key }));
          if (typeof sealed !== "string" || !sealed) sealed = null;
        } catch { /* session-only storage */ }
      }
      // Clearing or overwriting a key must not resurrect a previous persisted value on restart.
      try { store?.setKV?.(storageKey(id), sealed); }
      catch {
        const error = new Error("无法安全更新旧凭证，当前设置未更改。");
        error.status = 500;
        throw error;
      }
      if (key) {
        cleared.delete(id);
        active.set(id, { key, mode: sealed ? "os" : "session" });
      } else {
        cleared.add(id);
        active.delete(id);
      }
    },
    key(connection) { return active.get(idFor(connection))?.key || ""; },
    state(connection) {
      const item = active.get(idFor(connection));
      return { api_key_configured: Boolean(item?.key), credential_persistence: item?.mode || "none" };
    },
  };
}
