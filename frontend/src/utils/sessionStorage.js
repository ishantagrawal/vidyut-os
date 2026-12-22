import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';

const TOKEN_KEY = 'vidyut_session_token';
const USER_KEY = 'vidyut_user';
const GOOGLE_CREDENTIAL_KEY = 'vidyut_google_credential';

let memoryToken = '';
let memoryUserRaw = '';
let hydrated = false;
let hydratePromise = null;

function isNativePlatform() {
  try {
    return Boolean(Capacitor.isNativePlatform?.());
  } catch {
    return false;
  }
}

export async function hydrateSessionStorage() {
  if (!isNativePlatform()) {
    hydrated = true;
    return {
      token: getSessionToken(),
      userRaw: getStoredUserRaw(),
    };
  }
  if (hydrated) {
    return { token: memoryToken, userRaw: memoryUserRaw };
  }
  if (!hydratePromise) {
    hydratePromise = (async () => {
      try {
        const [{ value: prefToken }, { value: prefUser }] = await Promise.all([
          Preferences.get({ key: TOKEN_KEY }),
          Preferences.get({ key: USER_KEY }),
        ]);
        const webToken = localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY) || '';
        const webUser = localStorage.getItem(USER_KEY) || sessionStorage.getItem(USER_KEY) || '';

        const resolvedToken = prefToken || webToken || '';
        const resolvedUser = prefUser || webUser || '';
        memoryToken = resolvedToken;
        memoryUserRaw = resolvedUser;

        if (!prefToken && resolvedToken) {
          await Preferences.set({ key: TOKEN_KEY, value: resolvedToken });
        }
        if (!prefUser && resolvedUser) {
          await Preferences.set({ key: USER_KEY, value: resolvedUser });
        }
        // Scrub plaintext credentials from WebView storage once migrated to native Preferences.
        localStorage.removeItem(TOKEN_KEY);
        localStorage.removeItem(USER_KEY);
        localStorage.removeItem(GOOGLE_CREDENTIAL_KEY);
        sessionStorage.removeItem(TOKEN_KEY);
        sessionStorage.removeItem(USER_KEY);
      } catch {
        // Fall back to in-memory mirror if native Preferences plugin is unavailable.
      } finally {
        hydrated = true;
        hydratePromise = null;
      }
      return { token: memoryToken, userRaw: memoryUserRaw };
    })();
  }
  return hydratePromise;
}

export function getSessionToken() {
  if (isNativePlatform()) {
    if (memoryToken) return memoryToken;
    try {
      const legacyToken = localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY) || '';
      if (legacyToken) memoryToken = legacyToken;
      return legacyToken;
    } catch {
      return '';
    }
  }
  try {
    return localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return memoryToken || '';
  }
}

export function getStoredUserRaw() {
  if (isNativePlatform()) {
    if (memoryUserRaw) return memoryUserRaw;
    try {
      const legacyUser = localStorage.getItem(USER_KEY) || sessionStorage.getItem(USER_KEY) || '';
      if (legacyUser) memoryUserRaw = legacyUser;
      return legacyUser;
    } catch {
      return '';
    }
  }
  try {
    if (localStorage.getItem(TOKEN_KEY)) {
      return localStorage.getItem(USER_KEY) || sessionStorage.getItem(USER_KEY) || '';
    }
    return sessionStorage.getItem(USER_KEY) || localStorage.getItem(USER_KEY) || '';
  } catch {
    return memoryUserRaw || '';
  }
}

export function setSessionAuth(token, user, { rememberMe } = {}) {
  const nextToken = String(token || '');
  const nextUserRaw = typeof user === 'string' ? user : JSON.stringify(user);
  memoryToken = nextToken;
  memoryUserRaw = nextUserRaw;
  hydrated = true;

  if (isNativePlatform()) {
    try {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
      localStorage.removeItem(GOOGLE_CREDENTIAL_KEY);
      sessionStorage.removeItem(TOKEN_KEY);
      sessionStorage.removeItem(USER_KEY);
    } catch {
      // ignore
    }
    void Promise.all([
      Preferences.set({ key: TOKEN_KEY, value: nextToken }),
      Preferences.set({ key: USER_KEY, value: nextUserRaw }),
    ]).catch(() => {});
    return;
  }

  try {
    const useLocal = rememberMe !== undefined
      ? Boolean(rememberMe)
      : Boolean(localStorage.getItem(TOKEN_KEY) || localStorage.getItem('vidyut_remember_me') === 'true');
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem(GOOGLE_CREDENTIAL_KEY);
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(USER_KEY);
    const store = useLocal ? localStorage : sessionStorage;
    store.setItem(TOKEN_KEY, nextToken);
    store.setItem(USER_KEY, nextUserRaw);
  } catch {
    // ignore storage failures
  }
}

export function updateStoredSessionUser(user) {
  const nextUserRaw = typeof user === 'string' ? user : JSON.stringify(user);
  memoryUserRaw = nextUserRaw;

  if (isNativePlatform()) {
    void Preferences.set({ key: USER_KEY, value: nextUserRaw }).catch(() => {});
    return;
  }

  try {
    const store = localStorage.getItem(TOKEN_KEY) ? localStorage : sessionStorage;
    store.setItem(USER_KEY, nextUserRaw);
  } catch {
    // ignore
  }
}

export function clearStoredSessionUserOnly() {
  memoryUserRaw = '';
  if (isNativePlatform()) {
    void Preferences.remove({ key: USER_KEY }).catch(() => {});
    return;
  }
  try {
    localStorage.removeItem(USER_KEY);
    sessionStorage.removeItem(USER_KEY);
  } catch {
    // ignore
  }
}

export function clearSessionAuth() {
  memoryToken = '';
  memoryUserRaw = '';
  hydrated = true;

  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem(GOOGLE_CREDENTIAL_KEY);
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(USER_KEY);
  } catch {
    // ignore
  }

  if (isNativePlatform()) {
    void Promise.all([
      Preferences.remove({ key: TOKEN_KEY }),
      Preferences.remove({ key: USER_KEY }),
    ]).catch(() => {});
  }
}
