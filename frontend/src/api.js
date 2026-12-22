import { extractErrorMessage } from './utils/errorParser.ts';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { getSessionToken, clearSessionAuth } from './utils/sessionStorage';
import {
  clearSwrCacheForCurrentSession,
  readSwrCache,
  readSwrCacheAsync,
  writeSwrCache,
} from './utils/swrCache';
import {
  enqueueOfflineMutation,
  initOfflineQueueAutoSync,
  isQueueableOfflineMutation,
} from './utils/offlineQueue';

const VidyutHttp = registerPlugin('VidyutHttp');

function stripTrailingSlashes(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function normalizeApiBase(value) {
  const cleaned = stripTrailingSlashes(value);
  if (!cleaned) return '';
  return cleaned.endsWith('/api') ? cleaned : `${cleaned}/api`;
}

function originOf(url) {
  try {
    return new URL(url, window.location.origin).origin;
  } catch {
    return '';
  }
}

const DEFAULT_CAMPUS_DOMAIN = stripTrailingSlashes(
  import.meta.env.VITE_CAMPUS_DOMAIN || 'svnitcampus.in',
)
  .toLowerCase()
  .replace(/^www\./, '') || 'svnitcampus.in';

export const PRIMARY_API_URL = stripTrailingSlashes(
  import.meta.env.VITE_API_URL || 'https://api.svnitcampus.in',
).replace(/\/api$/, '');
export const WORKER_API_URL = normalizeApiBase(
  import.meta.env.VITE_API_WORKER_URL || 'https://edge-api.svnitcampus.in/api',
);
export const SECONDARY_WORKER_API_URL = normalizeApiBase(
  import.meta.env.VITE_API_SECONDARY_WORKER_URL || 'https://vidyut-api-proxy.svnitcampus.workers.dev/api',
);
export const DIRECT_API_URL = normalizeApiBase(
  import.meta.env.VITE_API_DIRECT_URL || 'https://direct-api.svnitcampus.in/api',
);
const CONFIGURED_API_BASE_URL = normalizeApiBase(import.meta.env.VITE_API_BASE_URL || '');
export const FALLBACK_API_URL = stripTrailingSlashes(DIRECT_API_URL).replace(/\/api$/, '')
  || 'https://vidyut-api-f4fwgqave3epbgan.indiasouthcentral-01.azurewebsites.net';
export const API_URL = PRIMARY_API_URL;
const LOCAL_NATIVE_API_URL = 'http://127.0.0.1:8000/api';

const ROUTE_TIMEOUT_MS = 5000;
const COLD_START_ROUTE_TIMEOUT_MS = 25000;
const BLE_TOKEN_ROUTE_TIMEOUT_MS = 25000;
const SAME_ORIGIN_TIMEOUT_MS = 16000;
const LOGIN_SAME_ORIGIN_TIMEOUT_MS = 15000;
const LOGIN_COLD_START_RETRY_TIMEOUT_MS = 20000;
const FINAL_ROUTE_TIMEOUT_MS = 45000;
const ROUTE_REQUEST_BUDGET_MS = 25000;
const ROUTE_CACHE_STORAGE_KEY = 'vidyut_working_api_route_v1';
const ROUTE_CACHE_TTL_MS = 10 * 60 * 1000;

const ALLOWED_API_ORIGINS = new Set(
  [
    typeof window !== 'undefined' ? window.location.origin : '',
    ...(isLocalNativeLiveReload() ? [originOf(LOCAL_NATIVE_API_URL)] : []),
    originOf(CONFIGURED_API_BASE_URL),
    originOf(PRIMARY_API_URL),
    originOf(WORKER_API_URL),
    originOf(SECONDARY_WORKER_API_URL),
    originOf(DIRECT_API_URL),
    originOf(FALLBACK_API_URL),
    'https://api.svnitcampus.in',
    'https://edge-api.svnitcampus.in',
    'https://vidyut-api-proxy.svnitcampus.workers.dev',
    'https://direct-api.svnitcampus.in',
    'https://vidyut-api-f4fwgqave3epbgan.indiasouthcentral-01.azurewebsites.net',
    'https://hms-enterprise-mqvx.onrender.com',
  ].filter(Boolean),
);

let lastNetworkFailure = null;
let lastSuccessfulRoute = null;

function isInfrastructureHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  return (
    !host
    || host === 'localhost'
    || host === '127.0.0.1'
    || host === '::1'
    || host.endsWith('.vercel.app')
    || host.endsWith('.pages.dev')
    || host.endsWith('.workers.dev')
    || host.endsWith('.azurewebsites.net')
  );
}

