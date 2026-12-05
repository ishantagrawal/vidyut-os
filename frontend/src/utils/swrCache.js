const SWR_STORAGE_PREFIX = 'vidyut_swr_v1::';
const SWR_IDB_NAME = 'vidyut_swr_cache_v1';
const SWR_IDB_STORE = 'entries';

const memoryCache = new Map();
let idbPromise = null;

function hashSessionFingerprint(value) {
  const input = String(value || '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function getActiveCampusScope() {
  try {
    const selected = String(localStorage.getItem('vidyut_tenant_domain') || '')
      .trim()
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/\.+$/, '');
    if (selected) return selected;
  } catch {
    // ignore storage errors
  }
  if (typeof window !== 'undefined' && window.location?.hostname) {
    const host = window.location.hostname.trim().toLowerCase().replace(/^www\./, '');
    if (host && host !== 'localhost' && host !== '127.0.0.1') {
      return host;
    }
  }
  return 'svnitcampus.in';
}

export function getActiveSessionScope() {
  try {
    const token = localStorage.getItem('vidyut_session_token')
      || sessionStorage.getItem('vidyut_session_token')
      || '';
    const rawUser = localStorage.getItem('vidyut_user')
      || sessionStorage.getItem('vidyut_user')
      || '';
    let userTag = 'anon';
    if (rawUser) {
      const parsed = JSON.parse(rawUser);
      if (parsed?.user_id) {
        userTag = `${String(parsed.college_id || 'college').toLowerCase()}_${String(parsed.user_id).toUpperCase()}`;
      }
    }
    if (token) {
      return `${userTag}_${hashSessionFingerprint(token)}`;
    }
    return userTag;
  } catch {
    return 'anon';
  }
}

export function getSwrScopePrefix(campusOverride = '') {
  const campus = String(campusOverride || getActiveCampusScope()).trim().toLowerCase() || 'svnitcampus.in';
  const session = getActiveSessionScope();
  return `${SWR_STORAGE_PREFIX}${campus}::${session}::`;
}

export function getSwrKey(key, campusOverride = '') {
  return `${getSwrScopePrefix(campusOverride)}${String(key || '')}`;
}

function openSwrIdb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (idbPromise) return idbPromise;
  idbPromise = new Promise((resolve) => {
    try {
      const request = indexedDB.open(SWR_IDB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(SWR_IDB_STORE)) {
          db.createObjectStore(SWR_IDB_STORE, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return idbPromise;
}

async function idbWrite(scopedKey, entry) {
  const db = await openSwrIdb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(SWR_IDB_STORE, 'readwrite');
      tx.objectStore(SWR_IDB_STORE).put({ key: scopedKey, ...entry });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbRead(scopedKey) {
  const db = await openSwrIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SWR_IDB_STORE, 'readonly');
      const req = tx.objectStore(SWR_IDB_STORE).get(scopedKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function normalizeEntry(raw, maxAgeMs = 30000) {
  if (!raw || typeof raw !== 'object') return null;
  const updatedAt = Number(raw.updatedAt || 0);
  return {
    data: raw.data,
    updatedAt,
    isStale: !updatedAt || (Date.now() - updatedAt > maxAgeMs),
  };
}

export function readSwrCache(key, { maxAgeMs = 30000, campusOverride = '' } = {}) {
  if (!key) return null;
  const scopedKey = getSwrKey(key, campusOverride);
  if (memoryCache.has(scopedKey)) {
    return normalizeEntry(memoryCache.get(scopedKey), maxAgeMs);
  }
  try {
    const raw = localStorage.getItem(scopedKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.__vidyutSwr === true) {
        memoryCache.set(scopedKey, parsed);
        return normalizeEntry(parsed, maxAgeMs);
      }
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export async function readSwrCacheAsync(key, { maxAgeMs = 30000, campusOverride = '' } = {}) {
  const syncHit = readSwrCache(key, { maxAgeMs, campusOverride });
  if (syncHit) return syncHit;
  if (!key) return null;
  const scopedKey = getSwrKey(key, campusOverride);
  const idbHit = await idbRead(scopedKey);
  if (idbHit && idbHit.__vidyutSwr === true) {
    memoryCache.set(scopedKey, idbHit);
    return normalizeEntry(idbHit, maxAgeMs);
  }
  return null;
}

export function writeSwrCache(key, data, { campusOverride = '' } = {}) {
  if (!key) return;
  const scopedKey = getSwrKey(key, campusOverride);
  const entry = {
    __vidyutSwr: true,
    data,
    updatedAt: Date.now(),
  };
  memoryCache.set(scopedKey, entry);
  try {
    localStorage.setItem(scopedKey, JSON.stringify(entry));
  } catch {
    // If localStorage quota is full, IndexedDB still persists the full payload.
  }
  void idbWrite(scopedKey, entry);
}

export function invalidateSwrCache(key, { campusOverride = '' } = {}) {
  if (!key) return;
  const scopedKey = getSwrKey(key, campusOverride);
  memoryCache.delete(scopedKey);
  try {
    localStorage.removeItem(scopedKey);
  } catch {
    // ignore
  }
  void openSwrIdb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(SWR_IDB_STORE, 'readwrite');
      tx.objectStore(SWR_IDB_STORE).delete(scopedKey);
    } catch {
      // ignore
    }
  });
}

export function clearSwrCacheForCurrentSession() {
  const prefix = getSwrScopePrefix();
  for (const key of Array.from(memoryCache.keys())) {
    if (key.startsWith(prefix)) {
      memoryCache.delete(key);
    }
  }
  try {
    Object.keys(localStorage).forEach((key) => {
      if (key.startsWith(prefix)) {
        localStorage.removeItem(key);
      }
    });
  } catch {
    // ignore
  }
}

export function clearAllSwrCache() {
  memoryCache.clear();
  try {
    Object.keys(localStorage).forEach((key) => {
      if (key.startsWith(SWR_STORAGE_PREFIX)) {
        localStorage.removeItem(key);
      }
    });
  } catch {
    // ignore
  }
  void openSwrIdb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(SWR_IDB_STORE, 'readwrite');
      tx.objectStore(SWR_IDB_STORE).clear();
    } catch {
      // ignore
    }
  });
}

export async function swrFetch(key, fetcher, { onData, maxAgeMs = 30000, campusOverride = '' } = {}) {
  const cached = readSwrCache(key, { maxAgeMs, campusOverride });
  if (cached) {
    onData?.(cached.data, { fromCache: true, isStale: cached.isStale, updatedAt: cached.updatedAt });
  } else {
    const idbEntry = await readSwrCacheAsync(key, { maxAgeMs, campusOverride });
    if (idbEntry) {
      onData?.(idbEntry.data, { fromCache: true, isStale: idbEntry.isStale, updatedAt: idbEntry.updatedAt });
    }
  }

  const freshData = await fetcher();
  writeSwrCache(key, freshData, { campusOverride });
  onData?.(freshData, { fromCache: false, isStale: false, updatedAt: Date.now() });
  return freshData;
}
