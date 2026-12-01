// frontend/src/cache.js
const memoryCache = new Map();
const STORAGE_PREFIX = 'vidyut_os_cache_v3_';

function scopedKey(key) {
  const selectedDomain = localStorage.getItem('vidyut_tenant_domain');
  if (selectedDomain) return `${selectedDomain.toLowerCase()}_${key}`;

  try {
    const user = JSON.parse(localStorage.getItem('vidyut_user') || 'null');
    if (user?.college_id) return `${String(user.college_id).toLowerCase()}_${key}`;
  } catch (error) {
    console.error('Cache scope read error:', error);
  }

  return `${window.location.hostname.toLowerCase()}_${key}`;
}

function normalizeEntry(rawValue) {
  if (rawValue && typeof rawValue === 'object' && rawValue.__vidyutCacheEntry === true) {
    return { data: rawValue.data, updatedAt: Number(rawValue.updatedAt || 0) };
  }
  return { data: rawValue, updatedAt: 0 };
}

export function getCachedEntry(key) {
  if (!key) return null;
  const cacheKey = scopedKey(key);
  if (memoryCache.has(cacheKey)) {
    return normalizeEntry(memoryCache.get(cacheKey));
  }
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + cacheKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      const entry = normalizeEntry(parsed);
      memoryCache.set(cacheKey, { __vidyutCacheEntry: true, ...entry });
      return entry;
    }
  } catch (e) {
    console.error('Cache read error:', e);
  }
  return null;
}

export function getCached(key) {
  const entry = getCachedEntry(key);
  return entry ? entry.data : null;
}

export function isCacheFresh(key, maxAgeMs = 30000) {
  const entry = getCachedEntry(key);
  if (!entry || !entry.updatedAt) return false;
  return Date.now() - entry.updatedAt <= maxAgeMs;
}

export function setCached(key, data) {
  if (!key) return;
  const cacheKey = scopedKey(key);
  const entry = { __vidyutCacheEntry: true, data, updatedAt: Date.now() };
  memoryCache.set(cacheKey, entry);
  try {
    localStorage.setItem(STORAGE_PREFIX + cacheKey, JSON.stringify(entry));
  } catch (e) {
    console.error('Cache write error:', e);
  }
}

export function invalidateCache(key) {
  if (!key) return;
  const cacheKey = scopedKey(key);
  memoryCache.delete(cacheKey);
  try {
    localStorage.removeItem(STORAGE_PREFIX + cacheKey);
  } catch (e) {
    console.error('Cache invalidate error:', e);
  }
}

export function clearCache() {
  memoryCache.clear();
  try {
    Object.keys(localStorage).forEach((k) => {
      if (k.startsWith(STORAGE_PREFIX)) {
        localStorage.removeItem(k);
      }
    });
  } catch (e) {
    console.error('Cache clear error:', e);
  }
}