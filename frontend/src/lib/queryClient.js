import { QueryClient } from '@tanstack/react-query';
import { createSyncStoragePersister } from '@tanstack/query-sync-storage-persister';

export const QUERY_CACHE_MAX_AGE_MS = 1000 * 60 * 60 * 24;

let activePersistScopeKey = 'PUBLIC:ANON';

export function createVidyutQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 20_000,
        gcTime: QUERY_CACHE_MAX_AGE_MS,
        retry: 1,
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
      },
      mutations: {
        retry: 0,
      },
    },
  });
}

export function buildPersistScopeKey(collegeId, userId) {
  const cleanCollege = String(collegeId || 'PUBLIC').trim().toUpperCase() || 'PUBLIC';
  const cleanUser = String(userId || 'ANON').trim().toUpperCase() || 'ANON';
  return `${cleanCollege}:${cleanUser}`;
}

export function setActivePersistScope(collegeId, userId) {
  activePersistScopeKey = buildPersistScopeKey(collegeId, userId);
  return activePersistScopeKey;
}

export function createScopedPersister(collegeId, userId) {
  if (collegeId || userId) {
    setActivePersistScope(collegeId, userId);
  }
  const scopedStorage = typeof window === 'undefined' ? undefined : {
    getItem: () => window.localStorage.getItem(`vidyut_rq_cache_v1_${activePersistScopeKey}`),
    setItem: (_key, value) => window.localStorage.setItem(`vidyut_rq_cache_v1_${activePersistScopeKey}`, value),
    removeItem: () => window.localStorage.removeItem(`vidyut_rq_cache_v1_${activePersistScopeKey}`),
  };
  return createSyncStoragePersister({
    storage: scopedStorage,
    key: 'vidyut_rq_cache_v1',
    throttleTime: 250,
  });
}
