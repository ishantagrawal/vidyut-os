import { useEffect, useRef } from 'react';
import { apiFetch } from '../../api';
import { extractErrorMessage } from '../../utils/errorParser.ts';
import { savePdfToDownloads } from '../../utils/nativeDownloads.js';
import '../AttendanceOnlyPortals.css';

export const ROOT = '/api/attendance-v2';
export const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
export const STATUS_POLL_TIMEOUT_MS = 15000;
export const FACULTY_TICKET_CACHE_KEY = 'classroom_ble_faculty_ticket_v1';

export function isTransientRequestError(error) {
  if (!error || error?.name === 'AbortError') return false;
  if (typeof error?.status === 'number' && error.status >= 400 && error.status < 500) return false;
  const message = String(error?.message || '').toLowerCase();
  return (
    error instanceof TypeError
    || message.includes('timed out')
    || message.includes('timeout')
    || message.includes('network')
    || message.includes('failed to fetch')
    || (typeof error?.status === 'number' && error.status >= 500)
  );
}

export async function captureAlignedFaceImage(video, onStatus, signal) {
  onStatus('Loading the on-device face check…');
  const [faceBiometrics, faceEmbedding] = await withRequestTimeout(
    () => Promise.all([
      import('../../utils/faceBiometrics'),
      import('../../utils/faceEmbedding')
    ]),
    signal,
    30000,
    'Face verification resources took too long to load. Check your connection and try again.'
  );
  const landmarks = await faceBiometrics.verifyLocalBlinkGesture(video, onStatus, signal);
  return faceEmbedding.encodeAlignedFaceReference(video, landmarks);
}

export async function withRequestTimeout(
  operation,
  parentSignal,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  timeoutMessage = `The request timed out after ${Math.ceil(timeoutMs / 1000)} seconds. Check your connection and try again.`
) {
  const controller = new AbortController();
  if (parentSignal?.aborted) {
    controller.abort();
    throw new DOMException('Request cancelled.', 'AbortError');
  }
  let timedOut = false;
  let parentAbort;
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error(timeoutMessage));
    }, timeoutMs);
  });
  let parentAbortPromise;
  if (parentSignal) {
    parentAbortPromise = new Promise((_, reject) => {
      parentAbort = () => {
        controller.abort();
        reject(new DOMException('Request cancelled.', 'AbortError'));
      };
      parentSignal.addEventListener('abort', parentAbort, { once: true });
    });
  }
  try {
    const operationPromise = Promise.resolve().then(() => operation(controller.signal));
    return await Promise.race([
      operationPromise,
      timeoutPromise,
      ...(parentAbortPromise ? [parentAbortPromise] : [])
    ]);
  } catch (error) {
    if (timedOut) {
      throw new Error(timeoutMessage);
    }
    throw error;
  } finally {
    window.clearTimeout(timeoutId);
    if (parentAbort) parentSignal.removeEventListener('abort', parentAbort);
  }
}

export async function requestJson(apiUrl, path, options = {}) {
  const {
    signal,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    retryOnTransient = false,
    ...requestOptions
  } = options;
  const execute = () => withRequestTimeout(async (requestSignal) => {
    const headers = new Headers(requestOptions.headers || {});
    if (!(requestOptions.body instanceof FormData) && requestOptions.body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await apiFetch(`${apiUrl}${ROOT}${path}`, {
      ...requestOptions, headers, signal: requestSignal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(extractErrorMessage(data, `Request failed (${response.status}).`));
      error.status = response.status;
      throw error;
    }
    return data;
  }, signal, timeoutMs);

  try {
    return await execute();
  } catch (firstError) {
    if (!retryOnTransient || signal?.aborted || !isTransientRequestError(firstError)) {
      throw firstError;
    }
    await new Promise((resolve) => window.setTimeout(resolve, 500));
    if (signal?.aborted) throw firstError;
    return await execute();
  }
}

export async function requestAttendanceApi(apiUrl, path, options = {}) {
  const { signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, ...requestOptions } = options;
  return withRequestTimeout(async (requestSignal) => {
    const headers = new Headers(requestOptions.headers || {});
    if (requestOptions.body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await apiFetch(`${apiUrl}/api/attendance${path}`, {
      ...requestOptions, headers, signal: requestSignal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(extractErrorMessage(data, `Request failed (${response.status}).`));
      error.status = response.status;
      throw error;
    }
    return data;
  }, signal, timeoutMs);
}

export function localDateString() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export async function downloadPdf(apiUrl, path, filename) {
  const response = await apiFetch(`${apiUrl}${ROOT}${path}`, {
    method: 'GET',
    headers: { Accept: 'application/pdf' },
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(extractErrorMessage(data, `Could not download PDF (${response.status}).`));
  }
  const blob = await response.blob();
  if (!blob || blob.size === 0) {
    throw new Error('The downloaded PDF was empty.');
  }
  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json') || contentType.includes('text/html')) {
    const text = await blob.text().catch(() => '');
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    throw new Error(extractErrorMessage(parsed, 'The server did not return a valid PDF document.'));
  }
  const nativeSaved = await savePdfToDownloads(filename, blob);
  if (nativeSaved) return nativeSaved;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { mode: 'browser', uri: '' };
}

export function bytesFromBase64Url(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function base64UrlFromBuffer(value) {
  const bytes = new Uint8Array(value);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function encodeCredential(credential) {
  const result = {
    id: credential.id,
    rawId: base64UrlFromBuffer(credential.rawId),
    type: credential.type,
    response: {}
  };
  for (const key of ['clientDataJSON', 'authenticatorData', 'signature', 'userHandle', 'attestationObject']) {
    const value = credential.response[key];
    if (value) result.response[key] = base64UrlFromBuffer(value);
  }
  if (credential.response.getTransports) result.response.transports = credential.response.getTransports();
  return result;
}

export function publicKeyOptions(options) {
  return {
    ...options,
    challenge: bytesFromBase64Url(options.challenge),
    user: options.user ? { ...options.user, id: bytesFromBase64Url(options.user.id) } : undefined,
    excludeCredentials: options.excludeCredentials?.map((item) => ({ ...item, id: bytesFromBase64Url(item.id) }))
  };
}

export function useDismissSheet(onClose) {
  const startY = useRef(null);
  useEffect(() => {
    const handleBack = (event) => {
      event.preventDefault();
      onClose();
    };
    window.addEventListener('vidyut-native-back', handleBack);
    return () => window.removeEventListener('vidyut-native-back', handleBack);
  }, [onClose]);
  return {
    onTouchStart: (event) => { startY.current = event.touches[0]?.clientY ?? null; },
    onTouchEnd: (event) => {
      if (startY.current !== null && event.changedTouches[0].clientY - startY.current > 100) onClose();
      startY.current = null;
    }
  };
}
