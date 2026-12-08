// js/db-client.js
// Per-Device Isolated Storage Bridge:
// Each device generates and stores its own unique `deviceId` in localStorage.
// All server reads/writes are strictly partitioned by `deviceId` (device_states table),
// so Device A and Device B keep completely independent data and NEVER overwrite or sync each other.

const DEVICE_ID_KEY = 'xep_giam_thi_device_id_v1';

function generateDeviceId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    }
  } catch {
    // fallback below
  }
  const rnd = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  return `dev_${rnd.slice(0, 16)}`;
}

function loadOrCreateDeviceId() {
  try {
    const existing = String(localStorage.getItem(DEVICE_ID_KEY) || '').trim();
    if (existing && /^[A-Za-z0-9._:-]{6,96}$/.test(existing)) {
      return existing;
    }
    const fresh = generateDeviceId();
    localStorage.setItem(DEVICE_ID_KEY, fresh);
    return fresh;
  } catch {
    return generateDeviceId();
  }
}

export function createDbClient() {
  let deviceId = loadOrCreateDeviceId();
  let online = false;
  let healthInfo = null;
  let currentRevision = 0;
  let dirty = false;
  let pendingExplicitReset = false;
  let saveTimer = null;
  let inFlightSave = null;
  let lastSavedAt = null;
  let lastError = '';
  let conflictActive = false;

  let onStatusChange = null;
  let onConflictCb = null;
  let latestGetBundleFn = null;

  function shortDeviceCode() {
    const clean = deviceId.replace(/^dev_/i, '').toUpperCase();
    return clean.slice(0, 6) || deviceId.slice(0, 6).toUpperCase();
  }

  async function rawApiFetch(url, options = {}) {
    const resp = await fetch(url, {
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Id': deviceId,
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

  async function init({ getLocalBundle, applyLoadedBundle, onStatus, onConflict }) {
    onStatusChange = onStatus || null;
    onConflictCb = onConflict || null;
    latestGetBundleFn = getLocalBundle || null;

    try {
      const health = await apiJson('/api/health', { method: 'GET' });
      online = true;
      healthInfo = health;
      lastError = '';

      const loadRes = await apiJson(`/api/state/load?deviceId=${encodeURIComponent(deviceId)}`, { method: 'GET' });
      const dbBundle = loadRes.bundle || {};
      currentRevision = Number(dbBundle.revision || 0);
      const localBundle = getLocalBundle();

      let migrated = false;
      // Only migrate THIS device's own localStorage -> THIS device's own device_states row
      // when this device_id has no server row yet (revision === 0 & empty) AND local browser has real data.
      if (currentRevision === 0 && isBundleEmpty(dbBundle) && hasRealLocalData(localBundle)) {
        const saveRes = await apiJson('/api/state/save', {
          method: 'POST',
          body: JSON.stringify({
            ...localBundle,
            deviceId,
            baseRevision: 0,
            force: false,
            explicitReset: false,
          }),
        });
        currentRevision = Number(saveRes.revision || 1);
        healthInfo = { ...healthInfo, counts: saveRes.counts };
        lastSavedAt = saveRes.savedAt || new Date().toISOString();
        migrated = true;
      } else if (!isBundleEmpty(dbBundle) || currentRevision > 0) {
        applyLoadedBundle(dbBundle);
        if (dbBundle.dbInfo) {
          healthInfo = { ...healthInfo, counts: dbBundle.dbInfo.counts };
        }
      }

      dirty = false;
      pendingExplicitReset = false;
      conflictActive = false;
      notifyStatus();
      return { online: true, migrated, deviceId, revision: currentRevision, health: healthInfo };
    } catch (err) {
      online = false;
      healthInfo = null;
      lastError = err?.message || 'Offline';
      notifyStatus();
      return { online: false, migrated: false, deviceId, error: lastError };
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
      deviceId,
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
        lastError = 'Phát hiện phiên bản mới hơn trên cùng mã thiết bị';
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
    // Only flush if THIS tab actually made unsaved edits for THIS deviceId
    if (!online || !dirty || conflictActive) return;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    const bundle = getBundleFn ? getBundleFn() : latestGetBundleFn ? latestGetBundleFn() : null;
    if (!bundle) return;
    try {
      fetch(`/api/state/save?deviceId=${encodeURIComponent(deviceId)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Id': deviceId,
        },
        body: JSON.stringify({
          ...bundle,
          deviceId,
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
    const loadRes = await apiJson(`/api/state/load?deviceId=${encodeURIComponent(deviceId)}`, { method: 'GET' });
    const bundle = loadRes.bundle || {};
    acceptServerRevision(bundle.revision || 0);
    return bundle;
  }

  function setDeviceId(nextId) {
    const clean = String(nextId || '')
      .trim()
      .replace(/[^A-Za-z0-9._:-]+/g, '')
      .slice(0, 96);
    if (!clean || clean.length < 4) {
      throw new Error('Mã thiết bị cần tối thiểu 4 ký tự (chữ, số, -, _).');
    }
    deviceId = clean;
    try {
      localStorage.setItem(DEVICE_ID_KEY, deviceId);
    } catch {
      // ignore
    }
    currentRevision = 0;
    dirty = false;
    pendingExplicitReset = false;
    conflictActive = false;
    notifyStatus();
    return deviceId;
  }

  function resetToNewDeviceId() {
    return setDeviceId(generateDeviceId());
  }

  function getStatus() {
    const shortId = shortDeviceCode();
    if (!online) {
      return {
        online: false,
        deviceId,
        shortDeviceId: shortId,
        syncText: `Máy ${shortId} · Cục bộ`,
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
        deviceId,
        shortDeviceId: shortId,
        syncText: `Máy ${shortId} · Cần kiểm tra`,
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
        deviceId,
        shortDeviceId: shortId,
        syncText: `Máy ${shortId} · Đang lưu...`,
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
      deviceId,
      shortDeviceId: shortId,
      syncText: `Máy ${shortId} · Đã lưu riêng`,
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
    setDeviceId,
    resetToNewDeviceId,
    getDeviceId: () => deviceId,
    getShortDeviceId: shortDeviceCode,
    isDirty: () => dirty,
    getRevision: () => currentRevision,
    getStatus,
    waitPending: () => inFlightSave,
  };
}
