// js/db-client.js
// Frontend Database Bridge with Optimistic Concurrency Control (Revision Check),
// strict dirty tracking (zero blind writes on read-only views/tab switches),
// and automatic background sync when another device updates the database.

export function createDbClient() {
  let online = false;
  let healthInfo = null;
  let currentRevision = 0;
  let dirty = false;
  let pendingExplicitReset = false;
  let saveTimer = null;
  let inFlightSave = null;
  let pollTimer = null;
  let pollInFlight = false;
  let lastSavedAt = null;
  let lastError = '';
  let conflictActive = false;

  let onStatusChange = null;
  let onRemoteUpdateCb = null;
  let onConflictCb = null;
  let latestGetBundleFn = null;

  async function rawApiFetch(url, options = {}) {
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
    return { status: resp.status, ok: resp.ok, data };
  }

  async function apiJson(url, options = {}) {
    const { status, ok, data } = await rawApiFetch(url, options);
    if (!ok || data.ok === false) {
      const err = new Error(data.error || `HTTP ${status}`);
      err.status = status;
      err.data = data;
      throw err;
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
    return tCnt === 0 && hCnt === 0 && tplCnt === 0 && sCnt === 0;
  }

  function hasRealLocalData(bundle) {
    if (!bundle) return false;
    const tCnt = bundle.masterDb?.teachers?.length || 0;
    const sCnt = bundle.smartExam?.shifts?.length || 0;
    const hCnt = bundle.smartMeta?.examHistory?.length || 0;
    return tCnt > 0 || sCnt > 0 || hCnt > 0;
  }

  async function checkRemoteVersion() {
    if (!online || inFlightSave || pollInFlight || conflictActive) return;
    pollInFlight = true;
    try {
      const ver = await apiJson('/api/state/version', { method: 'GET' });
      const serverRev = Number(ver.revision || 0);
      if (serverRev > currentRevision) {
        const loadRes = await apiJson('/api/state/load', { method: 'GET' });
        const freshBundle = loadRes.bundle || {};
        if (!dirty && !saveTimer) {
          currentRevision = Number(freshBundle.revision || serverRev);
          if (freshBundle.dbInfo) {
            healthInfo = { ...healthInfo, counts: freshBundle.dbInfo.counts };
          }
          if (onRemoteUpdateCb) onRemoteUpdateCb(freshBundle);
          notifyStatus();
        } else if (onConflictCb) {
          conflictActive = true;
          onConflictCb({
            reason: 'REMOTE_AHEAD',
            serverRevision: Number(freshBundle.revision || serverRev),
            serverUpdatedAt: freshBundle.updatedAt || ver.updatedAt || '',
            serverBundle: freshBundle,
            localBundle: latestGetBundleFn ? latestGetBundleFn() : null,
          });
        }
      }
    } catch {
      // ignore transient poll failures
    } finally {
      pollInFlight = false;
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        checkRemoteVersion();
      }
    }, 6000);
    window.addEventListener('focus', checkRemoteVersion);
    document.addEventListener('visibilitychange', handleVisibilityCheck);
  }

  function handleVisibilityCheck() {
    if (document.visibilityState === 'visible') {
      checkRemoteVersion();
    }
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    window.removeEventListener('focus', checkRemoteVersion);
    document.removeEventListener('visibilitychange', handleVisibilityCheck);
  }

  async function init({ getLocalBundle, applyLoadedBundle, onStatus, onRemoteUpdate, onConflict }) {
    onStatusChange = onStatus || null;
    onRemoteUpdateCb = onRemoteUpdate || null;
    onConflictCb = onConflict || null;
    latestGetBundleFn = getLocalBundle || null;

    try {
      const health = await apiJson('/api/health', { method: 'GET' });
      online = true;
      healthInfo = health;
      lastError = '';

      const loadRes = await apiJson('/api/state/load', { method: 'GET' });
      const dbBundle = loadRes.bundle || {};
      currentRevision = Number(dbBundle.revision || 0);
      const localBundle = getLocalBundle();

      let migrated = false;
      // Only migrate localStorage -> DB if server DB is genuinely brand new (revision === 0 & empty)
      // AND local device holds real user Smart data. Never overwrite populated server DB!
      if (currentRevision === 0 && isBundleEmpty(dbBundle) && hasRealLocalData(localBundle)) {
        const saveRes = await apiJson('/api/state/save', {
          method: 'POST',
          body: JSON.stringify({
            ...localBundle,
            baseRevision: 0,
            force: false,
            explicitReset: false,
          }),
        });
        currentRevision = Number(saveRes.revision || 1);
        healthInfo = { ...healthInfo, counts: saveRes.counts };
        lastSavedAt = saveRes.savedAt || new Date().toISOString();
        migrated = true;
      } else if (!isBundleEmpty(dbBundle) || currentRevision > 0 || dbBundle.smartExam || dbBundle.classicState) {
        applyLoadedBundle(dbBundle);
        if (dbBundle.dbInfo) {
          healthInfo = { ...healthInfo, counts: dbBundle.dbInfo.counts };
        }
      }

      dirty = false;
      pendingExplicitReset = false;
      conflictActive = false;
      startPolling();
      notifyStatus();
      return { online: true, migrated, revision: currentRevision, health: healthInfo };
    } catch (err) {
      online = false;
      healthInfo = null;
      lastError = err?.message || 'Offline';
      notifyStatus();
      return { online: false, migrated: false, error: lastError };
    }
  }

  async function saveNow(bundle, { force = false, explicitReset = false } = {}) {
    if (!online) return null;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    const payload = {
      ...bundle,
      baseRevision: currentRevision,
      force: Boolean(force),
      explicitReset: Boolean(explicitReset || pendingExplicitReset),
    };
    try {
      const p = rawApiFetch('/api/state/save', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      inFlightSave = p;
      notifyStatus();
      const { status, ok, data } = await p;
      inFlightSave = null;

      if (status === 409 && data?.conflict) {
        dirty = true;
        conflictActive = true;
        lastError = 'Xung đột đồng bộ từ thiết bị khác';
        notifyStatus();
        if (onConflictCb) {
          onConflictCb({
            reason: data.reason || 'REVISION_CONFLICT',
            serverRevision: Number(data.serverRevision || currentRevision),
            serverUpdatedAt: data.serverUpdatedAt || '',
            serverBundle: data.bundle || null,
            localBundle: bundle,
          });
        }
        return { conflict: true, ...data };
      }

      if (!ok || data.ok === false) {
        throw new Error(data.error || `HTTP ${status}`);
      }

      currentRevision = Number(data.revision || currentRevision + 1);
      dirty = false;
      pendingExplicitReset = false;
      conflictActive = false;
      lastSavedAt = data.savedAt || new Date().toISOString();
      if (healthInfo) healthInfo.counts = data.counts || healthInfo.counts;
      lastError = '';
      notifyStatus();
      return data;
    } catch (err) {
      inFlightSave = null;
      lastError = err?.message || 'Lỗi lưu dữ liệu';
      notifyStatus();
      return null;
    }
  }

  function scheduleSave(getBundleFn, { explicitReset = false } = {}) {
    latestGetBundleFn = getBundleFn || latestGetBundleFn;
    if (!online) return;
    dirty = true;
    if (explicitReset) pendingExplicitReset = true;
    notifyStatus();
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (dirty && !conflictActive && latestGetBundleFn) {
        saveNow(latestGetBundleFn(), { explicitReset: pendingExplicitReset });
      }
    }, 400);
  }

  function flushKeepalive(getBundleFn) {
    // CRITICAL SAFETY RULE: Never write on tab blur / unload unless THIS tab actually made local edits!
    if (!online || !dirty || conflictActive) return;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    const bundle = getBundleFn ? getBundleFn() : latestGetBundleFn ? latestGetBundleFn() : null;
    if (!bundle) return;
    try {
      fetch('/api/state/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...bundle,
          baseRevision: currentRevision,
          force: false,
          explicitReset: pendingExplicitReset,
        }),
        keepalive: true,
      }).catch(() => {});
    } catch {
      // ignore unload error
    }
  }

  function acceptServerRevision(newRev) {
    currentRevision = Number(newRev || currentRevision);
    dirty = false;
    pendingExplicitReset = false;
    conflictActive = false;
    lastError = '';
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    notifyStatus();
  }

  async function pullLatestFromServer() {
    if (!online) return null;
    const loadRes = await apiJson('/api/state/load', { method: 'GET' });
    const bundle = loadRes.bundle || {};
    acceptServerRevision(bundle.revision || currentRevision);
    return bundle;
  }

  function getStatus() {
    if (!online) {
      return {
        online: false,
        syncText: 'Lưu trên trình duyệt',
        syncTone: 'offline',
        revision: currentRevision,
        dirty,
        saving: false,
        conflict: false,
        counts: null,
        lastSavedAt,
        lastError,
      };
    }
    if (conflictActive) {
      return {
        online: true,
        syncText: 'Cần đồng bộ lại',
        syncTone: 'warn',
        revision: currentRevision,
        dirty,
        saving: false,
        conflict: true,
        counts: healthInfo?.counts || {},
        lastSavedAt,
        lastError,
      };
    }
    if (inFlightSave || dirty) {
      return {
        online: true,
        syncText: 'Đang lưu đồng bộ...',
        syncTone: 'saving',
        revision: currentRevision,
        dirty,
        saving: true,
        conflict: false,
        counts: healthInfo?.counts || {},
        lastSavedAt,
        lastError,
      };
    }
    return {
      online: true,
      syncText: 'Đã đồng bộ',
      syncTone: 'ok',
      revision: currentRevision,
      dirty: false,
      saving: false,
      conflict: false,
      counts: healthInfo?.counts || {},
      lastSavedAt,
      lastError,
    };
  }

  return {
    init,
    saveNow,
    scheduleSave,
    flushKeepalive,
    acceptServerRevision,
    pullLatestFromServer,
    checkRemoteVersion,
    stopPolling,
    isDirty: () => dirty,
    getRevision: () => currentRevision,
    getStatus,
    waitPending: () => inFlightSave,
  };
}
