import {
  clearAllSwrCache,
  clearSwrCacheForCurrentSession,
  invalidateSwrCache,
  readSwrCache,
  writeSwrCache,
} from './utils/swrCache';

export function getCachedEntry(key) {
  if (!key) return null;
  const entry = readSwrCache(key);
  if (!entry) return null;
  return { data: entry.data, updatedAt: entry.updatedAt };
}

export function getCached(key) {
  const entry = getCachedEntry(key);
  return entry ? entry.data : null;
}

export function isCacheFresh(key, maxAgeMs = 30000) {
  if (!key) return false;
  const entry = readSwrCache(key, { maxAgeMs });
  return Boolean(entry && !entry.isStale);
}

export function setCached(key, data) {
  if (!key) return;
  writeSwrCache(key, data);
}

export function invalidateCache(key) {
  if (!key) return;
  invalidateSwrCache(key);
}

export function clearCache() {
  clearSwrCacheForCurrentSession();
}

export function clearAllCaches() {
  clearAllSwrCache();
}