function isLocalNativeLiveReload() {
  if (!Capacitor.isNativePlatform?.() || typeof window === 'undefined') return false;
  return import.meta.env.DEV || window.location.port === '5173';
}

function isLocalApiUrl(value) {
  if (typeof window === 'undefined') return false;
  try {
    const hostname = new URL(value, window.location.origin).hostname.toLowerCase();
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname);
  } catch {
    return false;
  }
}

function isBundledNativeLocalOrigin() {
  if (!Capacitor.isNativePlatform?.() || typeof window === 'undefined' || isLocalNativeLiveReload()) {
    return false;
  }
  const hostname = String(window.location.hostname || '').trim().toLowerCase();
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname);
}

export function resolveCampusDomain() {
  try {
    const stored = String(localStorage.getItem('vidyut_tenant_domain') || '')
      .trim()
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/\.+$/, '');
    if (stored && !isInfrastructureHostname(stored)) {
      return stored;
    }
  } catch {
    // ignore storage failures
  }
  if (Capacitor.isNativePlatform?.()) {
    return DEFAULT_CAMPUS_DOMAIN;
  }
  const hostname = typeof window !== 'undefined'
    ? String(window.location.hostname || '').trim().toLowerCase().replace(/^www\./, '').replace(/\.+$/, '')
    : '';
  if (!hostname || isInfrastructureHostname(hostname)) {
    return DEFAULT_CAMPUS_DOMAIN;
  }
  return hostname;
}

export function getApiRoutes() {
  const isNative = Boolean(Capacitor.isNativePlatform?.());
  if (isLocalNativeLiveReload()) {
    return [
      {
        id: 'local-fastapi',
        label: 'Local FastAPI (127.0.0.1:8000)',
        baseUrl: LOCAL_NATIVE_API_URL,
      },
      {
        id: 'same-origin',
        label: 'Same-origin /api (Vite proxy)',
        baseUrl: '/api',
      },
    ];
  }
  const routes = [];
  if (!isNative) {
    routes.push({
      id: 'same-origin',
      label: 'Same-origin /api',
      baseUrl: '/api',
    });
  }
  const primaryRoute = {
    id: 'primary',
    label: 'Primary (api.svnitcampus.in)',
    baseUrl: normalizeApiBase(PRIMARY_API_URL),
  };
  const workerRoute = {
    id: 'worker',
    label: 'Cloudflare Worker (edge-api.svnitcampus.in)',
    baseUrl: WORKER_API_URL,
  };
  const candidates = [
    ...(CONFIGURED_API_BASE_URL ? [{
      id: 'configured',
      label: 'Configured API base URL',
      baseUrl: CONFIGURED_API_BASE_URL,
    }] : []),
    ...(isNative ? [primaryRoute, workerRoute] : []),
    ...(!isNative ? [workerRoute, primaryRoute] : []),
    {
      id: 'worker-secondary',
      label: 'Secondary Worker (workers.dev)',
      baseUrl: SECONDARY_WORKER_API_URL,
    },
    {
      id: 'direct',
      label: 'Direct Azure fallback',
      baseUrl: DIRECT_API_URL,
    },
  ];
  const seen = new Set(routes.map((route) => route.baseUrl));
  for (const candidate of candidates) {
    if (
      candidate.baseUrl
      && !seen.has(candidate.baseUrl)
      && (!isNative || isLocalNativeLiveReload() || !isLocalApiUrl(candidate.baseUrl))
    ) {
      seen.add(candidate.baseUrl);
      routes.push(candidate);
    }
  }
  return routes;
}

