// js/db-client.js
// Frontend Database Bridge: Auto-migrates browser localStorage -> Normalized SQLite/MySQL backend,
// falls back gracefully to localStorage when hosted as static HTML without Python backend.

export function createDbClient() {
  let online = false;
  let healthInfo = null;
  let saveTimer = null;
  let inFlightSave = null;
  let lastSavedAt = null;
  let lastError = '';
  let onStatusChange = null;

  async function apiJson(url, options = {}) {
    const resp = await fetch(url, {
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      ...options,
    });
    const text = await resp.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Server trả về dữ liệu không phải JSON (${resp.status})`);
    }
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  function notifyStatus() {
    if (onStatusChange) onStatusChange(getStatus());
  }

  function isBundleEmpty(bundle) {
    if (!bundle) return true;
    const tCnt = bundle.masterDb?.teachers?.length || 0;
    const hCnt = bundle.smartMeta?.examHistory?.length || 0;
    const tplCnt = (bundle.smartMeta?.councilTemplates?.length || 0) + (bundle.smartMeta?.matrixTemplates?.length || 0);
    const sCnt = bundle.smartExam?.shifts?.length || 0;
    const cCnt = bundle.classicState?.councils?.reduce((acc, c) => acc + (c.teachers?.length || 0), 0) || 0;
    return tCnt === 0 && hCnt === 0 && tplCnt === 0 && sCnt === 0 && cCnt === 0;
  }

  async function init({ getLocalBundle, applyLoadedBundle, onStatus }) {
    onStatusChange = onStatus || null;
    try {
      const health = await apiJson('/api/health', { method: 'GET' });
      online = true;
      healthInfo = health;
      lastError = '';

      const loadRes = await apiJson('/api/state/load', { method: 'GET' });
      const dbBundle = loadRes.bundle || {};
      const localBundle = getLocalBundle();

      let migrated = false;
      if (isBundleEmpty(dbBundle) && !isBundleEmpty(localBundle)) {
        const saveRes = await apiJson('/api/state/save', {
          method: 'POST',
          body: JSON.stringify(localBundle),
        });
        healthInfo = { ...healthInfo, counts: saveRes.counts };
        lastSavedAt = saveRes.savedAt || new Date().toISOString();
        migrated = true;
      } else if (!isBundleEmpty(dbBundle) || dbBundle.smartExam || dbBundle.classicState) {
        applyLoadedBundle(dbBundle);
        if (dbBundle.dbInfo) {
          healthInfo = { ...healthInfo, counts: dbBundle.dbInfo.counts };
        }
      }

      notifyStatus();
      return { online: true, migrated, health: healthInfo };
    } catch (err) {
      online = false;
      healthInfo = null;
      lastError = err?.message || 'Offline';
      notifyStatus();
      return { online: false, migrated: false, error: lastError };
    }
  }

  async function saveNow(bundle) {
    if (!online) return null;
    try {
      const p = apiJson('/api/state/save', {
        method: 'POST',
        body: JSON.stringify(bundle),
      });
      inFlightSave = p;
      const res = await p;
      inFlightSave = null;
      lastSavedAt = res.savedAt || new Date().toISOString();
      if (healthInfo) healthInfo.counts = res.counts || healthInfo.counts;
      lastError = '';
      notifyStatus();
      return res;
    } catch (err) {
      inFlightSave = null;
      lastError = err?.message || 'Lỗi lưu DB';
      notifyStatus();
      return null;
    }
  }

  function scheduleSave(getBundleFn) {
    if (!online) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveNow(getBundleFn());
    }, 380);
  }

  function flushKeepalive(getBundleFn) {
    if (!online) return;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    try {
      fetch('/api/state/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(getBundleFn()),
        keepalive: true,
      }).catch(() => {});
    } catch {
      // ignore unload error
    }
  }

  async function refreshStats() {
    if (!online) throw new Error('Đang chạy chế độ Offline (chỉ có localStorage). Hãy khởi động server.py để dùng SQLite/MySQL.');
    const stats = await apiJson('/api/db/stats', { method: 'GET' });
    healthInfo = { ...healthInfo, ...stats };
    notifyStatus();
    return stats;
  }

  async function syncDirect(direction = 'bidirectional') {
    const res = await apiJson('/api/db/sync', {
      method: 'POST',
      body: JSON.stringify({ direction }),
    });
    await refreshStats();
    return res;
  }

  async function syncRemoteWasmer({ remoteUrl, syncToken = '', direction = 'bidirectional' }) {
    const res = await apiJson('/api/db/remote-sync', {
      method: 'POST',
      body: JSON.stringify({ remoteUrl, syncToken, direction }),
    });
    await refreshStats();
    return res;
  }

  function getStatus() {
    if (!online) {
      return {
        online: false,
        label: 'Browser Cache',
        badgeText: '💾 Trình duyệt',
        primaryDialect: 'localStorage',
        secondaryDialect: null,
        counts: null,
        lastSavedAt,
        lastError,
      };
    }
    const pri = healthInfo?.primaryDialect === 'mysql' ? 'MySQL' : 'SQLite';
    const sec = healthInfo?.secondaryDialect === 'sqlite' ? 'SQLite' : healthInfo?.secondaryDialect === 'mysql' ? 'MySQL' : null;
    return {
      online: true,
      label: sec ? `${pri} + ${sec}` : pri,
      badgeText: sec ? `🗄️ ${pri} + ${sec}` : `🗄️ ${pri}`,
      mode: healthInfo?.mode || 'sqlite',
      primaryDialect: healthInfo?.primaryDialect || 'sqlite',
      secondaryDialect: healthInfo?.secondaryDialect || null,
      hasMysqlEnv: Boolean(healthInfo?.hasMysqlEnv),
      sqlitePath: healthInfo?.sqlitePath || '',
      warning: healthInfo?.warning || '',
      counts: healthInfo?.counts || {},
      syncHistory: healthInfo?.syncHistory || [],
      lastSavedAt,
      lastError,
    };
  }

  return {
    init,
    saveNow,
    scheduleSave,
    flushKeepalive,
    refreshStats,
    syncDirect,
    syncRemoteWasmer,
    getStatus,
    getDownloadSqliteUrl: () => '/api/db/download-sqlite',
    getDumpSqlUrl: (dialect = 'mysql') => `/api/db/dump-sql?dialect=${encodeURIComponent(dialect)}`,
    waitPending: () => inFlightSave,
  };
}
