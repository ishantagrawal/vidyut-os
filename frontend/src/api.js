import { extractErrorMessage } from './utils/errorParser.ts';
import { Capacitor } from '@capacitor/core';

export const PRIMARY_API_URL = import.meta.env.VITE_API_URL || 'https://api.svnitcampus.in';
export const FALLBACK_API_URL = 'https://vidyut-api-f4fwggave3epbgan.indiasouthcentral-01.azurewebsites.net';
export const API_URL = PRIMARY_API_URL;
const DEFAULT_REQUEST_TIMEOUT_MS = 10000;
const FALLBACK_STICKY_MS = 5 * 60 * 1000;

const ALLOWED_API_ORIGINS = new Set([
  new URL(PRIMARY_API_URL, window.location.origin).origin,
  new URL(FALLBACK_API_URL, window.location.origin).origin,
  'https://api.svnitcampus.in',
  'https://vidyut-api-f4fwggave3epbgan.indiasouthcentral-01.azurewebsites.net',
  'https://hms-enterprise-mqvx.onrender.com',
]);

let fallbackPreferredUntil = 0;

export function getActiveApiBaseUrl() {
  if (
    Date.now() < fallbackPreferredUntil
    && PRIMARY_API_URL !== FALLBACK_API_URL
  ) {
    return FALLBACK_API_URL;
  }
  return PRIMARY_API_URL;
}

function rewriteToFallbackUrl(requestUrl) {
  if (!requestUrl || PRIMARY_API_URL === FALLBACK_API_URL) return null;
  if (requestUrl.startsWith(PRIMARY_API_URL)) {
    return FALLBACK_API_URL + requestUrl.slice(PRIMARY_API_URL.length);
  }
  if (requestUrl.startsWith('/')) {
    return FALLBACK_API_URL + requestUrl;
  }
  return null;
}

function createCombinedSignal(callerSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  const abortFromCaller = () => {
    controller.abort(callerSignal?.reason);
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener('abort', abortFromCaller, { once: true });
    }
  }

  if (timeoutMs > 0) {
    timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException('Request timed out.', 'TimeoutError'));
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    didTimeOut: () => timedOut,
    cleanup: () => {
      if (timer !== null) window.clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener('abort', abortFromCaller);
    },
  };
}

function isCaptivePortalResponse(response, expectedOrigin) {
  if (response.type === 'opaqueredirect') return true;
  if (response.url) {
    try {
      const responseOrigin = new URL(response.url).origin;
      if (responseOrigin !== expectedOrigin && !ALLOWED_API_ORIGINS.has(responseOrigin)) {
        return true;
      }
    } catch {
      return true;
    }
  }
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) {
    return true;
  }
  return false;
}

async function performSingleFetch(url, init, headers, timeoutMs) {
  const expectedOrigin = new URL(url, window.location.origin).origin;
  const combo = createCombinedSignal(init.signal, timeoutMs);
  try {
    const response = await fetch(url, { ...init, headers, signal: combo.signal });
    if (isCaptivePortalResponse(response, expectedOrigin)) {
      const err = new Error(
        'Captive portal login needed. Connect or sign in to your campus Wi-Fi in a browser and try again.',
      );
      err.code = 'CAPTIVE_PORTAL';
      throw err;
    }
    return response;
  } catch (error) {
    if (combo.didTimeOut() || error?.name === 'TimeoutError') {
      const err = new Error('Request timed out. Your campus Wi-Fi may be slow or blocking the connection.');
      err.code = 'TIMEOUT';
      throw err;
    }
    if (error?.name === 'AbortError' && init.signal?.aborted) {
      throw error;
    }
    if (error?.code === 'CAPTIVE_PORTAL') {
      throw error;
    }
    const err = new Error(
      typeof navigator !== 'undefined' && navigator.onLine === false
        ? 'You appear to be offline. Check your Wi-Fi or mobile data and try again.'
        : 'Campus Wi-Fi blocked API access or the server is unreachable. Try switching to mobile data or reconnecting.',
    );
    err.code = 'NETWORK_BLOCKED';
    err.cause = error;
    throw err;
  } finally {
    combo.cleanup();
  }
}

export async function apiFetch(input, init = {}) {
  const headers = new Headers(init.headers || {});
  const tenantDomain = localStorage.getItem('vidyut_tenant_domain');
  const credential = localStorage.getItem('vidyut_session_token')
    || sessionStorage.getItem('vidyut_session_token');
  const rawUrl = typeof input === 'string' ? input : input.url;

  const preferFallback = Date.now() < fallbackPreferredUntil && !init.noFallback;
  const primaryCandidate = preferFallback && typeof input === 'string'
    ? (rewriteToFallbackUrl(rawUrl) || rawUrl)
    : rawUrl;
  const requestTarget = typeof input === 'string' ? primaryCandidate : input;
  const targetOrigin = new URL(
    typeof requestTarget === 'string' ? requestTarget : requestTarget.url,
    window.location.origin,
  ).origin;

  if (tenantDomain && !headers.has('X-Campus-Domain')) {
    headers.set('X-Campus-Domain', tenantDomain);
  }
  if (Capacitor.getPlatform() === 'android') {
    headers.set('X-Vidyut-App-Platform', 'android');
  }
  if (credential && ALLOWED_API_ORIGINS.has(targetOrigin) && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${credential}`);
  }

  const timeoutMs = init.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let response;
  let effectiveOrigin = targetOrigin;
  try {
    response = await performSingleFetch(requestTarget, init, headers, timeoutMs);
  } catch (primaryError) {
    if (init.signal?.aborted || init.noFallback || typeof input !== 'string') {
      throw primaryError;
    }
    const fallbackUrl = preferFallback
      ? (rawUrl.startsWith(PRIMARY_API_URL) ? rawUrl : null)
      : rewriteToFallbackUrl(rawUrl);
    if (!fallbackUrl || fallbackUrl === primaryCandidate) {
      throw primaryError;
    }
    const fallbackOrigin = new URL(fallbackUrl, window.location.origin).origin;
    const fallbackHeaders = new Headers(headers);
    if (credential && ALLOWED_API_ORIGINS.has(fallbackOrigin) && !fallbackHeaders.has('Authorization')) {
      fallbackHeaders.set('Authorization', `Bearer ${credential}`);
    }
    response = await performSingleFetch(fallbackUrl, init, fallbackHeaders, timeoutMs);
    effectiveOrigin = fallbackOrigin;
    if (!preferFallback && fallbackUrl.startsWith(FALLBACK_API_URL)) {
      fallbackPreferredUntil = Date.now() + FALLBACK_STICKY_MS;
    }
  }

  if (response.status === 401 && credential && ALLOWED_API_ORIGINS.has(effectiveOrigin)) {
    localStorage.removeItem('vidyut_session_token');
    localStorage.removeItem('vidyut_user');
    sessionStorage.removeItem('vidyut_session_token');
    sessionStorage.removeItem('vidyut_user');
    window.dispatchEvent(new Event('vidyut-auth-expired'));
  }
  if (!response.ok && response.headers.get('content-type')?.includes('application/json')) {
    const data = await response.clone().json().catch(() => null);
    if (data && typeof data === 'object' && !Array.isArray(data) && data.detail !== undefined) {
      data.detail = extractErrorMessage(data.detail, `Request failed (${response.status}).`);
      const responseHeaders = new Headers(response.headers);
      responseHeaders.delete('content-length');
      return new Response(JSON.stringify(data), {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      });
    }
  }
  return response;
}