function readCachedRouteBase() {
  try {
    const raw = localStorage.getItem(ROUTE_CACHE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed
      && typeof parsed.baseUrl === 'string'
      && Number(parsed.expiresAt) > Date.now()
    ) {
      return parsed.baseUrl;
    }
    localStorage.removeItem(ROUTE_CACHE_STORAGE_KEY);
  } catch {
    // ignore storage failures
  }
  return null;
}

function writeCachedRouteBase(baseUrl) {
  try {
    localStorage.setItem(
      ROUTE_CACHE_STORAGE_KEY,
      JSON.stringify({
        baseUrl,
        expiresAt: Date.now() + ROUTE_CACHE_TTL_MS,
      }),
    );
  } catch {
    // ignore storage failures
  }
}

export function clearCachedApiRoute() {
  try {
    localStorage.removeItem(ROUTE_CACHE_STORAGE_KEY);
  } catch {
    // ignore storage failures
  }
}

function purgeCachedLocalApiRoute() {
  try {
    const raw = localStorage.getItem(ROUTE_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.baseUrl !== 'string') return;
    if (isLocalApiUrl(parsed.baseUrl)) {
      clearCachedApiRoute();
    }
  } catch {
    // Ignore storage and URL parsing failures; normal cache validation handles malformed entries.
  }
}

if (isBundledNativeLocalOrigin()) {
  purgeCachedLocalApiRoute();
}

function getOrderedApiRoutes() {
  const routes = getApiRoutes();
  if (isLocalNativeLiveReload()) {
    clearCachedApiRoute();
    return routes;
  }
  if (isBundledNativeLocalOrigin()) purgeCachedLocalApiRoute();
  const cachedBase = readCachedRouteBase();
  if (!cachedBase) return routes;
  const cachedRoute = routes.find((route) => route.baseUrl === cachedBase);
  if (!cachedRoute) return routes;
  if (!Capacitor.isNativePlatform?.() && routes[0]?.baseUrl === '/api') {
    return [routes[0], cachedRoute, ...routes.filter((route) => route.baseUrl !== '/api' && route.baseUrl !== cachedBase)];
  }
  return [cachedRoute, ...routes.filter((route) => route.baseUrl !== cachedBase)];
}

export function getActiveApiBaseUrl() {
  const ordered = getOrderedApiRoutes();
  return ordered[0]?.baseUrl || normalizeApiBase(PRIMARY_API_URL);
}

export function switchToNextApiRoute() {
  const routes = getApiRoutes();
  if (routes.length === 0) return null;
  if (isLocalNativeLiveReload()) {
    clearCachedApiRoute();
    return routes[0];
  }
  if (isBundledNativeLocalOrigin()) purgeCachedLocalApiRoute();
  const currentBase = readCachedRouteBase() || lastSuccessfulRoute?.baseUrl || routes[0].baseUrl;
  const currentIndex = routes.findIndex((route) => route.baseUrl === currentBase);
  const nextRoute = routes[(currentIndex + 1) % routes.length];
  writeCachedRouteBase(nextRoute.baseUrl);
  return nextRoute;
}

export function getRouteDiagnostics() {
  return {
    activeRoute: getOrderedApiRoutes()[0] || null,
    routes: getApiRoutes(),
    lastSuccess: lastSuccessfulRoute,
    lastFailure: lastNetworkFailure,
  };
}

