import { Capacitor } from '@capacitor/core';

const OFFLINE_QUEUE_DB = 'vidyut_offline_queue';
const OFFLINE_QUEUE_STORE = 'mutations';
const FALLBACK_STORAGE_KEY = 'vidyut_offline_queue_fallback_v1';

let queueDbPromise = null;
let replayInFlightPromise = null;
let autoSyncInitialized = false;
let registeredReplayExecutor = null;

function isMutationMethod(method) {
  const upper = String(method || 'GET').toUpperCase();
  return upper === 'POST' || upper === 'PUT' || upper === 'PATCH';
}

export function extractApiPathname(urlOrPath) {
  try {
    const parsed = new URL(
      String(urlOrPath || ''),
      typeof window !== 'undefined' ? window.location.origin : 'https://localhost',
    );
    return parsed.pathname + (parsed.search || '');
  } catch {
    return String(urlOrPath || '');
  }
}

export function isQueueableOfflineMutation(urlOrPath, method) {
  if (!isMutationMethod(method)) return false;
  const fullPath = extractApiPathname(urlOrPath);
  const pathname = fullPath.split('?')[0];
  return (
    pathname === '/api/outpasses/scan'
    || pathname === '/api/outpasses/review'
    || pathname === '/api/leave/action'
    || pathname === '/api/leave/mark-return'
    || pathname === '/api/attendance-v2/check-in'
    || pathname === '/api/attendance-v2/sessions'
    || /^\/api\/attendance-v2\/sessions\/[^/]+\/(override|close)$/.test(pathname)
    || pathname === '/api/attendance/verify-identity'
    || pathname === '/api/attendance/mark'
    || pathname === '/api/classroom-attendance/sync-batch'
  );
}

function generateIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `vidyut-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function openOfflineQueueDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (queueDbPromise) return queueDbPromise;
  queueDbPromise = new Promise((resolve) => {
    try {
      const request = indexedDB.open(OFFLINE_QUEUE_DB, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(OFFLINE_QUEUE_STORE)) {
          db.createObjectStore(OFFLINE_QUEUE_STORE, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return queueDbPromise;
}

function readFallbackList() {
  try {
    const raw = localStorage.getItem(FALLBACK_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeFallbackList(list) {
  try {
    localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage failures
  }
}

export async function listOfflineMutations() {
  const db = await openOfflineQueueDb();
  if (!db) {
    return readFallbackList().sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(OFFLINE_QUEUE_STORE, 'readonly');
      const req = tx.objectStore(OFFLINE_QUEUE_STORE).getAll();
      req.onsuccess = () => {
        const items = Array.isArray(req.result) ? req.result : [];
        items.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
        resolve(items);
      };
      req.onerror = () => resolve(readFallbackList());
    } catch {
      resolve(readFallbackList());
    }
  });
}

export async function getOfflineQueueCount() {
  const items = await listOfflineMutations();
  return items.length;
}

async function emitQueueChanged(extra = {}) {
  const count = await getOfflineQueueCount();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('vidyut-offline-queue-changed', {
        detail: { count, ...extra },
      }),
    );
  }
  return count;
}

export async function enqueueOfflineMutation({ url, method = 'POST', headers = {}, body = null }) {
  const normalizedHeaders = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      normalizedHeaders[key] = value;
    });
  } else if (headers && typeof headers === 'object') {
    Object.entries(headers).forEach(([key, value]) => {
      if (value != null) normalizedHeaders[key] = String(value);
    });
  }
  delete normalizedHeaders.Authorization;
  delete normalizedHeaders.authorization;

  const existingIdempotencyKey = normalizedHeaders['X-Idempotency-Key']
    || normalizedHeaders['x-idempotency-key'];
  const idempotencyKey = existingIdempotencyKey || generateIdempotencyKey();
  normalizedHeaders['X-Idempotency-Key'] = idempotencyKey;

  const entry = {
    id: idempotencyKey,
    idempotencyKey,
    path: extractApiPathname(url),
    method: String(method || 'POST').toUpperCase(),
    headers: normalizedHeaders,
    body: typeof body === 'string' || body == null ? body : String(body),
    createdAt: Date.now(),
    attempts: 0,
  };

  const db = await openOfflineQueueDb();
  if (!db) {
    const existing = readFallbackList().filter((item) => item.id !== entry.id);
    existing.push(entry);
    writeFallbackList(existing);
  } else {
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(OFFLINE_QUEUE_STORE, 'readwrite');
        tx.objectStore(OFFLINE_QUEUE_STORE).put(entry);
        tx.oncomplete = () => resolve();
        tx.onerror = () => {
          const existing = readFallbackList().filter((item) => item.id !== entry.id);
          existing.push(entry);
          writeFallbackList(existing);
          resolve();
        };
      } catch {
        resolve();
      }
    });
  }

  const count = await emitQueueChanged({ entry });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('vidyut-offline-queued', {
        detail: {
          entry,
          count,
          message: 'Saved offline — will auto-sync',
        },
      }),
    );
  }
  return entry;
}

export async function removeOfflineMutation(id) {
  const db = await openOfflineQueueDb();
  if (!db) {
    writeFallbackList(readFallbackList().filter((item) => item.id !== id));
    return;
  }
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(OFFLINE_QUEUE_STORE, 'readwrite');
      tx.objectStore(OFFLINE_QUEUE_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearOfflineQueue() {
  writeFallbackList([]);
  const db = await openOfflineQueueDb();
  if (db) {
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(OFFLINE_QUEUE_STORE, 'readwrite');
        tx.objectStore(OFFLINE_QUEUE_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  await emitQueueChanged();
}

export async function replayOfflineQueue(executor = registeredReplayExecutor) {
  if (!executor) return { synced: 0, remaining: await getOfflineQueueCount() };
  if (replayInFlightPromise) return replayInFlightPromise;

  replayInFlightPromise = (async () => {
    const items = await listOfflineMutations();
    let synced = 0;

    for (const entry of items) {
      try {
        const response = await executor(entry);
        if (response && (response.ok || (response.status >= 400 && response.status < 500))) {
          await removeOfflineMutation(entry.id);
          synced += 1;
        } else {
          break;
        }
      } catch {
        break;
      }
    }

    const remaining = await emitQueueChanged({ synced });
    if (synced > 0 && typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('vidyut-offline-synced', {
          detail: { synced, remaining },
        }),
      );
    }
    return { synced, remaining };
  })();

  try {
    return await replayInFlightPromise;
  } finally {
    replayInFlightPromise = null;
  }
}

export const flushOfflineQueue = replayOfflineQueue;

export function initOfflineQueueAutoSync(executor) {
  if (executor) {
    registeredReplayExecutor = executor;
  }
  if (autoSyncInitialized || typeof window === 'undefined') return;
  autoSyncInitialized = true;

  const triggerReplay = () => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    void replayOfflineQueue();
  };

  window.addEventListener('online', triggerReplay);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) triggerReplay();
  });

  if (Capacitor.isNativePlatform?.()) {
    import('@capacitor/app')
      .then(({ App }) => {
        App.addListener('appStateChange', ({ isActive }) => {
          if (isActive) triggerReplay();
        });
        App.addListener('resume', triggerReplay);
      })
      .catch(() => {});
  }
}
