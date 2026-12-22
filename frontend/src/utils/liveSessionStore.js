import { Capacitor } from '@capacitor/core';
import { flushOfflineQueue, getOfflineQueueCount } from './offlineQueue';

let snapshot = {
  overallPercentage: null,
  subjects: [],
  activeSession: null,
  pendingQueueCount: 0,
  isInitialized: false,
};
const listeners = new Set();
let initialized = false;

function emit() {
  listeners.forEach((listener) => listener());
}

export function getLiveSessionSnapshot() {
  return snapshot;
}

export function subscribeToLiveSession(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function publishAttendanceSnapshot({ subjects, overallPercentage, activeSession }) {
  const activeSessionId = activeSession?.id || activeSession?.session_id;
  const previousSessionId = snapshot.activeSession?.id || snapshot.activeSession?.session_id;
  const mergedSession = activeSession && activeSessionId === previousSessionId && !activeSession.nearbyBeacon
    ? { ...activeSession, nearbyBeacon: snapshot.activeSession?.nearbyBeacon }
    : activeSession;
  snapshot = {
    ...snapshot,
    ...(Array.isArray(subjects) ? { subjects } : {}),
    ...(overallPercentage !== undefined ? { overallPercentage } : {}),
    ...(activeSession !== undefined ? { activeSession: mergedSession } : {}),
    isInitialized: true,
  };
  emit();
}

export function refreshLiveSessionData() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('vidyut-live-session-refresh'));
  }
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    void flushOfflineQueue();
  }
}

export function initializeLiveSessionStore() {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  void getOfflineQueueCount().then((pendingQueueCount) => {
    snapshot = { ...snapshot, pendingQueueCount };
    emit();
  });
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    void flushOfflineQueue();
  }

  const refreshIfActive = () => {
    refreshLiveSessionData();
  };
  window.addEventListener('online', refreshIfActive);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshIfActive();
  });
  window.addEventListener('vidyut-offline-queue-changed', (event) => {
    snapshot = {
      ...snapshot,
      pendingQueueCount: Number(event.detail?.count || 0),
    };
    emit();
  });
  if (Capacitor.isNativePlatform?.()) {
    void import('@capacitor/app').then(({ App }) => {
      void App.addListener('appStateChange', ({ isActive }) => {
        if (isActive) refreshIfActive();
      });
    });
  }

  window.setInterval(() => {
    if ((snapshot.activeSession || snapshot.pendingQueueCount > 0) && !document.hidden) {
      refreshIfActive();
    }
  }, 12000);
}