function buildRouteUrl(rawUrl, routeBaseUrl) {
  if (!rawUrl) return null;
  const parsed = new URL(rawUrl, window.location.origin);
  const pathname = parsed.pathname || '';
  if (pathname !== '/api' && !pathname.startsWith('/api/')) {
    return null;
  }
  const suffix = pathname.slice(4) + (parsed.search || '');
  return `${stripTrailingSlashes(routeBaseUrl)}${suffix}`;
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

function isServerErrorStatus(status) {
  return status === 500 || status === 502 || status === 503 || status === 504 || status >= 520;
}

function isCaptivePortalResponse(response, expectedOrigin, resolvedUrl = '') {
  const status = Number(response.status || 0);
  if (isServerErrorStatus(status)) {
    return false;
  }
  if (response.type === 'opaqueredirect') return true;
  if (status !== 200 && status !== 302) {
    return false;
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const isHtml = contentType.includes('text/html');
  const finalUrl = resolvedUrl || response.url;
  const locationUrl = response.headers?.get?.('location') || '';

  const isDifferentHost = (candidateUrl) => {
    if (!candidateUrl) return false;
    try {
      const responseOrigin = new URL(candidateUrl, window.location.origin).origin;
      return responseOrigin !== expectedOrigin && !ALLOWED_API_ORIGINS.has(responseOrigin);
    } catch {
      return true;
    }
  };

  const redirectedToDifferentHost = isDifferentHost(finalUrl) || isDifferentHost(locationUrl);
  if (status === 302) {
    return redirectedToDifferentHost && (isHtml || !contentType);
  }
  return isHtml || redirectedToDifferentHost;
}

function isUnhealthyProxyResponse(response, route) {
  const status = Number(response.status || 0);
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    return false;
  }
  if (route?.id === 'same-origin' && (status === 404 || status === 405)) {
    return true;
  }
  return isServerErrorStatus(status);
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(base64) {
  if (!base64) return new Uint8Array(0);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function serializeNativeBody(url, init, headers) {
  if (init.body == null) {
    return { body: null, bodyEncoding: 'none' };
  }
  if (typeof init.body === 'string') {
    return { body: init.body, bodyEncoding: 'utf8' };
  }
  const tempRequest = new Request(url, { method: init.method || 'POST', body: init.body });
  const contentType = tempRequest.headers.get('content-type');
  if (contentType && !headers.has('Content-Type')) {
    headers.set('Content-Type', contentType);
  }
  const buffer = await tempRequest.arrayBuffer();
  return {
    body: bytesToBase64(new Uint8Array(buffer)),
    bodyEncoding: 'base64',
  };
}

function shouldUseNativeHttpBridge() {
  return Boolean(
    Capacitor.isNativePlatform?.()
    && Capacitor.getPlatform?.() === 'android'
    && Capacitor.isPluginAvailable?.('VidyutHttp'),
  );
}

async function performNativeBridgeFetch(url, init, headers, timeoutMs, signal) {
  if (signal.aborted) {
    throw signal.reason || new DOMException('Request aborted.', 'AbortError');
  }
  const nativeHeaders = {};
  headers.forEach((value, key) => {
    nativeHeaders[key] = value;
  });
  const { body, bodyEncoding } = await serializeNativeBody(url, init, headers);
  if (headers.has('Content-Type') && !nativeHeaders['Content-Type'] && !nativeHeaders['content-type']) {
    nativeHeaders['Content-Type'] = headers.get('Content-Type');
  }

  const nativeCall = VidyutHttp.request({
    url,
    method: (init.method || 'GET').toUpperCase(),
    headers: nativeHeaders,
    body,
    bodyEncoding,
    timeoutMs,
  });

  let onAbort;
  const abortPromise = new Promise((_, reject) => {
    onAbort = () => {
      reject(signal.reason || new DOMException('Request aborted.', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    const result = await Promise.race([nativeCall, abortPromise]);
    const status = Number(result?.status || 0);
    const responseBytes = base64ToBytes(result?.bodyBase64 || '');
    const responseHeaders = new Headers(result?.headers || {});
    const bodyArg = status === 204 || status === 304 || status === 205 ? null : responseBytes;
    const response = new Response(bodyArg, {
      status,
      statusText: result?.statusText || '',
      headers: responseHeaders,
    });
    return { response, resolvedUrl: result?.url || url };
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function performSingleFetch(url, init, headers, timeoutMs, route) {
  const expectedOrigin = new URL(url, window.location.origin).origin;
  const combo = createCombinedSignal(init.signal, timeoutMs);
  try {
    let response;
    let resolvedUrl = '';
    if (shouldUseNativeHttpBridge()) {
      const nativeResult = await performNativeBridgeFetch(url, init, headers, timeoutMs, combo.signal);
      response = nativeResult.response;
      resolvedUrl = nativeResult.resolvedUrl;
    } else {
      response = await fetch(url, { ...init, headers, signal: combo.signal });
    }
    if (isUnhealthyProxyResponse(response, route)) {
      const status = Number(response.status || 0);
      const serverUnavailable = isServerErrorStatus(status);
      const err = new Error(
        serverUnavailable
          ? `Backend server restarting or temporarily unavailable (HTTP ${status}).`
          : `Route ${route?.label || expectedOrigin} returned HTTP ${status}.`,
      );
      err.code = 'NETWORK_BLOCKED';
      err.status = status;
      err.isColdStartRecoverable = status === 500 || status === 502 || status === 503 || status === 504;
      err.routeReason = serverUnavailable
        ? `Backend server restarting or temporarily unavailable (HTTP ${status})`
        : `HTTP ${status}`;
      throw err;
    }
    if (isCaptivePortalResponse(response, expectedOrigin, resolvedUrl)) {
      const err = new Error(
        'Captive portal login needed. Connect or sign in to your campus Wi-Fi in a browser and try again.',
      );
      err.code = 'CAPTIVE_PORTAL';
      err.routeReason = 'Captive portal or HTML intercept';
      throw err;
    }
    return response;
  } catch (error) {
    if (combo.didTimeOut() || error?.name === 'TimeoutError' || error?.code === 'TIMEOUT') {
      const seconds = Math.round(timeoutMs / 1000);
      const err = new Error(`Timed out after ${seconds}s on ${route?.label || expectedOrigin}.`);
      err.code = 'TIMEOUT';
      err.routeReason = `Timed out after ${seconds}s`;
      throw err;
    }
    if (error?.name === 'AbortError' && init.signal?.aborted) {
      throw error;
    }
    if (error?.code === 'CAPTIVE_PORTAL' || error?.code === 'NETWORK_BLOCKED') {
      throw error;
    }
    const rawMsg = String(error?.message || '');
    const isDnsError = error?.code === 'DNS_ERROR'
      || /dns|unknownhost|err_name_not_resolved/i.test(rawMsg);
    const isTlsError = /ssl|tls|cert|handshake|pkix|err_cert/i.test(rawMsg);
    const err = new Error(
      typeof navigator !== 'undefined' && navigator.onLine === false
        ? 'You appear to be offline. Check your Wi-Fi or mobile data and try again.'
        : 'Campus Wi-Fi or mobile carrier blocked API access or the server is unreachable.',
    );
    err.code = 'NETWORK_BLOCKED';
    err.routeReason = isDnsError
      ? 'DNS resolution failed'
      : isTlsError
        ? 'TLS/certificate error'
        : (typeof navigator !== 'undefined' && navigator.onLine === false ? 'Device offline' : 'Network/connection error');
    err.cause = error;
    throw err;
  } finally {
    combo.cleanup();
  }
}

function buildRouteFailureError(attempts, lastError) {
  const summary = attempts
    .map((attempt) => `${attempt.label}: ${attempt.reason}`)
    .join(' · ');
  const primaryAttempt = attempts[0];
  const serverAttemptStatus = isServerErrorStatus(Number(lastError?.status || 0))
    ? Number(lastError.status)
    : attempts.find((attempt) => isServerErrorStatus(Number(attempt?.status || 0)))?.status;
  let baseMessage;
  if (lastError?.code === 'CAPTIVE_PORTAL') {
    baseMessage = lastError.message;
  } else if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    baseMessage = 'You appear to be offline. Check your Wi-Fi or mobile data and try again.';
  } else if (serverAttemptStatus) {
    baseMessage = `Backend server restarting or temporarily unavailable (HTTP ${serverAttemptStatus}).`;
  } else {
    baseMessage = 'Server unreachable or restarting. Check your connection or try another route.';
  }
  const finalError = new Error(baseMessage);
  finalError.code = lastError?.code || 'NETWORK_BLOCKED';
  finalError.status = lastError?.status || serverAttemptStatus;
  finalError.failedRoutes = attempts;
  finalError.failedRoute = primaryAttempt ? primaryAttempt.label : '';
  finalError.routeSummary = summary;
  finalError.cause = lastError;
  return finalError;
}

export async function apiFetch(input, init = {}) {
  const baseHeaders = new Headers(init.headers || {});
  const tenantDomain = resolveCampusDomain();
  const credential = getSessionToken();
  const rawUrl = typeof input === 'string' ? input : input.url;
  const requestPath = new URL(rawUrl, window.location.origin).pathname;
  const isLoginRequest = ['/api/auth/login', '/api/login'].includes(requestPath)
    && (init.method || 'GET').toUpperCase() === 'POST';
  const isBleTokenRequest = /^\/api\/attendance(?:-v2)?\/sessions\/[^/]+\/(?:android-ble-nonce|ios-ble-token)$/.test(requestPath);

  if (tenantDomain && !baseHeaders.has('X-Campus-Domain')) {
    baseHeaders.set('X-Campus-Domain', tenantDomain);
  }
  if (Capacitor.getPlatform() === 'android') {
    baseHeaders.set('X-Vidyut-App-Platform', 'android');
  }

  const orderedRoutes = getOrderedApiRoutes();
  const canRoute = typeof input === 'string'
    && !init.noFallback
    && Boolean(buildRouteUrl(rawUrl, orderedRoutes[0]?.baseUrl || '/api'));

  const getRouteTimeoutMs = (route) => {
    if (isBleTokenRequest) {
      return BLE_TOKEN_ROUTE_TIMEOUT_MS;
    }
    if (route.id === 'same-origin') {
      return isLoginRequest ? LOGIN_SAME_ORIGIN_TIMEOUT_MS : SAME_ORIGIN_TIMEOUT_MS;
    }
    if (route.id === 'primary' || route.id === 'direct') {
      return COLD_START_ROUTE_TIMEOUT_MS;
    }
    return ROUTE_TIMEOUT_MS;
  };

  const attemptPlans = canRoute
    ? orderedRoutes.map((route) => ({
      route,
      url: buildRouteUrl(rawUrl, route.baseUrl),
      timeoutMs: getRouteTimeoutMs(route),
    }))
    : [{
      route: { id: 'direct-url', label: originOf(rawUrl) || 'Direct', baseUrl: originOf(rawUrl) },
      url: typeof input === 'string' ? rawUrl : input.url,
      timeoutMs: init.timeoutMs ?? FINAL_ROUTE_TIMEOUT_MS,
    }];

  let response = null;
  let effectiveOrigin = window.location.origin;
  let winningRoute = null;
  const failedAttempts = [];
  let lastError = null;
  const plannedRouteBudgetMs = attemptPlans.reduce((total, plan) => total + plan.timeoutMs, 0)
    + (isLoginRequest && attemptPlans.some((plan) => plan.route.id === 'same-origin')
      ? LOGIN_COLD_START_RETRY_TIMEOUT_MS
      : 0);
  const routeDeadline = canRoute
    ? Date.now() + Math.max(ROUTE_REQUEST_BUDGET_MS, plannedRouteBudgetMs)
    : Infinity;
  let healthWakeAttempted = false;
  let sameOriginColdStartRetried = false;

  for (const plan of attemptPlans) {
    if (init.signal?.aborted) {
      throw init.signal.reason || new DOMException('Request aborted.', 'AbortError');
    }
    const remainingMs = routeDeadline - Date.now();
    if (remainingMs <= 0) break;
    const targetOrigin = originOf(plan.url) || window.location.origin;
    const attemptHeaders = new Headers(baseHeaders);
    if (credential && ALLOWED_API_ORIGINS.has(targetOrigin) && !attemptHeaders.has('Authorization')) {
      attemptHeaders.set('Authorization', `Bearer ${credential}`);
    }
    const target = typeof input === 'string' ? plan.url : input;
    const attemptTimeoutMs = canRoute
      ? Math.min(plan.timeoutMs, remainingMs)
      : plan.timeoutMs;
    try {
      response = await performSingleFetch(target, init, attemptHeaders, attemptTimeoutMs, plan.route);
      effectiveOrigin = targetOrigin;
      winningRoute = plan.route;
      break;
    } catch (error) {
      if (error?.name === 'AbortError' && init.signal?.aborted) {
        throw error;
      }
      lastError = error;
      failedAttempts.push({
        id: plan.route.id,
        label: plan.route.label,
        baseUrl: plan.route.baseUrl,
        url: plan.url,
        reason: error?.routeReason || error?.message || 'Request failed',
        code: error?.code || 'NETWORK_BLOCKED',
        status: error?.status,
        isColdStartRecoverable: Boolean(error?.isColdStartRecoverable),
      });

      if (
        isLoginRequest
        && plan.route.id === 'same-origin'
        && !sameOriginColdStartRetried
        && error?.code === 'TIMEOUT'
        && !init.signal?.aborted
      ) {
        sameOriginColdStartRetried = true;
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new Event('vidyut-api-waking'));
        }
        const retryRemainingMs = routeDeadline - Date.now();
        if (retryRemainingMs > 0) {
          const retryRoute = {
            ...plan.route,
            id: 'same-origin-cold-start-retry',
            label: 'Same-origin /api cold-start retry',
          };
          try {
            response = await performSingleFetch(
              target,
              init,
              attemptHeaders,
              Math.min(LOGIN_COLD_START_RETRY_TIMEOUT_MS, retryRemainingMs),
              retryRoute,
            );
            effectiveOrigin = targetOrigin;
            winningRoute = plan.route;
            break;
          } catch (retryError) {
            if (retryError?.name === 'AbortError' && init.signal?.aborted) {
              throw retryError;
            }
            lastError = retryError;
            failedAttempts.push({
              id: retryRoute.id,
              label: retryRoute.label,
              baseUrl: plan.route.baseUrl,
              url: plan.url,
              reason: retryError?.routeReason || retryError?.message || 'Request failed',
              code: retryError?.code || 'NETWORK_BLOCKED',
              status: retryError?.status,
              isColdStartRecoverable: Boolean(retryError?.isColdStartRecoverable),
            });
          }
        }
      }

      if (
        canRoute
        && !isLoginRequest
        && plan.route.id !== 'same-origin'
        && !healthWakeAttempted
        && requestPath !== '/api/health'
        && (error?.code === 'TIMEOUT' || error?.isColdStartRecoverable)
        && !init.signal?.aborted
      ) {
        healthWakeAttempted = true;
        const healthUrl = buildRouteUrl(`${window.location.origin}/api/health`, plan.route.baseUrl);
        const healthRemainingMs = routeDeadline - Date.now();
        if (healthUrl && healthRemainingMs > 0) {
          const healthRoute = {
            id: `${plan.route.id}-health`,
            label: `${plan.route.label} health check`,
            baseUrl: plan.route.baseUrl,
          };
          try {
            const healthResponse = await performSingleFetch(
              healthUrl,
              { method: 'GET', signal: init.signal },
              attemptHeaders,
              Math.min(Math.max(plan.timeoutMs, SAME_ORIGIN_TIMEOUT_MS), healthRemainingMs),
              healthRoute,
            );
            if (!healthResponse.ok) {
              const healthError = new Error(`Health check returned HTTP ${healthResponse.status}.`);
              healthError.code = 'NETWORK_BLOCKED';
              healthError.routeReason = `Health check returned HTTP ${healthResponse.status}`;
              throw healthError;
            }

            const retryRemainingMs = routeDeadline - Date.now();
            if (retryRemainingMs > 0) {
              try {
                response = await performSingleFetch(
                  target,
                  init,
                  attemptHeaders,
                  Math.min(plan.timeoutMs, retryRemainingMs),
                  { ...plan.route, id: `${plan.route.id}-retry`, label: `${plan.route.label} retry` },
                );
                effectiveOrigin = targetOrigin;
                winningRoute = plan.route;
                break;
              } catch (retryError) {
                if (retryError?.name === 'AbortError' && init.signal?.aborted) throw retryError;
                lastError = retryError;
                failedAttempts.push({
                  id: `${plan.route.id}-retry`,
                  label: `${plan.route.label} retry`,
                  baseUrl: plan.route.baseUrl,
                  url: plan.url,
                  reason: retryError?.routeReason || retryError?.message || 'Request failed',
                  code: retryError?.code || 'NETWORK_BLOCKED',
                  status: retryError?.status,
                  isColdStartRecoverable: Boolean(retryError?.isColdStartRecoverable),
                });
              }
            }
          } catch (healthError) {
            if (healthError?.name === 'AbortError' && init.signal?.aborted) throw healthError;
            lastError = healthError;
            failedAttempts.push({
              id: healthRoute.id,
              label: healthRoute.label,
              baseUrl: healthRoute.baseUrl,
              url: healthUrl,
              reason: healthError?.routeReason || healthError?.message || 'Health check failed',
              code: healthError?.code || 'NETWORK_BLOCKED',
              status: healthError?.status,
              isColdStartRecoverable: Boolean(healthError?.isColdStartRecoverable),
            });
          }
        }
      }
    }
  }

  if (!response) {
    const method = (init.method || 'GET').toUpperCase();
    const isReadMethod = method === 'GET' || method === 'HEAD';
    const suppressBanner = init.suppressNetworkErrorBanner !== undefined
      ? Boolean(init.suppressNetworkErrorBanner)
      : isReadMethod;
    const apiPath = canRoute
      ? buildRouteUrl(rawUrl, '/api')
      : rawUrl;
    if (
      !init.skipOfflineQueue
      && !init.signal?.aborted
      && isQueueableOfflineMutation(apiPath, method)
    ) {
      const queued = await enqueueOfflineMutation({
        url: apiPath,
        method,
        headers: baseHeaders,
        body: init.body ?? null,
      });
      return new Response(
        JSON.stringify({
          success: true,
          queuedOffline: true,
          offline_queued: true,
          idempotency_key: queued.idempotencyKey,
          message: 'Saved offline — will auto-sync',
        }),
        {
          status: 202,
          statusText: 'Accepted',
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }

    const routeError = buildRouteFailureError(failedAttempts, lastError);
    lastNetworkFailure = {
      message: routeError.message,
      code: routeError.code,
      failedRoutes: failedAttempts,
      failedRoute: routeError.failedRoute,
      routeSummary: routeError.routeSummary,
      suppressed: suppressBanner,
      timestamp: Date.now(),
    };
    if (typeof window !== 'undefined' && !suppressBanner) {
      window.dispatchEvent(new CustomEvent('vidyut-network-error', { detail: lastNetworkFailure }));
    }
    throw routeError;
  }

  if (winningRoute && canRoute) {
    writeCachedRouteBase(winningRoute.baseUrl);
    lastSuccessfulRoute = winningRoute;
  }
  if (lastNetworkFailure !== null) {
    lastNetworkFailure = null;
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('vidyut-network-recovered', { detail: { route: winningRoute } }));
    }
  }

  if (response.status === 401 && credential && ALLOWED_API_ORIGINS.has(effectiveOrigin)) {
    clearSwrCacheForCurrentSession();
    clearSessionAuth();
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

export async function swrApiGet(url, { cacheKey, maxAgeMs = 30000, onData, ...init } = {}) {
  const key = cacheKey || url;
  const cached = readSwrCache(key, { maxAgeMs });
  if (cached) {
    onData?.(cached.data, { fromCache: true, isStale: cached.isStale });
  } else {
    const asyncHit = await readSwrCacheAsync(key, { maxAgeMs });
    if (asyncHit) {
      onData?.(asyncHit.data, { fromCache: true, isStale: asyncHit.isStale });
    }
  }

  const response = await apiFetch(url, { ...init, method: 'GET' });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = data && typeof data === 'object' && data.detail
      ? data.detail
      : `Request failed (${response.status}).`;
    throw new Error(detail);
  }
  writeSwrCache(key, data);
  onData?.(data, { fromCache: false, isStale: false });
  return data;
}

if (typeof window !== 'undefined') {
  initOfflineQueueAutoSync((entry) => apiFetch(entry.path, {
    method: entry.method,
    headers: entry.headers,
    body: entry.body,
    skipOfflineQueue: true,
  }));
}
