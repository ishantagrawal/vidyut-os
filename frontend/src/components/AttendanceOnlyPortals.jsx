import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api';
import { getCached, setCached } from '../cache';
import { Capacitor } from '@capacitor/core';
import { extractErrorMessage } from '../utils/errorParser.ts';
import { savePdfToDownloads } from '../utils/nativeDownloads.js';
import {
  acquireFrontCameraStream,
  formatCameraError,
  stopMediaStream,
  stopVideoElementStream
} from '../utils/cameraStream.js';
import {
  broadcastIosAttendanceForFiveSeconds,
  broadcastAttendanceForFiveSeconds,
  ensureStudentAttendanceDeviceKey,
  getBleKeyAgreementPublicKey,
  installBleHmacKey,
  stopBleAdvertising
} from '../utils/hardwareAuth.js';
import {
  enrollDeviceKey,
  getActiveDeviceKey,
  signChallenge as signDeviceChallenge,
} from '../utils/deviceKey.js';
import { computeBleRollId } from '../utils/bleRollId.js';
import DeanStaffManager from './DeanStaffManager';
import StaffAccountAccess from './StaffAccountAccess';
import BeaconProvisioningPanel from './BeaconProvisioningPanel';
import { AlertTriangle, ArrowLeft } from 'lucide-react';
import { impactSuccess } from '../utils/nativeFeedback';
import { Button, Icon, ProgressBar, StatusPill } from './ui/DesignSystem';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from './ui/primitives';
import { probeServerHealth } from '../utils/networkHealth';
import { readSwrCache } from '../utils/swrCache';
import { enqueueOfflineMutation, getOfflineQueueCount, replayOfflineQueue } from '../utils/offlineQueue';
import {
  endAndDumpClassroomSession,
  formatBeaconRssi,
  isRealRssi,
  scanClassroomBeacons,
  startClassroomSession,
  syncBeaconClock,
} from '../utils/classroomBle';
import './AttendanceOnlyPortals.css';

const ROOT = '/api/attendance-v2';
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const STATUS_POLL_TIMEOUT_MS = 15000;
const FACULTY_TICKET_CACHE_KEY = 'classroom_ble_faculty_ticket_v1';

function isTransientRequestError(error) {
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

async function captureAlignedFaceImage(video, onStatus, signal) {
  onStatus('Loading the on-device face check…');
  const [faceBiometrics, faceEmbedding] = await withRequestTimeout(
    () => Promise.all([
      import('../utils/faceBiometrics'),
      import('../utils/faceEmbedding')
    ]),
    signal,
    30000,
    'Face verification resources took too long to load. Check your connection and try again.'
  );
  const landmarks = await faceBiometrics.verifyLocalBlinkGesture(video, onStatus, signal);
  return faceEmbedding.encodeAlignedFaceReference(video, landmarks);
}

async function withRequestTimeout(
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

async function requestJson(apiUrl, path, options = {}) {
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

async function requestAttendanceApi(apiUrl, path, options = {}) {
  const { signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, ...requestOptions } = options;
  return withRequestTimeout(async (requestSignal) => {
    const headers = new Headers(requestOptions.headers || {});
    if (requestOptions.body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await apiFetch(`${apiUrl}/api/attendance${path}`, {
      ...requestOptions, headers, signal: requestSignal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(extractErrorMessage(data, `Request failed (${response.status}).`));
    return data;
  }, signal, timeoutMs);
}

function localDateString() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

async function downloadPdf(apiUrl, path, filename) {
  const response = await apiFetch(`${apiUrl}${ROOT}${path}`);
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(extractErrorMessage(data, `Could not download PDF (${response.status}).`));
  }
  const blob = await response.blob();
  if (await savePdfToDownloads(filename, blob)) return true;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return false;
}

function bytesFromBase64Url(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function base64UrlFromBuffer(value) {
  const bytes = new Uint8Array(value);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function encodeCredential(credential) {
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

function publicKeyOptions(options) {
  return {
    ...options,
    challenge: bytesFromBase64Url(options.challenge),
    user: options.user ? { ...options.user, id: bytesFromBase64Url(options.user.id) } : undefined,
    excludeCredentials: options.excludeCredentials?.map((item) => ({ ...item, id: bytesFromBase64Url(item.id) }))
  };
}

function useDismissSheet(onClose) {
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

export function AttendanceCheckIn({
  apiUrl,
  session,
  user,
  onDone,
  onClose,
  inline = false,
  autoStart = false,
  onBleStatusChange,
}) {
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const checkInAbortRef = useRef(null);
  const bleTimeoutRef = useRef(null);
  const currentSessionRef = useRef(null);
  const liveImageRef = useRef('');
  const rollIdRef = useRef(null);
  const prepareCheckInRef = useRef(null);
  const autoStartTriggeredRef = useRef(false);
  const isIos = Capacitor.getPlatform() === 'ios';
  const [cameraReady, setCameraReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState('face');
  const [faceStatus, setFaceStatus] = useState('Center your face and blink both eyes once.');
  const [beaconStatus, setBeaconStatus] = useState(() => ({
    state: isIos ? 'verified' : 'verifying',
    beaconName: session.beacon?.name || session.class_group || 'Class'
  }));
  const [bleStatus, setBleStatus] = useState(null);
  const [showBleDiag, setShowBleDiag] = useState(false);
  const [error, setError] = useState('');
  const dismissProps = useDismissSheet(onClose);

  const reportBleStatus = (next) => {
    setBleStatus(next);
    onBleStatusChange?.(next);
  };

  useEffect(() => {
    if (isIos) return undefined;
    let active = true;
    const verifyController = new AbortController();
    const verifyBeacon = async () => {
      try {
        const sessions = await requestJson(apiUrl, '/student/open-sessions', {
          signal: verifyController.signal,
          timeoutMs: STATUS_POLL_TIMEOUT_MS,
          retryOnTransient: true
        });
        if (!active || verifyController.signal.aborted) return;
        const matched = Array.isArray(sessions)
          ? sessions.find((item) => item.id === session.id)
          : null;
        const hasBeacon = Boolean(
          matched && (
            matched.beacon?.id
            || matched.beacon?.name
            || (Array.isArray(matched.beacons) && matched.beacons.length > 0)
          )
        );
        setBeaconStatus({
          state: hasBeacon ? 'verified' : 'unverified',
          beaconName: matched?.beacon?.name || session.beacon?.name || session.class_group || 'Class'
        });
      } catch (verifyError) {
        if (!active || verifyController.signal.aborted || verifyError?.name === 'AbortError') return;
        setBeaconStatus((prev) => (prev.state === 'verified' ? prev : {
          ...prev,
          state: 'unverified'
        }));
      }
    };
    void verifyBeacon();
    return () => {
      active = false;
      verifyController.abort();
    };
  }, [apiUrl, isIos, session.beacon?.name, session.class_group, session.id]);

  useEffect(() => {
    let active = true;
    const videoEl = videoRef.current;
    const openCamera = async () => {
      try {
        const stream = await acquireFrontCameraStream({
          activeStream: streamRef.current,
          videoElement: videoEl
        });
        if (!active || !videoRef.current) {
          stopMediaStream(stream);
          return;
        }
        streamRef.current = stream;
        videoRef.current.srcObject = stream;
        await Promise.resolve(videoRef.current.play());
        if (active) setCameraReady(true);
      } catch (cameraError) {
        stopMediaStream(streamRef.current);
        streamRef.current = null;
        if (active) setError(formatCameraError(cameraError));
      }
    };
    void openCamera();
    return () => {
      active = false;
      if (bleTimeoutRef.current !== null) {
        window.clearTimeout(bleTimeoutRef.current);
        bleTimeoutRef.current = null;
      }
      checkInAbortRef.current?.abort();
      void stopBleAdvertising().catch(() => {});
      stopMediaStream(streamRef.current);
      streamRef.current = null;
      stopVideoElementStream(videoEl);
      currentSessionRef.current = null;
      liveImageRef.current = '';
      rollIdRef.current = null;
    };
  }, []);

  async function confirmDeviceSign(controller) {
    const currentSession = currentSessionRef.current;
    if (!currentSession || !liveImageRef.current) return;
    try {
      const nonceExpiry = Date.parse(currentSession.nonce_expires_at || '');
      if (Number.isFinite(nonceExpiry) && nonceExpiry <= Date.now()) {
        throw new Error('The attendance challenge expired. Run the face check again to get a fresh challenge.');
      }
      setFaceStatus("Signing attendance challenge with this device\u2019s key\u2026");
      const activeKey = Capacitor.getPlatform() === 'android'
        ? await ensureStudentAttendanceDeviceKey({
          apiUrl,
          studentId: user?.roll_number ?? user?.roll_no ?? user?.user_id,
          referenceImageBase64: liveImageRef.current,
        })
        : getActiveDeviceKey();
      const alias = activeKey.alias || `vidyut-checkin-${user?.user_id || 'student'}`;
      const signature = await signDeviceChallenge(alias, currentSession.current_nonce);
      setFaceStatus('Device key confirmed. Matching your face with the enrolled reference…');
      reportBleStatus({
        stage: 'token_request',
        pollStatus: 'Requesting BLE token'
      });
      const token = await requestAttendanceApi(
        apiUrl,
        `/sessions/${encodeURIComponent(session.id)}/${isIos ? 'ios-ble-token' : 'android-ble-nonce'}`,
        {
          method: 'POST',
          signal: controller.signal,
          timeoutMs: 15000,
          body: JSON.stringify({
            session_nonce: currentSession.current_nonce,
            credential: {
              id: alias,
              key_id: activeKey.keyId || undefined,
              signature,
              type: 'ecdsa-device-key'
            },
            live_image_base64: liveImageRef.current
          })
        }
      );
      setFaceStatus('Face matched. Broadcasting the attendance proof…');
      const effectiveRollId = Number.isInteger(token.roll_id) ? token.roll_id : rollIdRef.current;
      const updateBleStatus = (next) => {
        const pollLabel = next.stage === 'advertising'
          ? `Broadcasting (${next.remainingSeconds ?? 5}s)`
          : next.stage === 'completed'
            ? 'Broadcast complete'
            : next.stage === 'error'
              ? 'Advertising failed'
              : 'Starting BLE advertiser';
        reportBleStatus({
          ...next,
          rollId: effectiveRollId,
          sessionNonce: token.session_nonce,
          pollStatus: pollLabel,
          error: next.error || ''
        });
      };
      updateBleStatus({ stage: 'token_issued', started: false });
      const broadcastOpts = { signal: controller.signal, onStatus: updateBleStatus };
      if (isIos) {
        await broadcastIosAttendanceForFiveSeconds(
          token.session_nonce,
          effectiveRollId,
          token.attendance_token,
          broadcastOpts
        );
      } else {
        await broadcastAttendanceForFiveSeconds(token.session_nonce, effectiveRollId, broadcastOpts);
      }
      await impactSuccess().catch((hapticError) => console.error('Could not trigger check-in haptic feedback:', hapticError));
      liveImageRef.current = '';
      currentSessionRef.current = null;
      onDone({ iosBleAdvertised: isIos });
    } catch (checkInError) {
      if (!controller.signal.aborted) {
        if (String(checkInError?.message || '').includes('challenge expired')) {
          liveImageRef.current = '';
          currentSessionRef.current = null;
          setPhase('face');
        }
        throw checkInError;
      }
    }
  }

  const prepareCheckIn = async () => {
    if (!cameraReady || !videoRef.current) {
      setError('Wait for the camera preview before checking in.');
      return;
    }
    if (bleTimeoutRef.current !== null) {
      window.clearTimeout(bleTimeoutRef.current);
      bleTimeoutRef.current = null;
    }
    const controller = new AbortController();
    checkInAbortRef.current = controller;
    setBusy(true);
    setError('');
    reportBleStatus(null);
    let timedOut = false;
    try {
      liveImageRef.current = await captureAlignedFaceImage(videoRef.current, setFaceStatus, controller.signal);
      setFaceStatus('Blink confirmed. Checking the attendance session…');
      const currentSession = (await requestJson(apiUrl, '/student/open-sessions', {
        signal: controller.signal,
        timeoutMs: 15000,
        retryOnTransient: true
      }))
        .find((item) => item.id === session.id);
      if (!currentSession) {
        setBeaconStatus((prev) => ({ ...prev, state: 'unverified' }));
        throw new Error('This attendance session is no longer open.');
      }
      setBeaconStatus({
        state: (
          isIos
          || currentSession.beacon?.id
          || currentSession.beacon?.name
          || (Array.isArray(currentSession.beacons) && currentSession.beacons.length > 0)
        ) ? 'verified' : 'unverified',
        beaconName: currentSession.beacon?.name || currentSession.class_group || 'Class'
      });
      const rollId = computeBleRollId(
        user?.roll_number ?? user?.roll_no ?? user?.user_id,
        user?.ble_roll_id ?? user?.roll_id
      );
      if (!Number.isInteger(rollId) || rollId < 1 || rollId > 0xffffffff) {
        throw new Error('This student account does not have a valid roll number for BLE attendance.');
      }
      currentSessionRef.current = currentSession;
      rollIdRef.current = rollId;
      setPhase('signing');
      setFaceStatus('Face check passed. Signing attendance challenge…');
      reportBleStatus({
        stage: 'signing',
        rollId,
        sessionNonce: currentSession.ble_nonce || '',
        started: false,
        pollStatus: 'Signing challenge',
        error: '',
        timedOut: false
      });
      bleTimeoutRef.current = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
        void stopBleAdvertising().catch(() => {});
        reportBleStatus({
          stage: 'timeout',
          started: false,
          timedOut: true,
          pollStatus: 'Timed out (30s)',
          error: 'Reverse-BLE check-in timed out after 30 seconds.'
        });
        setError('Reverse-BLE check-in timed out after 30 seconds. Check Bluetooth and tap Retry.');
        setPhase('face');
        setBusy(false);
      }, 30000);
      // ── Silent ECDSA device-key sign (no passkey prompt) ──
      await confirmDeviceSign(controller);
    } catch (checkInError) {
      liveImageRef.current = '';
      currentSessionRef.current = null;
      if (!timedOut && !controller.signal.aborted) {
        const msg = extractErrorMessage(checkInError, 'Could not verify this check-in.');
        setError(msg);
        reportBleStatus({ stage: 'error', started: false, pollStatus: 'Failed', error: msg });
      }
      setPhase('face');
    } finally {
      if (bleTimeoutRef.current !== null) {
        window.clearTimeout(bleTimeoutRef.current);
        bleTimeoutRef.current = null;
      }
      if (checkInAbortRef.current === controller) checkInAbortRef.current = null;
      setBusy(false);
    }
  };

  useEffect(() => {
    prepareCheckInRef.current = prepareCheckIn;
  });

  useEffect(() => {
    if (!autoStart || !cameraReady || autoStartTriggeredRef.current) return;
    autoStartTriggeredRef.current = true;
    void prepareCheckInRef.current?.();
  }, [autoStart, cameraReady]);


  /* ── derive a smooth ring progress per phase ── */
  const ringProgress = busy
    ? 0.75                       // indeterminate pulse feel
    : phase === 'signing'
      ? 1.0                      // face done → full ring
      : cameraReady
        ? 0.33                   // camera live → 1/3 filled
        : 0.0;

  /* SVG ring maths */
  const R = 108;                 // radius inside the 240 px viewfinder
  const C = 2 * Math.PI * R;    // circumference ≈ 678.6

  if (inline) {
    const roomName = session.room_code || session.beacon?.name || 'classroom';
    const isBroadcasting = bleStatus?.stage === 'advertising';
    const inlineStatus = isBroadcasting
      ? `Broadcasting to ${roomName}… ${bleStatus.remainingSeconds ?? 5}s`
      : busy
        ? (faceStatus || 'Checking attendance…')
        : error
          ? 'Check-in needs another try.'
          : 'Center your face and blink once to continue.';
    return (
      <div className="mt-5 border-t border-[var(--border-subtle)] pt-6">
        <div className="mb-3 flex items-center justify-between gap-3">
          <p className="text-sm font-semibold text-[var(--text-primary)]">Face check</p>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-full px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
          >
            Cancel
          </button>
        </div>
        <div className="flex items-center gap-4">
          <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-xl bg-slate-900">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              data-testid="av-camera-video"
              className="h-full w-full object-cover"
              style={{ transform: 'scaleX(-1)' }}
            />
            <span className="pointer-events-none absolute inset-x-5 inset-y-3 rounded-[50%] border border-dashed border-white/60" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-[var(--text-primary)]" role="status" aria-live="polite">
              {inlineStatus}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
              Keep your face centered in the preview.
            </p>
          </div>
        </div>
        {error && <p className="mt-3 text-xs text-rose-600 dark:text-rose-400" role="alert">{error}</p>}
        <button
          type="button"
          onClick={prepareCheckIn}
          disabled={busy || !cameraReady}
          aria-live="polite"
          className="mt-4 flex min-h-12 w-full items-center justify-center gap-2 rounded-full bg-[#0F172A] px-4 text-sm font-semibold text-white transition-all disabled:cursor-wait disabled:opacity-80 dark:bg-emerald-500 dark:text-slate-950"
        >
          {busy && (
            <span
              aria-hidden="true"
              className={`h-5 w-5 shrink-0 rounded-full ${isBroadcasting ? '' : 'animate-spin border-2 border-current border-r-transparent'}`}
              style={isBroadcasting ? {
                background: `conic-gradient(#34d399 ${((5 - (bleStatus.remainingSeconds ?? 5)) / 5) * 100}%, transparent 0)`,
                mask: 'radial-gradient(farthest-side, transparent calc(100% - 2px), #000 calc(100% - 1px))',
              } : undefined}
            />
          )}
          <span>{busy ? 'Please wait…' : !cameraReady ? 'Starting camera…' : error ? 'Try again' : 'Start face check'}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="av-checkin-screen">
      {/* ── top bar ── */}
      <header className="av-checkin-header">
        <button type="button" className="av-checkin-back" onClick={onClose} aria-label="Back to attendance">
          <Icon name="arrow" size={20} />
        </button>
        <span className="av-checkin-title-bar">Mark attendance</span>
      </header>

      {/* ── session pill ── */}
      <div className="av-live-badge">
        <i className="av-live-dot" />
        <span>
          {session.course_code || session.wing_name}
          {(session.beacon?.name || session.class_group) && ' · '}
          {session.beacon?.name || session.class_group || ''}
        </span>
      </div>

      {/* ── camera viewfinder with progress ring ── */}
      <div className="av-viewfinder-wrap">
        {/* SVG progress ring rendered on top of the circular camera crop */}
        <svg
          className="av-ring-svg"
          viewBox="0 0 240 240"
          aria-hidden="true"
        >
          {/* faint track */}
          <circle
            cx="120" cy="120" r={R}
            fill="none"
            stroke="rgba(255,255,255,0.12)"
            strokeWidth="3"
          />
          {/* coloured progress arc */}
          <circle
            className={`av-ring-arc${busy ? ' is-spinning' : ''}`}
            cx="120" cy="120" r={R}
            fill="none"
            stroke={phase === 'signing' && !busy ? '#34d399' : '#6366f1'}
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray={C}
            strokeDashoffset={C * (1 - ringProgress)}
            style={{ transition: 'stroke-dashoffset 0.6s cubic-bezier(.4,0,.2,1), stroke 0.4s' }}
          />
        </svg>

        {/* circular camera crop */}
        <div className={`av-checkin-camera${cameraReady ? ' is-ready' : ''}`}>
          <video ref={videoRef} autoPlay playsInline muted data-testid="av-camera-video" />
          {/* oval face guide overlay */}
          <div className="av-face-oval" aria-hidden="true">
            <svg viewBox="0 0 160 200" fill="none">
              <ellipse
                cx="80" cy="100" rx="58" ry="76"
                stroke="rgba(255,255,255,0.45)"
                strokeWidth="1.5"
                strokeDasharray="6 5"
              />
            </svg>
          </div>
          {/* subtle corner brackets */}
          <span className="av-corner av-corner--tl" aria-hidden="true" />
          <span className="av-corner av-corner--tr" aria-hidden="true" />
          <span className="av-corner av-corner--bl" aria-hidden="true" />
          <span className="av-corner av-corner--br" aria-hidden="true" />
        </div>
      </div>

      {/* ── instruction text ── */}
      <div className="av-checkin-hint">
        <h1 id="av-checkin-title">
          {busy
            ? (phase === 'signing' ? 'Signing with device key…' : 'Scanning…')
            : phase === 'signing'
              ? 'Face verified'
              : cameraReady
                ? 'Blink once to verify'
                : 'Starting camera…'}
        </h1>
        <p>
          {busy
            ? (faceStatus || 'Please wait…')
            : phase === 'signing'
              ? 'Device signature confirmed. Submitting attendance…'
              : 'Hold your phone at eye level and keep your face in the oval.'}
        </p>
      </div>

      {/* ── bottom verification card ── */}
      <section
        className="av-checkin-panel"
        role="region"
        aria-labelledby="av-checkin-title"
        {...dismissProps}
      >
        {/* drag handle */}
        <div className="av-panel-handle" aria-hidden="true" />

        {/* step rows */}
        <div className="av-step-row">
          <span className={`av-step-icon${cameraReady ? ' is-done' : ''}`} aria-hidden="true">
            {cameraReady ? <Icon name="check" size={14} /> : <span className="av-step-spinner" />}
          </span>
          <div>
            <strong>Device verified</strong>
            <small>{cameraReady ? 'This phone is linked to your account' : 'Starting secure camera check'}</small>
          </div>
        </div>

        <div className="av-step-row">
          <span
            className={`av-step-icon${
              beaconStatus.state === 'verified'
                ? ' is-done'
                : beaconStatus.state === 'verifying'
                  ? ' is-active'
                  : ''
            }`}
            aria-hidden="true"
          >
            {beaconStatus.state === 'verified'
              ? <Icon name="check" size={14} />
              : beaconStatus.state === 'verifying'
                ? <span className="av-step-spinner" />
                : <Icon name="bell" size={14} />}
          </span>
          <div>
            <strong>
              {isIos
                ? 'iPhone online check-in'
                : beaconStatus.state === 'verified'
                  ? `In ${beaconStatus.beaconName}`
                  : `Checking ${beaconStatus.beaconName}`}
            </strong>
            <small>
              {isIos
                ? 'Token issued after device-key verification'
                : beaconStatus.state === 'verified'
                  ? 'Class beacon found nearby'
                  : beaconStatus.state === 'verifying'
                    ? 'Verifying active session & room beacon…'
                    : 'Waiting for session beacon confirmation'}
            </small>
          </div>
          {beaconStatus.state === 'verified' && (
            <span className="av-beacon-bars" aria-hidden="true">
              <span style={{ height: 8 }} />
              <span style={{ height: 13 }} />
              <span style={{ height: 18 }} />
              <span style={{ height: 24, opacity: 0.4 }} />
            </span>
          )}
        </div>

        <div className="av-step-row">
          <span className={`av-step-icon${phase === 'signing' ? ' is-done' : busy ? ' is-active' : ''}`} aria-hidden="true">
            {phase === 'signing'
              ? <Icon name="check" size={14} />
              : busy
                ? <span className="av-step-spinner" />
                : null}
          </span>
          <div>
            <strong>{phase === 'signing' ? 'Face verified' : 'Face check'}</strong>
            <small>{faceStatus || (phase === 'signing' ? 'Blink confirmed' : 'Looking for a blink')}</small>
          </div>
        </div>

        {bleStatus && (
          <div className="av-ble-diag-wrap">
            <button
              type="button"
              className="av-ble-diag-toggle"
              aria-expanded={showBleDiag}
              onClick={() => setShowBleDiag((open) => !open)}
            >
              <span>BLE diagnostics ({bleStatus.pollStatus || bleStatus.stage})</span>
              <span>{showBleDiag ? 'Hide' : 'Details'}</span>
            </button>
            {showBleDiag && (
              <div className="av-ble-diag" role="status" aria-live="polite" data-testid="av-ble-diag">
                <div><span>Roll ID</span><strong className="av-tabular">{bleStatus.rollId ?? '--'}</strong></div>
                <div><span>Nonce</span><strong className="av-tabular">{bleStatus.sessionNonce || '--'}</strong></div>
                <div>
                  <span>BLE Advertiser</span>
                  <strong>
                    {bleStatus.error
                      ? `Failed: ${bleStatus.error}`
                      : bleStatus.started
                        ? 'Started'
                        : bleStatus.stage === 'starting_advertising'
                          ? 'Starting…'
                          : 'Pending'}
                  </strong>
                </div>
                <div><span>Status</span><strong>{bleStatus.pollStatus || bleStatus.stage}</strong></div>
              </div>
            )}
          </div>
        )}

        {error && <p className="av-error" role="alert">{error}</p>}

        {/* CTA button – single step now that signing is automatic */}
        <button
          className="av-checkin-cta"
          disabled={busy || !cameraReady}
          onClick={prepareCheckIn}
          data-testid="av-checkin-face-btn"
        >
          {busy ? (phase === 'signing' ? 'Broadcasting BLE…' : 'Scanning…') : error ? 'Retry' : 'Begin face check'}
        </button>

        <p className="av-checkin-manual">
          <Icon name="file" size={15} />
          Phone issue? Ask your faculty or Warden to mark you manually.
        </p>
      </section>
    </div>
  );
}

function DeviceEnrollment({ apiUrl, onComplete, onClose }) {
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const enrollmentAbortRef = useRef(null);
  const challengeRef = useRef(null);
  const referenceImageRef = useRef('');
  const blePublicKeyRef = useRef(undefined);
  const mountedRef = useRef(true);
  const [cameraStream, setCameraStream] = useState(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [faceConsent, setFaceConsent] = useState(false);
  const [phase, setPhase] = useState('camera');
  const [faceStatus, setFaceStatus] = useState('');
  const [error, setError] = useState('');
  const dismissProps = useDismissSheet(onClose);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      enrollmentAbortRef.current?.abort();
      stopMediaStream(streamRef.current);
      streamRef.current = null;
      referenceImageRef.current = '';
      challengeRef.current = null;
      blePublicKeyRef.current = undefined;
    };
  }, []);

  useEffect(() => {
    const videoEl = videoRef.current;
    if (!cameraStream || !videoEl) return undefined;
    let active = true;
    const attachPreview = async () => {
      try {
        videoEl.srcObject = cameraStream;
        await Promise.resolve(videoEl.play());
        if (!active || !mountedRef.current) return;
        setReady(true);
        setCameraStarting(false);
        setFaceStatus('Camera ready. Continue to the face and blink check.');
      } catch (playError) {
        if (!active || !mountedRef.current) return;
        stopMediaStream(cameraStream);
        if (streamRef.current === cameraStream) {
          streamRef.current = null;
        }
        if (videoEl.srcObject === cameraStream) {
          videoEl.srcObject = null;
        }
        setCameraStream(null);
        setReady(false);
        setCameraStarting(false);
        setError(formatCameraError(playError));
      }
    };
    void attachPreview();
    return () => {
      active = false;
      if (videoEl.srcObject === cameraStream) {
        videoEl.srcObject = null;
      }
    };
  }, [cameraStream]);

  const startCamera = async () => {
    if (!faceConsent || cameraStarting || ready) return;
    setCameraStarting(true);
    setError('');
    setReady(false);
    try {
      stopMediaStream(streamRef.current);
      streamRef.current = null;
      stopVideoElementStream(videoRef.current);
      setCameraStream(null);
      const stream = await acquireFrontCameraStream();
      if (!mountedRef.current) {
        stopMediaStream(stream);
        return;
      }
      streamRef.current = stream;
      setCameraStream(stream);
    } catch (cameraError) {
      stopMediaStream(streamRef.current);
      streamRef.current = null;
      if (mountedRef.current) {
        setCameraStream(null);
        setReady(false);
        setCameraStarting(false);
        setError(formatCameraError(cameraError));
      }
    }
  };

  const prepareDeviceKey = async () => {
    if (!ready || !videoRef.current || !faceConsent) return;
    const controller = new AbortController();
    enrollmentAbortRef.current = controller;
    setBusy(true);
    setError('');
    try {
      referenceImageRef.current = await captureAlignedFaceImage(videoRef.current, setFaceStatus, controller.signal);
      blePublicKeyRef.current = Capacitor.getPlatform() === 'android'
        ? await getBleKeyAgreementPublicKey()
        : undefined;
      setFaceStatus('Face check passed. Generating your device key…');
      // Generate ECDSA P-256 key pair silently (no passkey prompt)
      const alias = `vidyut-enroll-${Date.now()}`;
      const { keyId, publicKeySpkiB64 } = await enrollDeviceKey(alias);
      challengeRef.current = { alias, keyId, publicKeySpkiB64 };
      setPhase('confirm');
      setFaceStatus('Device key ready. Tap Bind This Phone to complete enrollment.');
    } catch (prepareError) {
      if (!controller.signal.aborted) {
        setError(extractErrorMessage(prepareError, 'Could not prepare device enrollment.'));
      }
    } finally {
      if (enrollmentAbortRef.current === controller) enrollmentAbortRef.current = null;
      setBusy(false);
    }
  };

  const completeEnrollment = async () => {
    if (!challengeRef.current || !referenceImageRef.current || busy) return;
    const controller = new AbortController();
    enrollmentAbortRef.current = controller;
    setBusy(true);
    setError('');
    let completed = false;
    try {
      setFaceStatus('Saving your secure device binding…');
      // Sign the enrollment sentinel so the server can verify key ownership.
      const enrollmentNonce = btoa(`enroll:${challengeRef.current.keyId}`);
      const signature = await signDeviceChallenge(challengeRef.current.alias, enrollmentNonce);
      const enrollment = await requestJson(apiUrl, '/device/enrollment/complete', {
        method: 'POST',
        body: JSON.stringify({
          challenge_id: challengeRef.current.keyId,
          credential: {
            id: challengeRef.current.alias,
            key_id: challengeRef.current.keyId,
            public_key_spki_b64: challengeRef.current.publicKeySpkiB64,
            signature,
            enrollment_nonce: enrollmentNonce,
            type: 'ecdsa-device-key'
          },
          reference_image_base64: referenceImageRef.current,
          ble_public_key: blePublicKeyRef.current
        }),
        signal: controller.signal,
        timeoutMs: 60000
      });
      if (enrollment.reverse_ble_enabled) await installBleHmacKey(enrollment);
      completed = true;
      onComplete();
    } catch (enrollError) {
      if (!controller.signal.aborted) {
        setError(extractErrorMessage(enrollError, 'Could not enroll this device.'));
      }
    } finally {
      if (completed) {
        referenceImageRef.current = '';
        challengeRef.current = null;
        blePublicKeyRef.current = undefined;
      }
      if (enrollmentAbortRef.current === controller) enrollmentAbortRef.current = null;
      setBusy(false);
    }
  };

  const handleRetry = () => {
    if (cameraStarting || busy) return;
    if (!ready) {
      void startCamera();
      return;
    }
    if (phase === 'confirm') {
      void completeEnrollment();
      return;
    }
    void prepareDeviceKey();
  };

  return (
    <div className="av-overlay">
      <section className="av-sheet" role="dialog" aria-modal="true" aria-labelledby="av-enroll-title" {...dismissProps}>
        <button className="av-close" onClick={onClose} aria-label="Close enrollment">×</button>
        <p className="av-kicker">STUDENT ONBOARDING-APPROVED ENROLLMENT</p>
        <h2 id="av-enroll-title">Bind This Phone</h2>
        <p>Use your own phone. This device will be bound using a hardware-backed cryptographic key stored securely on this phone. Your face reference is encrypted before it is stored for attendance checks.</p>
        <label className="av-enrollment-consent">
          <input type="checkbox" checked={faceConsent} onChange={(event) => setFaceConsent(event.target.checked)} />
          I consent to the camera blink check and encrypted face-reference enrollment for attendance.
        </label>
        {cameraStream && (
          <div className="av-camera">
            <video ref={videoRef} autoPlay playsInline muted data-testid="av-enroll-camera-video" />
          </div>
        )}
        {error && (
          <div className="av-error av-inline-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="av-secondary"
              disabled={cameraStarting || busy || (phase !== 'confirm' && !faceConsent)}
              onClick={handleRetry}
            >
              Retry
            </button>
          </div>
        )}
        {busy && <p className="av-footnote" role="status">{faceStatus}</p>}
        {!ready && <button className="av-primary" disabled={!faceConsent || cameraStarting} onClick={startCamera}>{cameraStarting ? 'Opening camera…' : 'Allow camera and continue'}</button>}
        {ready && phase === 'camera' && <button className="av-primary" disabled={busy || !faceConsent} onClick={prepareDeviceKey}>{busy ? 'Checking face…' : 'Check face and blink'}</button>}
        {phase === 'confirm' && <button className="av-primary" disabled={busy} onClick={completeEnrollment}>{busy ? 'Binding device…' : 'Bind This Phone'}</button>}
        <p className="av-footnote">Your device is bound using a secure cryptographic key generated on this phone. No passwords or external accounts are involved. The camera check is separate; this attendance flow sends an enrollment image over HTTPS and stores an encrypted face template on the campus server, not the photo.</p>
        <p className="av-footnote">Only one approved device is active. Ask Student Onboarding Staff to reset the lock when changing phones.</p>
      </section>
    </div>
  );
}

export function StudentEnrollmentWindowPrompt({ apiUrl, modules }) {
  const [windowInfo, setWindowInfo] = useState(null);
  const [unboundInfo, setUnboundInfo] = useState(null);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [error, setError] = useState('');
  // enrollOpen = true once the user clicks "Bind this device"; stays true until
  // the user explicitly closes (×) or enrollment completes, preventing premature
  // unmount even if windowInfo is wiped by a stale poll response.
  const [enrollOpen, setEnrollOpen] = useState(false);
  const shownWindowRef = useRef('');
  const lastDeviceLockedRef = useRef(null);
  const enrollOpenRef = useRef(false);  // readable inside poll closure without stale capture
  const [retry, setRetry] = useState(0);
  const attendanceEnabled = Boolean(modules?.class_attendance || modules?.hostel_attendance);

  // Keep the ref in sync so the poll closure can read it without a stale capture.
  useEffect(() => {
    enrollOpenRef.current = enrollOpen;
  }, [enrollOpen]);

  useEffect(() => {
    if (!attendanceEnabled) return undefined;
    let active = true;
    let inFlight = false;
    let activeController = null;
    const refresh = async () => {
      // ── Pause polling while the enrollment modal is open ──
      if (inFlight || !active || enrollOpenRef.current) return;
      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      try {
        const status = await requestJson(apiUrl, '/device/status', {
          signal: controller.signal,
          timeoutMs: STATUS_POLL_TIMEOUT_MS,
          retryOnTransient: true
        });
        if (!active || controller.signal.aborted) return;
        setError('');
        const deviceWasLocked = lastDeviceLockedRef.current;
        lastDeviceLockedRef.current = Boolean(status.device_locked);
        const campaignId = status.enrollment_campaign_id;
        const expiresAt = status.enrollment_window_expires_at;
        if (status.device_locked) {
          setWindowInfo(null);
          setUnboundInfo(null);
          setBannerDismissed(false);
          return;
        }
        setUnboundInfo((current) => {
          const next = { expiresAt: expiresAt || '', campaignId: campaignId || '' };
          if (next.expiresAt && !current?.expiresAt) {
            setBannerDismissed(false);
          }
          return next;
        });
        if (!campaignId || !expiresAt) {
          setWindowInfo(null);
          return;
        }
        const key = `${campaignId}:${expiresAt}`;
        if (shownWindowRef.current !== key || deviceWasLocked === true) {
          shownWindowRef.current = key;
          setWindowInfo({ campaignId, expiresAt });
        }
      } catch (statusError) {
        if (!active || controller.signal.aborted || statusError?.name === 'AbortError') return;
        // ── Never wipe unboundInfo on transient errors ──
        // Only surface the error message; leave unboundInfo/windowInfo untouched.
        if (!isTransientRequestError(statusError)) {
          setError(extractErrorMessage(statusError, 'Could not check the device enrollment window.'));
        }
      } finally {
        if (activeController === controller) activeController = null;
        inFlight = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 15000);
    return () => {
      active = false;
      window.clearInterval(timer);
      activeController?.abort();
    };
  }, [apiUrl, attendanceEnabled, retry]);

  // Open the modal – set both the data and the locked-open flag atomically.
  const openEnrollment = (info) => {
    setWindowInfo(info);
    setEnrollOpen(true);
  };

  // User explicitly closes (×) – release the lock.
  const handleClose = () => {
    setEnrollOpen(false);
    setWindowInfo(null);
  };

  // Enrollment completed successfully – release the lock and trigger re-poll.
  const handleComplete = () => {
    setEnrollOpen(false);
    setWindowInfo(null);
    setUnboundInfo(null);
    setRetry((value) => value + 1);
  };

  if (!attendanceEnabled) return null;

  // ── Lock modal mount state: keep DeviceEnrollment mounted while enrollOpen ──
  const showModal = enrollOpen || Boolean(windowInfo);

  return (
    <>
      {unboundInfo && !showModal && !bannerDismissed && (
        <div className="av-enrollment-banner" role="region" aria-label="Device enrollment prompt">
          <div className="av-enrollment-banner-copy">
            <strong>{unboundInfo.expiresAt ? 'Enrollment window is open' : 'Device not bound yet'}</strong>
            <small>
              {unboundInfo.expiresAt
                ? 'Complete face and device-key binding on this phone before the window closes.'
                : 'Ask Student Onboarding Staff for a 2-minute window, then bind this phone.'}
            </small>
          </div>
          <div className="av-enrollment-banner-actions">
            {unboundInfo.expiresAt && (
              <button
                type="button"
                className="av-primary"
                onClick={() => openEnrollment({ campaignId: unboundInfo.campaignId || 'manual', expiresAt: unboundInfo.expiresAt })}
              >
                Bind This Phone
              </button>
            )}
            <button
              type="button"
              className="av-enrollment-banner-dismiss"
              aria-label="Dismiss device notice"
              onClick={() => setBannerDismissed(true)}
            >
              ×
            </button>
          </div>
        </div>
      )}
      {error && !showModal && (
        <div className="av-error av-enrollment-prompt-error" role="alert">
          <span>Device enrollment status could not be refreshed: {error}</span>
          <button type="button" className="av-secondary" onClick={() => setRetry((value) => value + 1)}>Retry</button>
        </div>
      )}
      {showModal && (
        <DeviceEnrollment
          apiUrl={apiUrl}
          onClose={handleClose}
          onComplete={handleComplete}
        />
      )}
    </>
  );
}

function formatUpdatedAgo(updatedAtMs, nowMs) {
  if (!updatedAtMs) return 'Updated just now';
  const diffMinutes = Math.max(0, Math.floor((nowMs - updatedAtMs) / 60000));
  if (diffMinutes < 1) return 'Updated just now';
  if (diffMinutes === 1) return 'Updated 1 minute ago';
  return `Updated ${diffMinutes} minutes ago`;
}

function subjectAllowance(present, total) {
  const safeTotal = Number(total || 0);
  const safePresent = Number(present || 0);
  if (safeTotal <= 0) {
    return { safe: true, pct: 100, label: 'No classes yet' };
  }
  const pct = Math.round((safePresent / safeTotal) * 100);
  if (safePresent / safeTotal >= 0.75) {
    const canMiss = Math.max(0, Math.floor(safePresent / 0.75 - safeTotal));
    return { safe: true, pct, label: `Can miss ${canMiss}` };
  }
  const attendNext = Math.max(1, Math.ceil((0.75 * safeTotal - safePresent) / 0.25));
  return { safe: false, pct, label: `Attend next ${attendNext}` };
}

export function StudentAttendance({
  apiUrl,
  modules,
  user,
  onHome,
  showHeader = true,
  enrollmentRequested = false,
  onEnrollmentRequestHandled
}) {
  const uid = user?.user_id || 'me';
  const summaryKey = `att_v2_summary_${uid}`;
  const hostelKey = `att_v2_hostel_${uid}`;
  const sessionsKey = `att_v2_open_sessions_${uid}`;
  const deviceKey = `att_v2_device_status_${uid}`;
  const [tab, setTab] = useState(modules?.class_attendance ? 'class' : 'hostel');
  const [summary, setSummary] = useState(() => getCached(summaryKey) || []);
  const [hostel, setHostel] = useState(() => getCached(hostelKey) || null);
  const [openSessions, setOpenSessions] = useState(() => getCached(sessionsKey) || []);
  const [deviceStatus, setDeviceStatus] = useState(() => getCached(deviceKey) || null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [selected, setSelected] = useState(null);
  const [checkIn, setCheckIn] = useState(null);
  const [enrolling, setEnrolling] = useState(enrollmentRequested);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [offlineCached, setOfflineCached] = useState(false);
  const [reportDate, setReportDate] = useState(localDateString);

  const refreshInFlightRef = useRef(false);
  const refresh = useCallback(async ({ signal, skipIfInFlight = false, manualRetry = false } = {}) => {
    if (skipIfInFlight && refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    const hasCached = Boolean(
      getCached(summaryKey)
      || getCached(hostelKey)
      || getCached(sessionsKey)
      || getCached(deviceKey)
    );
    try {
      const reqOpts = {
        signal,
        timeoutMs: STATUS_POLL_TIMEOUT_MS,
        retryOnTransient: true,
        suppressNetworkErrorBanner: !manualRetry || hasCached,
      };
      const requests = [];
      if (modules?.class_attendance) {
        requests.push(requestJson(apiUrl, '/student/class-summary', reqOpts).then((data) => {
          setSummary(data);
          setCached(summaryKey, data);
        }));
      }
      if (modules?.hostel_attendance) {
        requests.push(requestJson(apiUrl, '/student/hostel-history', reqOpts).then((data) => {
          setHostel(data);
          setCached(hostelKey, data);
        }));
      }
      if (modules?.class_attendance || modules?.hostel_attendance) {
        requests.push(requestJson(apiUrl, '/device/status', reqOpts).then((data) => {
          setDeviceStatus(data);
          setCached(deviceKey, data);
        }));
      }
      if (modules?.class_attendance || modules?.hostel_attendance) {
        requests.push(requestJson(apiUrl, '/student/open-sessions', reqOpts).then((data) => {
          setOpenSessions(data);
          setCached(sessionsKey, data);
        }));
      }
      await Promise.all(requests);
      if (signal?.aborted) return;
      setLastUpdatedAt(Date.now());
      setOfflineCached(false);
      setError('');
    } catch (loadError) {
      if (loadError?.name === 'AbortError' || signal?.aborted) return;
      if (hasCached) {
        setOfflineCached(true);
        setError('');
      } else {
        setError(extractErrorMessage(loadError, 'Could not load attendance.'));
      }
    } finally {
      refreshInFlightRef.current = false;
    }
  }, [apiUrl, deviceKey, hostelKey, modules?.class_attendance, modules?.hostel_attendance, sessionsKey, summaryKey]);

  useEffect(() => {
    let active = true;
    let activeController = null;
    const poll = (skipIfInFlight) => {
      if (!active || (skipIfInFlight && refreshInFlightRef.current)) return;
      const controller = new AbortController();
      activeController = controller;
      void refresh({ signal: controller.signal, skipIfInFlight }).finally(() => {
        if (activeController === controller) activeController = null;
      });
    };
    poll(false);
    const timer = window.setInterval(() => {
      if (!document.hidden) poll(true);
    }, 15000);
    return () => {
      active = false;
      window.clearInterval(timer);
      activeController?.abort();
    };
  }, [refresh]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (enrollmentRequested) onEnrollmentRequestHandled?.();
  }, [enrollmentRequested, onEnrollmentRequestHandled]);

  const availableTabs = [
    ...(modules?.class_attendance ? [{ id: 'class', label: 'Class Attendance' }] : []),
    ...(modules?.hostel_attendance ? [{ id: 'hostel', label: 'Hostel Attendance' }] : [])
  ];
  const enrollmentSeconds = deviceStatus?.enrollment_window_expires_at
    ? Math.max(0, Math.ceil((new Date(deviceStatus.enrollment_window_expires_at).getTime() - now) / 1000))
    : 0;
  const activeSessions = openSessions.filter((session) => session.scope === (tab === 'class' ? 'CLASS' : 'HOSTEL'));
  const downloadPersonalReport = async (event) => {
    event.preventDefault();
    setError('');
    try {
      await downloadPdf(
        apiUrl,
        `/student/daily-report.pdf?date=${encodeURIComponent(reportDate)}`,
        `${reportDate}-personal-attendance.pdf`
      );
    } catch (downloadError) {
      setError(extractErrorMessage(downloadError));
    }
  };

  const totalPresent = summary.reduce((sum, item) => sum + Number(item.present_count || 0), 0);
  const totalHeld = summary.reduce((sum, item) => sum + Number(item.total_sessions || 0), 0);
  const overallPct = totalHeld ? Math.round((totalPresent / totalHeld) * 100) : 0;
  const subjectsWithSessions = summary.filter((item) => Number(item.total_sessions || 0) > 0);
  const safeSubjectsCount = summary.filter((item) => subjectAllowance(item.present_count, item.total_sessions).safe).length;
  const attentionCount = subjectsWithSessions.filter((item) => !subjectAllowance(item.present_count, item.total_sessions).safe).length;

  const heroR = 46;
  const heroC = 2 * Math.PI * heroR;
  const heroDashOffset = heroC * (1 - Math.max(0, Math.min(100, overallPct)) / 100);

  return (
    <div className="av-root av-student-overview">
      {showHeader && (
        <header className="av-st-header">
          <div className="av-st-header-left">
            {onHome && (
              <button type="button" className="av-st-back-btn" onClick={onHome} aria-label="Go back">
                <ArrowLeft size={20} strokeWidth={1.75} />
              </button>
            )}
            <div>
              <p className="av-st-kicker">
                {user?.year ? `Year ${user.year}` : 'Semester'}
                {user?.department ? ` · ${user.department}` : ''}
              </p>
              <h1 aria-label="Your attendance">Attendance</h1>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            {offlineCached && <span className="ptm-cache-badge">Offline / cached</span>}
            <span className="av-min-pill">College minimum 75%</span>
          </div>
        </header>
      )}

      {availableTabs.length > 1 && (
        <nav className="av-tabs av-st-tabs" aria-label="Attendance sections">
          {availableTabs.map((item) => (
            <button key={item.id} className={tab === item.id ? 'is-active' : ''} onClick={() => setTab(item.id)}>
              {item.label}
            </button>
          ))}
        </nav>
      )}
      {error && (
        <div className="av-error av-inline-error" role="alert">
          <span>{error}</span>
          <button type="button" className="av-secondary" onClick={() => void refresh()}>Retry</button>
        </div>
      )}
      {message && <button className="av-message" onClick={() => setMessage('')}>{message} ×</button>}

      {tab === 'class' ? (
        <>
          {activeSessions.map((session) => (
            <div className="av-live-banner" key={session.id}>
              <span><i /> Live class · {session.course_code}{session.class_group ? ` · ${session.class_group}` : ''}{session.faculty_name ? ` · ${session.faculty_name}` : ''}</span>
              <button onClick={() => setCheckIn(session)}>Mark Present</button>
            </div>
          ))}

          {/* Dark Navy Hero Ring Card */}
          <section className="av-st-hero-card" aria-label="Overall class attendance">
            <div className="av-st-ring-box">
              <svg className="av-st-ring-svg" viewBox="0 0 120 120" aria-hidden="true">
                <circle
                  cx="60" cy="60" r={heroR}
                  fill="none"
                  stroke="#1E293B"
                  strokeWidth="9"
                />
                <circle
                  cx="60" cy="60" r={heroR}
                  fill="none"
                  stroke={overallPct >= 75 || !totalHeld ? '#34D399' : '#F59E0B'}
                  strokeWidth="9"
                  strokeLinecap="round"
                  strokeDasharray={heroC}
                  strokeDashoffset={heroDashOffset}
                  transform="rotate(-90 60 60)"
                />
                {/* 75% threshold tick marker at 9 o'clock (270deg from top) */}
                <line
                  x1="6" y1="60" x2="22" y2="60"
                  stroke="#FB923C"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
              </svg>
              <div className="av-st-ring-center">
                <strong className="av-tabular">{totalHeld ? `${overallPct}%` : '—'}</strong>
                <span>overall</span>
              </div>
            </div>
            <div className="av-st-hero-copy">
              <h2>
                {summary.length
                  ? `Safe in ${safeSubjectsCount} of ${summary.length} subject${summary.length === 1 ? '' : 's'}`
                  : activeSessions.length > 0
                    ? 'Live class in progress'
                    : 'No attendance sessions yet'}
              </h2>
              {attentionCount > 0 && (
                <span className="av-st-warn-pill">
                  <><AlertTriangle size={13} strokeWidth={1.75} /> {attentionCount} needs attention</>
                </span>
              )}
              <p>{formatUpdatedAgo(lastUpdatedAt, now)}</p>
            </div>
          </section>

          {/* By subject list */}
          <div className="av-st-section-head">
            <h2>By subject</h2>
            <span>Classes attended / held</span>
          </div>

          <div className="av-st-subject-list">
            {summary.map((course) => {
              const info = subjectAllowance(course.present_count, course.total_sessions);
              const miniR = 16;
              const miniC = 2 * Math.PI * miniR;
              const miniOffset = miniC * (1 - Math.max(0, Math.min(100, info.pct)) / 100);
              return (
                <button
                  type="button"
                  className={`av-st-subject-card${info.safe ? '' : ' is-alert'}`}
                  key={course.summary_id || course.course_id}
                  onClick={() => setSelected(course)}
                >
                  <svg className="av-st-mini-ring" viewBox="0 0 42 42" aria-hidden="true">
                    <circle cx="21" cy="21" r={miniR} fill="none" stroke="#E2E8F0" strokeWidth="4" />
                    <circle
                      cx="21" cy="21" r={miniR}
                      fill="none"
                      stroke={info.safe ? '#047857' : '#B45309'}
                      strokeWidth="4"
                      strokeLinecap="round"
                      strokeDasharray={miniC}
                      strokeDashoffset={miniOffset}
                      transform="rotate(-90 21 21)"
                    />
                  </svg>
                  <div className="av-st-subject-copy">
                    <strong>{course.course_title || course.course_code}</strong>
                    <small className="av-tabular">
                      {course.present_count} / {course.total_sessions}
                    </small>
                  </div>
                  <span className={`av-st-allowance-pill${info.safe ? ' is-safe' : ' is-warn'}`}>
                    {info.label}
                  </span>
                </button>
              );
            })}
            {!summary.length && (
              <p className="av-empty">Your profile-based class attendance will appear here once your division has an attendance session.</p>
            )}
          </div>
        </>
      ) : (
        <>
          {activeSessions.map((session) => (
            <div className="av-live-banner" key={session.id}>
              <span><i /> Live wing check-in · {session.wing_name}</span>
              <button onClick={() => setCheckIn(session)}>Mark Present</button>
            </div>
          ))}
          <div className="av-panel av-hostel-summary">
            <div><span className="av-kicker">ASSIGNED WING</span><strong>{hostel?.wing_name || 'Not assigned'}</strong></div>
            <div><span className="av-kicker">ROOM</span><strong className="av-tabular">{hostel?.room_no || '--'}</strong></div>
            <div><span className="av-kicker">THIS MONTH</span><strong className="av-tabular">{hostel?.monthly_percentage || 0}%</strong></div>
            {deviceStatus?.device_locked
              ? <span className="av-device-state is-good">Device approved</span>
              : <span className="av-device-state">Device not enrolled</span>}
          </div>
          {!deviceStatus?.device_locked && enrollmentSeconds > 0 && (
            <button className="av-primary av-enroll-button" onClick={() => setEnrolling(true)}>Complete approved device enrollment</button>
          )}
          <section className="av-panel">
            <h2>Nightly roll call</h2>
            <AttendanceRows rows={hostel?.records || []} />
          </section>
        </>
      )}

      <section className="av-panel av-st-report-panel">
        <div className="av-row-between">
          <div><h2>Daily personal report</h2><p className="av-subtitle">Download only your own attendance for a selected day.</p></div>
          <form className="av-inline-form" onSubmit={downloadPersonalReport}>
            <label>Date<input type="date" required value={reportDate} onChange={(event) => setReportDate(event.target.value)} /></label>
            <button className="av-secondary">Download PDF</button>
          </form>
        </div>
      </section>

      {selected && (
        <AttendanceHistorySheet course={selected} onClose={() => setSelected(null)} />
      )}
      {checkIn && <AttendanceCheckIn apiUrl={apiUrl} session={checkIn} user={user} onClose={() => setCheckIn(null)} onDone={(result) => {
        setCheckIn(null);
        setMessage(result?.iosBleAdvertised
          ? 'iPhone BLE proof broadcast for 5 seconds; attendance is recorded when the ESP32 uploads its batch.'
          : 'Android BLE proof broadcast for 5 seconds; attendance is recorded when the ESP32 uploads its batch.');
        void refresh();
      }} />}
      {enrolling && <DeviceEnrollment apiUrl={apiUrl} onClose={() => setEnrolling(false)} onComplete={() => { setEnrolling(false); setMessage('This device is now approved.'); void refresh(); }} />}
    </div>
  );
}

function AttendanceRows({ rows }) {
  if (!rows.length) return <p className="av-empty">No attendance records yet.</p>;
  return (
    <div className="av-history-list">
      {rows.map((row) => (
        <div className="av-history-row" key={row.session_id || row.date}>
          <span className="av-tabular">{new Date(row.date).toLocaleString()}</span>
          <span className={`av-status ${row.status === 'PRESENT' ? 'is-good' : 'is-absent'}`}>{row.status}</span>
          <small>{row.marked_at ? `Checked in ${new Date(row.marked_at).toLocaleTimeString()}` : row.method || 'No check-in'}</small>
        </div>
      ))}
    </div>
  );
}

function AttendanceHistorySheet({ course, onClose }) {
  const dismissProps = useDismissSheet(onClose);
  return (
    <div className="av-overlay" onClick={onClose}>
      <section className="av-sheet av-history-sheet" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()} {...dismissProps}>
        <button className="av-close" onClick={onClose} aria-label="Close history">×</button>
        <p className="av-kicker">{course.course_code} · {course.faculty_name}</p>
        <h2>{course.course_title}</h2>
        <AttendanceRows rows={course.sessions || []} />
      </section>
    </div>
  );
}

function applyOptimisticOverride(sessionsList, sessionId, studentId, nextStatus) {
  return (sessionsList || []).map((sessionItem) => {
    if (sessionItem.id !== sessionId) return sessionItem;
    const updatedStudents = (sessionItem.students || []).map((student) => (
      student.student_id === studentId
        ? { ...student, status: nextStatus, method: 'MANUAL_OVERRIDE' }
        : student
    ));
    const presentCount = updatedStudents.filter((student) => student.status === 'PRESENT').length;
    return {
      ...sessionItem,
      students: updatedStudents,
      present_count: presentCount,
    };
  });
}

function applyOptimisticSessionClose(sessionsList, sessionId) {
  return (sessionsList || []).filter((sessionItem) => sessionItem.id !== sessionId);
}

function AttendanceShell({ title, tabs, tab, setTab, children, error, message, setMessage, bottomTabs = false, onHome, onRetry }) {
  return (
    <div className="av-root mx-auto grid w-full max-w-2xl gap-4 px-4">
      <header className="av-heading">
        <span className="av-brand-mark">VO</span>
        <div><p className="av-kicker">VIDYUT OS</p><h1>{title}</h1></div>
        {onHome && <button type="button" className="av-home-button" onClick={onHome}>← Home</button>}
      </header>
      {tabs.length > 1 && <nav className={`av-tabs ${bottomTabs ? 'av-bottom-tabs' : ''}`} aria-label="Attendance sections">{tabs.map((item) => <button key={item.id} className={tab === item.id ? 'is-active' : ''} onClick={() => setTab(item.id)}>{item.label}</button>)}</nav>}
      {error && (
        <div className="av-error av-inline-error" role="alert">
          <span>{error}</span>
          {typeof onRetry === 'function' && (
            <button type="button" className="av-secondary" onClick={() => void onRetry()}>Retry</button>
          )}
        </div>
      )}
      {message && <button className="av-message" onClick={() => setMessage('')}>{message} ×</button>}
      {children}
    </div>
  );
}

function BeaconManager({ apiUrl, scope, refreshTrigger = 0 }) {
  const [beacons, setBeacons] = useState([]);
  const [hostels, setHostels] = useState([]);
  const [form, setForm] = useState({ name: '', hostel_block: '', wing_name: '', min_rssi: -78 });
  const [provisioning, setProvisioning] = useState(null);
  const [editingBeaconId, setEditingBeaconId] = useState('');
  const [editingBeaconName, setEditingBeaconName] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => setBeacons(await requestJson(apiUrl, `/beacons?scope=${scope}`)), [apiUrl, scope]);
  useEffect(() => { void load().catch((loadError) => setError(extractErrorMessage(loadError))); }, [load, refreshTrigger]);
  useEffect(() => {
    if (scope !== 'HOSTEL') return undefined;
    let active = true;
    apiFetch(`${apiUrl}/api/hostels/config`)
      .then(async (response) => {
        const data = await response.json().catch(() => []);
        if (!response.ok) throw new Error(extractErrorMessage(data, 'Could not load hostel wings.'));
        if (active) {
          setHostels(data);
          setForm((current) => ({
            ...current,
            hostel_block: current.hostel_block || data[0]?.name || '',
            wing_name: current.wing_name || data[0]?.wings?.[0] || ''
          }));
        }
      })
      .catch((loadError) => { if (active) setError(extractErrorMessage(loadError)); });
    return () => { active = false; };
  }, [apiUrl, scope]);
  const save = async (event) => {
    event.preventDefault();
    setError('');
    setProvisioning(null);
    try {
      const created = await requestJson(apiUrl, '/beacons', {
        method: 'POST',
        body: JSON.stringify({ ...form, scope, min_rssi: Number(form.min_rssi) })
      });
      setProvisioning(created);
      setForm((current) => ({ ...current, name: '', min_rssi: -78 }));
      await load();
    } catch (saveError) { setError(extractErrorMessage(saveError)); }
  };
  const updateRssi = async (beacon, value) => {
    try {
      await requestJson(apiUrl, `/beacons/${encodeURIComponent(beacon.id)}`, { method: 'PATCH', body: JSON.stringify({ ...beacon, min_rssi: Number(value) }) });
      await load();
    } catch (updateError) { setError(extractErrorMessage(updateError)); }
  };
  const toggle = async (beacon) => {
    try { await requestJson(apiUrl, `/beacons/${encodeURIComponent(beacon.id)}/toggle`, { method: 'POST' }); await load(); }
    catch (toggleError) { setError(extractErrorMessage(toggleError)); }
  };
  const rotateKey = async (beacon) => {
    setError('');
    setProvisioning(null);
    try {
      const result = await requestJson(apiUrl, `/beacons/${encodeURIComponent(beacon.id)}/provision`, { method: 'POST' });
      setProvisioning({ ...beacon, ...result });
      await load();
    } catch (provisionError) { setError(extractErrorMessage(provisionError)); }
  };
  const renameBeacon = async (beacon) => {
    const name = editingBeaconName.trim();
    if (!name) {
      setError('Beacon display name is required.');
      return;
    }
    setError('');
    try {
      await requestJson(apiUrl, `/beacons/${encodeURIComponent(beacon.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ ...beacon, name })
      });
      setEditingBeaconId('');
      setEditingBeaconName('');
      await load();
    } catch (renameError) {
      setError(extractErrorMessage(renameError));
    }
  };
  const selectedHostel = hostels.find((hostel) => hostel.name === form.hostel_block);
  const updateHostel = (hostelName) => {
    const hostel = hostels.find((item) => item.name === hostelName);
    setForm((current) => ({
      ...current,
      hostel_block: hostelName,
      wing_name: hostel?.wings?.[0] || ''
    }));
  };
  return (
    <section className="av-panel">
      <h2>{scope === 'CLASS' ? 'Room Beacons' : 'Hostel Beacons'}</h2>
      <p className="av-subtitle">Beacon names are display labels in Vidyut OS. Use the unified ESP32 Flash &amp; Provisioning panel below to provision hardware over USB in a single step.</p>
      {error && (
        <div className="av-error av-inline-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="av-secondary"
            onClick={() => {
              setError('');
              void load().catch((loadError) => setError(extractErrorMessage(loadError)));
            }}
          >Retry</button>
        </div>
      )}
      <form className="av-form-grid" onSubmit={save}>
        <label>Display name<input required maxLength="100" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder={scope === 'CLASS' ? 'Room-101' : 'Gajjar · Wing A beacon 1'} /></label>
        {scope === 'HOSTEL' && <>
          <label>Hostel<select required value={form.hostel_block} onChange={(event) => updateHostel(event.target.value)}><option value="">Choose a hostel</option>{hostels.map((hostel) => <option key={hostel.hostel_id} value={hostel.name}>{hostel.name}</option>)}</select></label>
          <label>Wing<select required value={form.wing_name} onChange={(event) => setForm({ ...form, wing_name: event.target.value })}><option value="">Choose a wing</option>{(selectedHostel?.wings || []).map((wing) => <option key={wing} value={wing}>{wing}</option>)}</select></label>
        </>}
        <label>Minimum RSSI <b className="av-tabular">{form.min_rssi} dBm</b><input type="range" min="-85" max="-65" value={form.min_rssi} onChange={(event) => setForm({ ...form, min_rssi: event.target.value })} /></label>
        <button className="av-primary" disabled={scope === 'HOSTEL' && !form.wing_name}>Register room record</button>
      </form>
      {provisioning?.provisioning_secret && (
        <div className="av-credentials" role="status">
          <strong>One-time ESP32 provisioning values</strong>
          <p>Vidyut OS stores only an encrypted copy. Use &ldquo;Provision ESP32 via USB&rdquo; in the unified panel below to push room credentials and tenant key to the board.</p>
          <div className="av-list-row"><span>Beacon code</span><code>{provisioning.beacon_code}</code></div>
          <div className="av-list-row"><span>Signing secret</span><code className="av-temp-password">{provisioning.provisioning_secret}</code></div>
        </div>
      )}
      <div className="av-list">
        {beacons.map((beacon) => (
          <div className="av-list-row" key={beacon.id}>
            <div>
              {editingBeaconId === beacon.id
                ? <form className="av-inline-form" onSubmit={(event) => { event.preventDefault(); void renameBeacon(beacon); }}><label>Display name<input required maxLength="100" value={editingBeaconName} onChange={(event) => setEditingBeaconName(event.target.value)} /></label><button className="av-secondary">Save name</button></form>
                : <><strong>{beacon.name}</strong><small>{beacon.scope === 'HOSTEL' ? `${beacon.hostel_block} · ${beacon.wing_name} · ` : ''}Beacon code {beacon.beacon_code || 'not provisioned'} · {beacon.is_active ? 'Active' : 'Inactive'}</small></>}
            </div>
            <label className="av-rssi-slider">Min {beacon.min_rssi} dBm<input type="range" min="-85" max="-65" value={beacon.min_rssi} onChange={(event) => updateRssi(beacon, event.target.value)} /></label>
            {!beacon.is_provisioned && <span className="av-status is-absent">Provisioning required</span>}
            <button type="button" className="av-secondary" onClick={() => { setEditingBeaconId(editingBeaconId === beacon.id ? '' : beacon.id); setEditingBeaconName(beacon.name); }}>Rename</button>
            <button type="button" className="av-secondary" onClick={() => rotateKey(beacon)}>{beacon.is_provisioned ? 'Rotate key' : 'Generate code'}</button>
            <button type="button" className="av-secondary" onClick={() => toggle(beacon)}>{beacon.is_active ? 'Deactivate' : 'Activate'}</button>
          </div>
        ))}
        {!beacons.length && <p className="av-empty">No beacons configured for this scope.</p>}
      </div>
    </section>
  );
}

function BeaconManagerPortal({ apiUrl, modules }) {
  const [beaconRefreshKey, setBeaconRefreshKey] = useState(0);
  const scopes = [
    ...(modules?.class_attendance ? ['CLASS'] : []),
    ...(modules?.hostel_attendance ? ['HOSTEL'] : [])
  ];
  return (
    <div className="av-root">
      <header className="av-heading">
        <span className="av-brand-mark">VO</span>
        <div><p className="av-kicker">VIDYUT OS</p><h1>Beacon management</h1></div>
      </header>
      {!scopes.length && <p className="av-empty">Beacon attendance modules are not enabled for this college.</p>}
      {scopes.map((scope) => <BeaconManager key={scope} apiUrl={apiUrl} scope={scope} refreshTrigger={beaconRefreshKey} />)}
      <BeaconProvisioningPanel apiUrl={apiUrl} onRegistered={() => setBeaconRefreshKey((k) => k + 1)} />
    </div>
  );
}

function classGroupKey(group) {
  return JSON.stringify([group.department, group.year, group.division]);
}

function classGroupLabel(group) {
  return `${group.department} · Year ${group.year} · Division ${group.division}`;
}

function makeOfflineSessionHex() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function FacultyAttendance({ apiUrl, user, onSelectionChange }) {
  const queryClient = useQueryClient();
  const facultyBootstrapQueryKey = useMemo(
    () => ['faculty', 'attendance-bootstrap', user?.user_id || 'faculty', apiUrl],
    [apiUrl, user?.user_id],
  );
  const cachedBootstrap = queryClient.getQueryData(facultyBootstrapQueryKey);
  const [tab, setTab] = useState('session');
  const [courses, setCourses] = useState(() => cachedBootstrap?.courses || getCached('att_v2_fac_courses') || []);
  const [beacons, setBeacons] = useState(() => cachedBootstrap?.beacons || getCached('att_v2_fac_beacons') || []);
  const [classGroups, setClassGroups] = useState(() => cachedBootstrap?.classGroups || getCached('att_v2_fac_groups') || []);
  const [sessions, setSessions] = useState(() => cachedBootstrap?.sessions || getCached('att_v2_fac_sessions') || []);
  const [courseForm, setCourseForm] = useState({ code: '', title: '' });
  const [activeCourse, setActiveCourse] = useState('');
  const [activeGroup, setActiveGroup] = useState('');
  const [classSearch, setClassSearch] = useState('');
  const [selectedBeaconIds, setSelectedBeaconIds] = useState([]);
  const [duration, setDuration] = useState('manual');
  const [starting, setStarting] = useState(false);
  const [isOnline, setIsOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
  const [forceOffline, setForceOffline] = useState(false);
  const [offlineBleSession, setOfflineBleSession] = useState(null);
  const [offloadingBle, setOffloadingBle] = useState(false);
  const [cachedTicket, setCachedTicket] = useState(() => readSwrCache(FACULTY_TICKET_CACHE_KEY, { maxAgeMs: 86400000 })?.data || null);
  const [loading, setLoading] = useState(() => !cachedBootstrap);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const checkHealth = useCallback(async () => {
    const result = await probeServerHealth(apiUrl, 2500);
    setIsOnline(result.online);
    return result.online;
  }, [apiUrl]);

  useEffect(() => {
    void checkHealth();
    const timer = window.setInterval(() => {
      if (!document.hidden) void checkHealth();
    }, 15000);
    const onOnline = () => void checkHealth();
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [checkHealth]);

  const reloadInFlightRef = useRef(false);
  const reload = useCallback(async ({ signal, skipIfInFlight = false } = {}) => {
    if (skipIfInFlight && reloadInFlightRef.current) return;
    reloadInFlightRef.current = true;
    if (!skipIfInFlight && mountedRef.current) {
      setLoading(true);
    }
    try {
      const reqOpts = {
        signal,
        timeoutMs: STATUS_POLL_TIMEOUT_MS,
        retryOnTransient: true,
        suppressNetworkErrorBanner: true,
      };
      const endpoints = [
        { key: 'courses', label: 'courses', path: '/courses' },
        { key: 'beacons', label: 'classrooms', path: '/beacons?scope=CLASS' },
        { key: 'sessions', label: 'active sessions', path: '/sessions?scope=CLASS' },
        { key: 'classGroups', label: 'class sections', path: '/directory/class-groups' },
      ];
      const settled = await Promise.allSettled(
        endpoints.map((endpoint) => requestJson(apiUrl, endpoint.path, reqOpts)),
      );
      if (signal?.aborted || !mountedRef.current) return;
      let succeededCount = 0;
      const endpointFailures = [];
      const nextData = {};
      settled.forEach((outcome, index) => {
        const endpoint = endpoints[index];
        if (outcome.status === 'fulfilled') {
          succeededCount += 1;
          nextData[endpoint.key] = Array.isArray(outcome.value) ? outcome.value : [];
        } else {
          const reason = outcome.reason;
          if (reason?.name === 'AbortError' && signal?.aborted) {
            throw reason;
          }
          endpointFailures.push(`${endpoint.label}: ${extractErrorMessage(reason, 'Request failed.')}`);
        }
      });

      if ('courses' in nextData) {
        const courseList = nextData.courses;
        setCourses(courseList);
        setCached('att_v2_fac_courses', courseList);
        setActiveCourse((current) => current && courseList.some((course) => course.id === current) ? current : '');
      }
      if ('beacons' in nextData) {
        const beaconList = nextData.beacons;
        setBeacons(beaconList);
        setCached('att_v2_fac_beacons', beaconList);
        setSelectedBeaconIds((current) => {
          const activeIds = beaconList.filter((beacon) => beacon.is_active && beacon.is_provisioned).map((beacon) => beacon.id);
          const retained = current.filter((id) => activeIds.includes(id));
          return retained.length ? retained : activeIds.slice(0, 1);
        });
      }
      if ('sessions' in nextData) {
        const liveSessions = nextData.sessions;
        setSessions(liveSessions);
        setCached('att_v2_fac_sessions', liveSessions);
      }
      if ('classGroups' in nextData) {
        const groupList = nextData.classGroups;
        setClassGroups(groupList);
        setCached('att_v2_fac_groups', groupList);
        setActiveGroup((current) => current && groupList.some((group) => classGroupKey(group) === current)
          ? current
          : groupList[0] ? classGroupKey(groupList[0]) : '');
      }
      if (succeededCount > 0) {
        const existingCache = queryClient.getQueryData(facultyBootstrapQueryKey) || {};
        queryClient.setQueryData(facultyBootstrapQueryKey, {
          ...existingCache,
          ...nextData,
        });
      }
      if (endpointFailures.length > 0) {
        setError(`Could not load ${endpointFailures.join(' · ')}`);
      } else {
        setError('');
      }
    } finally {
      reloadInFlightRef.current = false;
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [apiUrl, facultyBootstrapQueryKey, queryClient]);
  useEffect(() => {
    let active = true;
    let activeController = null;
    const poll = (skipIfInFlight) => {
      if (!active || (skipIfInFlight && reloadInFlightRef.current)) return;
      const controller = new AbortController();
      activeController = controller;
      void reload({ signal: controller.signal, skipIfInFlight })
        .catch((loadError) => {
          if (!active || controller.signal.aborted || loadError?.name === 'AbortError') return;
          setError(extractErrorMessage(loadError));
        })
        .finally(() => {
          if (activeController === controller) activeController = null;
        });
    };
    poll(false);
    const timer = window.setInterval(() => {
      if (!document.hidden) poll(true);
    }, 15000);
    return () => {
      active = false;
      window.clearInterval(timer);
      activeController?.abort();
    };
  }, [reload]);

  const syncNearbyBeaconClockBestEffort = useCallback(async (roomNames = []) => {
    try {
      const scanResult = await scanClassroomBeacons({ durationMs: 1800 });
      const candidates = scanResult?.beacons || [];
      const epochSec = Math.floor(Date.now() / 1000);
      const targets = candidates.filter((beacon) => {
        if (!beacon || beacon.simulated) return false;
        if (!roomNames.length) return beacon.timeSynced === false;
        return beacon.timeSynced === false || roomNames.some((name) => name && beacon.room_id?.toLowerCase() === name.toLowerCase());
      });
      await Promise.allSettled(
        targets.map((beacon) => syncBeaconClock({ deviceAddress: beacon.deviceAddress, epochSec })),
      );
    } catch {
      // Background clock sync is best-effort during online start
    }
  }, []);

  const executeOfflineBleStart = useCallback(async (selectedRoomName, resolvedCourseCode, resolvedSection) => {
    const ticket = cachedTicket || readSwrCache(FACULTY_TICKET_CACHE_KEY, { maxAgeMs: 86400000 })?.data;
    if (!ticket?.faculty_hmac_ticket || Number(ticket.expires_at) <= Math.floor(Date.now() / 1000)) {
      throw new Error('Offline BLE mode requires an unexpired cached faculty ticket. Connect once to refresh your ticket.');
    }
    setCachedTicket(ticket);
    const scanResult = await scanClassroomBeacons({ durationMs: 2500 });
    const nearby = scanResult?.beacons || [];
    const targetBeacon = nearby.find((beacon) => (
      selectedRoomName && beacon.room_id?.toLowerCase() === selectedRoomName.toLowerCase()
    )) || nearby[0];
    if (!targetBeacon) {
      throw new Error('No nearby ESP32 classroom beacon was detected over Bluetooth.');
    }
    if (isRealRssi(targetBeacon.rssi) && targetBeacon.rssi < -68) {
      throw new Error(`Beacon signal is too weak (${targetBeacon.rssi} dBm). Move closer to ${targetBeacon.room_id}.`);
    }
    const facultyId = String(user?.user_id || ticket.faculty_id || '').toUpperCase();
    const sessionId = makeOfflineSessionHex();
    await startClassroomSession({
      deviceAddress: targetBeacon.deviceAddress,
      sessionId,
      facultyId,
      courseCode: resolvedCourseCode,
      expiresAt: Number(ticket.expires_at),
      facultyTicket: ticket.faculty_hmac_ticket,
      minRssi: -68,
    });
    const nextBleSession = {
      sessionId,
      roomId: targetBeacon.room_id || selectedRoomName || 'Classroom',
      courseCode: resolvedCourseCode,
      section: resolvedSection,
      startedAt: Date.now(),
      deviceAddress: targetBeacon.deviceAddress,
      simulated: Boolean(targetBeacon.simulated),
      state: 'ACTIVE',
      rssi: targetBeacon.rssi,
    };
    setOfflineBleSession(nextBleSession);
    setMessage(`Offline BLE attendance started on ${nextBleSession.roomId} (ACTIVE).`);
    return nextBleSession;
  }, [cachedTicket, user?.user_id]);

  const offloadOfflineBleSession = async () => {
    if (!offlineBleSession || offloadingBle) return;
    const ticket = cachedTicket || readSwrCache(FACULTY_TICKET_CACHE_KEY, { maxAgeMs: 86400000 })?.data;
    if (!ticket?.faculty_hmac_ticket) {
      setError('The cached faculty ticket is missing; the beacon dump has not been acknowledged.');
      return;
    }
    setOffloadingBle(true);
    setError('');
    try {
      const facultyId = String(user?.user_id || ticket.faculty_id || '').toUpperCase();
      const dump = await endAndDumpClassroomSession({
        deviceAddress: offlineBleSession.deviceAddress,
        sessionId: offlineBleSession.sessionId,
        facultyId,
        expiresAt: Number(ticket.expires_at),
        facultyTicket: ticket.faculty_hmac_ticket,
        minRssi: -68,
      });
      const batch = {
        session_id: offlineBleSession.sessionId,
        room_id: offlineBleSession.roomId,
        course_code: offlineBleSession.courseCode,
        section: offlineBleSession.section,
        started_at: new Date(offlineBleSession.startedAt).toISOString(),
        ended_at: new Date().toISOString(),
        records: dump.records || [],
        raw_payload: dump.rawPayload || '',
        simulated: Boolean(dump.simulated),
      };
      if (dump.simulated) {
        localStorage.setItem(
          `classroom_ble_simulator_dump_${offlineBleSession.sessionId}`,
          JSON.stringify(batch),
        );
        setMessage(`Browser simulator offloaded ${dump.count} sample records locally.`);
      } else {
        await enqueueOfflineMutation({
          url: `${apiUrl}/api/classroom-attendance/sync-batch`,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(batch),
        });
        if (navigator.onLine !== false) await replayOfflineQueue();
        const remaining = await getOfflineQueueCount();
        setMessage(remaining
          ? `Offloaded ${dump.count} records. Saved for automatic sync (${remaining} queued).`
          : `Offloaded ${dump.count} records and synchronized them.`);
      }
      setOfflineBleSession(null);
    } catch (dumpError) {
      setError(extractErrorMessage(dumpError, 'Could not offload attendance from the classroom beacon.'));
    } finally {
      setOffloadingBle(false);
    }
  };

  const run = async (action, success) => {
    setError('');
    try {
      const result = await action();
      setMessage(typeof success === 'function' ? success(result) : success);
      await reload();
    }
    catch (actionError) { setError(extractErrorMessage(actionError)); }
  };
  const createCourse = (event) => {
    event.preventDefault();
    return run(() => requestJson(apiUrl, '/courses', { method: 'POST', body: JSON.stringify(courseForm) }), 'Course created.');
  };
  const start = async (event) => {
    event.preventDefault();
    if (starting) return;
    setStarting(true);
    setError('');
    setMessage('');
    const selectedGroup = classGroups.find((group) => classGroupKey(group) === activeGroup);
    const selectedCourseObj = courses.find((course) => course.id === activeCourse);
    const resolvedCourseCode = String(selectedCourseObj?.code || selectedGroup?.department || 'CLASS').trim();
    const resolvedSection = String(selectedGroup?.division || '').replace(/^division\s+/i, '').trim();
    const selectedBeaconNames = beacons
      .filter((beacon) => selectedBeaconIds.includes(beacon.id))
      .map((beacon) => beacon.name);
    const primaryRoomName = selectedBeaconNames[0] || '';

    try {
      const reachable = forceOffline ? false : await checkHealth();
      if (reachable && !forceOffline) {
        try {
          await requestJson(apiUrl, '/sessions', {
            method: 'POST',
            retryOnTransient: true,
            timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
            body: JSON.stringify({
              scope: 'CLASS',
              course_id: activeCourse || null,
              department: selectedGroup?.department,
              year: selectedGroup?.year,
              division: selectedGroup?.division,
              beacon_id: selectedBeaconIds[0],
              beacon_ids: selectedBeaconIds,
              duration_minutes: duration === 'manual' ? null : Number(duration)
            })
          });
          setMessage('Class session started for the selected division.');
          void syncNearbyBeaconClockBestEffort(selectedBeaconNames);
          await reload();
          return;
        } catch (onlineError) {
          if (!isTransientRequestError(onlineError) && onlineError?.code !== 'NETWORK_BLOCKED' && onlineError?.code !== 'TIMEOUT') {
            throw onlineError;
          }
          setIsOnline(false);
        }
      }
      await executeOfflineBleStart(primaryRoomName, resolvedCourseCode, resolvedSection);
    } catch (startError) {
      setError(extractErrorMessage(startError, 'Could not start attendance session.'));
    } finally {
      setStarting(false);
    }
  };
  const close = async (session) => {
    setError('');
    const prevSessions = sessions;
    setSessions((current) => applyOptimisticSessionClose(current, session.id));
    queryClient.setQueryData(facultyBootstrapQueryKey, (old) => (
      old ? { ...old, sessions: applyOptimisticSessionClose(old.sessions, session.id) } : old
    ));
    try {
      const result = await requestJson(apiUrl, `/sessions/${encodeURIComponent(session.id)}/close`, { method: 'POST' });
      setMessage(result.report_queued
        ? 'Session closed. Downloading the attendance report; an email copy is also queued.'
        : 'Session closed. Downloading the attendance report.');
      try {
        await downloadPdf(
          apiUrl,
          `/reports/session/${encodeURIComponent(session.id)}.pdf`,
          `${localDateString()}-${(session.class_group || session.course_code || 'class').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-attendance.pdf`
        );
      } catch (downloadError) {
        setError(`Session closed, but its PDF could not be downloaded: ${extractErrorMessage(downloadError)}`);
      }
      await reload().catch((loadError) => setError(`Session closed, but the live roster could not refresh: ${extractErrorMessage(loadError)}`));
    } catch (closeError) {
      setSessions(prevSessions);
      queryClient.setQueryData(facultyBootstrapQueryKey, (old) => (old ? { ...old, sessions: prevSessions } : old));
      setError(extractErrorMessage(closeError));
    }
  };
  const override = async (session, item) => {
    const reason = window.prompt(`Audit reason for ${item.roll_no} (minimum 3 characters):`);
    if (!reason?.trim()) return;
    if (reason.trim().length < 3) {
      setError('Enter an audit reason of at least 3 characters.');
      return;
    }
    const nextStatus = item.status === 'PRESENT' ? 'ABSENT' : 'PRESENT';
    const prevSessions = sessions;
    setSessions((current) => applyOptimisticOverride(current, session.id, item.student_id, nextStatus));
    queryClient.setQueryData(facultyBootstrapQueryKey, (old) => (
      old ? { ...old, sessions: applyOptimisticOverride(old.sessions, session.id, item.student_id, nextStatus) } : old
    ));
    setError('');
    try {
      await requestJson(apiUrl, `/sessions/${encodeURIComponent(session.id)}/override`, {
        method: 'POST',
        body: JSON.stringify({ student_id: item.student_id, status: nextStatus, reason }),
      });
      setMessage('Attendance override recorded.');
      void reload().catch(() => {});
    } catch (overrideError) {
      setSessions(prevSessions);
      queryClient.setQueryData(facultyBootstrapQueryKey, (old) => (old ? { ...old, sessions: prevSessions } : old));
      setError(extractErrorMessage(overrideError));
    }
  };
  const activeBeacons = beacons.filter((beacon) => beacon.is_active && beacon.is_provisioned);
  const matchingClassGroups = classGroups.filter((group) => (
    classGroupLabel(group).toLowerCase().includes(classSearch.trim().toLowerCase())
  ));
  const selectedCourse = courses.find((course) => course.id === activeCourse);
  const selectedClassGroup = classGroups.find((group) => classGroupKey(group) === activeGroup);
  const derivedCourseCode = String(selectedCourse?.code || selectedClassGroup?.department || '').trim();
  const derivedSection = String(selectedClassGroup?.division || '').replace(/^division\s+/i, '').trim();
  useEffect(() => {
    onSelectionChange?.({
      courseCode: derivedCourseCode,
      section: derivedSection,
      courses,
      sections: classGroups.map((group) => group.division),
      liveSessions: sessions,
    });
  }, [classGroups, courses, derivedCourseCode, derivedSection, onSelectionChange, sessions]);
  const selectedClassIsHidden = selectedClassGroup
    && !matchingClassGroups.some((group) => classGroupKey(group) === activeGroup);
  const effectiveOnline = isOnline && !forceOffline;
  const [ticketCheckTs] = useState(() => Math.floor(Date.now() / 1000));
  const ticketReady = Boolean(cachedTicket?.faculty_hmac_ticket && Number(cachedTicket.expires_at) > ticketCheckTs);
  return (
    <AttendanceShell title="Faculty attendance" tabs={[
      { id: 'session', label: 'Class Sessions' },
      { id: 'courses', label: 'Subject Labels' },
      { id: 'reports', label: 'Reports' }
    ]} tab={tab} setTab={setTab} error={error} message={message} setMessage={setMessage} onRetry={() => {
      setError('');
      return reload().catch((loadError) => setError(extractErrorMessage(loadError)));
    }}>
      {tab === 'courses' && <section className="av-panel">
        <h2>Subject labels</h2>
        <p className="av-subtitle">Optional labels are shared within your college. Class rosters come from student profile divisions.</p>
        <form className="av-form-grid" onSubmit={createCourse}>
          <label>Course code<input required value={courseForm.code} onChange={(event) => setCourseForm({ ...courseForm, code: event.target.value })} /></label>
          <label>Course title<input required value={courseForm.title} onChange={(event) => setCourseForm({ ...courseForm, title: event.target.value })} /></label>
          <button className="av-primary">Create course</button>
        </form>
        <div className="av-list">
          {courses.map((course) => <div className="av-list-row" key={course.id}><strong>{course.code}</strong><span>{course.title}</span></div>)}
          {loading && !courses.length && <p className="av-empty" role="status">Loading attendance setup…</p>}
          {!loading && !courses.length && (
            <p className="av-empty">No courses assigned to your faculty account yet. Ask Dean/Admin to assign a course and room.</p>
          )}
        </div>
      </section>}
      {tab === 'session' && (
        loading && !sessions.length && !courses.length && !beacons.length && !classGroups.length ? (
          <section className="av-panel"><p className="av-empty" role="status">Loading attendance setup…</p></section>
        ) : sessions.length ? (
          <section className="av-live-container">
            <div className="av-live-session-stage">
              <p className="av-sr-live-hint">Attendance is live</p>
              <SessionCards apiUrl={apiUrl} sessions={sessions} onClose={close} onOverride={override} />
            </div>
          </section>
        ) : offlineBleSession ? (
          <section className="av-panel">
            <div className="av-row-between">
              <div>
                <h2>Offline BLE Session · {offlineBleSession.roomId}</h2>
                <p className="av-subtitle">{offlineBleSession.courseCode}{offlineBleSession.section ? ` · Section ${offlineBleSession.section}` : ''} · {formatBeaconRssi(offlineBleSession.rssi)}</p>
              </div>
              <StatusPill tone="success">ACTIVE</StatusPill>
            </div>
            <p className="av-subtitle">Students can check in directly over Bluetooth without campus internet. Tap below at class end to offload and sync records.</p>
            <Button type="button" variant="danger" onClick={offloadOfflineBleSession} disabled={offloadingBle}>
              {offloadingBle ? 'Offloading from beacon…' : 'End & Offload from Beacon'}
            </Button>
          </section>
        ) : (
          <form className="av-start-form" onSubmit={start} noValidate>
            <div className="av-row-between" style={{ marginBottom: 12 }}>
              <StatusPill tone={effectiveOnline ? 'success' : 'warning'}>
                {effectiveOnline
                  ? 'Online Mode'
                  : (ticketReady ? 'Offline BLE Mode · Cached Ticket Ready' : 'Offline BLE Mode · Ticket Unavailable')}
              </StatusPill>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={forceOffline}
                  onChange={(event) => setForceOffline(event.target.checked)}
                />
                Force Offline BLE Mode
              </label>
            </div>
            {/* ── Step 1 · Where is the class? ── */}
            <div className="av-setup-step">
              <span className="av-step-num">1</span>
              <span className="av-step-label">Where is the class?</span>
            </div>
            {activeBeacons.length ? (
              <div className="av-room-list" role="group" aria-label="Choose one or more classroom beacons">
                {activeBeacons.map((beacon) => {
                  const sel = selectedBeaconIds.includes(beacon.id);
                  return (
                    <button
                      type="button"
                      key={beacon.id}
                      className={`av-room-card${sel ? ' is-selected' : ''}`}
                      aria-pressed={sel}
                      onClick={() => setSelectedBeaconIds((current) => current.includes(beacon.id)
                        ? current.filter((id) => id !== beacon.id)
                        : [...current, beacon.id])}
                    >
                      <span className="av-room-radio" aria-hidden="true">
                        <span className="av-room-radio-icon"><Icon name="attendance" size={15} /></span>
                      </span>
                      <span className="av-room-info">
                        <strong>{beacon.name}</strong>
                        <small>Classroom beacon · provisioned</small>
                      </span>
                      {sel && (
                        <span className="av-room-check" aria-hidden="true">
                          <Icon name="check" size={14} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="av-empty av-room-empty">
                {beacons.length
                  ? 'Beacons are registered but none are active and provisioned yet.'
                  : 'No classroom beacons registered. A Dean or Beacon Manager needs to add one.'}
              </p>
            )}

            {/* ── Step 2 · Which students? ── */}
            <div className="av-setup-step">
              <span className="av-step-num">2</span>
              <span className="av-step-label">Which students?</span>
            </div>

            {/* search input */}
            <div className="av-division-search-wrap">
              <Icon name="search" size={16} className="av-division-search-icon" />
              <input
                className="av-division-search"
                type="search"
                value={classSearch}
                onChange={(event) => setClassSearch(event.target.value)}
                placeholder="Search department, year, or division…"
                aria-label="Search classes by department, year, or division"
              />
            </div>

            {/* chip grid */}
            {matchingClassGroups.length > 0 ? (
              <div className="av-division-chips" role="group" aria-label="Quick division selector">
                {selectedClassIsHidden && (
                  <button
                    type="button"
                    aria-pressed
                    className="av-division-chip is-active"
                    onClick={() => {/* keep selected */}}
                  >
                    {classGroupLabel(selectedClassGroup)}
                  </button>
                )}
                {matchingClassGroups.map((group) => {
                  const key = classGroupKey(group);
                  const active = activeGroup === key;
                  return (
                    <button
                      type="button"
                      key={key}
                      aria-pressed={active}
                      className={`av-division-chip${active ? ' is-active' : ''}`}
                      onClick={() => setActiveGroup(key)}
                    >
                      {group.department}-{group.division}
                    </button>
                  );
                })}
              </div>
            ) : classSearch ? (
              <p className="av-empty" style={{ marginTop: 8 }}>No classes match &ldquo;{classSearch}&rdquo;.</p>
            ) : null}

            {/* visible styled native select preserved for accessibility & Playwright */}
            <label className="av-meta-label av-division-select-wrap">
              <span>Class or division</span>
              <select
                required
                aria-label="Class or division"
                value={activeGroup}
                onChange={(event) => setActiveGroup(event.target.value)}
                className="av-division-select"
              >
                <option value="">Choose a class or division</option>
                {selectedClassIsHidden && (
                  <option value={activeGroup}>Selected: {classGroupLabel(selectedClassGroup)}</option>
                )}
                {matchingClassGroups.map((group) => {
                  const key = classGroupKey(group);
                  return <option key={key} value={key}>{classGroupLabel(group)}</option>;
                })}
              </select>
            </label>

            {/* roster summary pill */}
            {selectedClassGroup && (
              <div className="av-roster-summary">
                <span className="av-roster-count av-tabular">{selectedClassGroup.student_count}</span>
                <span>
                  students in <strong>{selectedClassGroup.department}-{selectedClassGroup.division}</strong>
                  {selectedBeaconIds.length > 0 && (
                    <> · <span className="av-roster-ready">Room ready</span></>
                  )}
                </span>
              </div>
            )}

            {!classGroups.length && (
              <p className="av-empty" style={{ marginTop: 8 }}>
                Assign department, year, and division to student profiles in Student Onboarding before starting attendance.
              </p>
            )}

            {!loading && !courses.length && (
              <p className="av-empty" style={{ marginTop: 8 }}>
                No courses assigned to your faculty account yet. Ask Dean/Admin to assign a course and room.
              </p>
            )}

            {/* subject & window in a compact row */}
            <div className="av-start-meta-row">
              <label className="av-meta-label">
                <span>Subject</span>
                <select value={activeCourse} onChange={(event) => setActiveCourse(event.target.value)}>
                  <option value="">None</option>
                  {courses.map((course) => <option key={course.id} value={course.id}>{course.code} · {course.title}</option>)}
                </select>
              </label>
              <label className="av-meta-label">
                <span>Window</span>
                <select value={duration} onChange={(event) => setDuration(event.target.value)}>
                  <option value="2">2 min</option>
                  <option value="3">3 min</option>
                  <option value="5">5 min</option>
                  <option value="manual">Manual stop</option>
                </select>
              </label>
            </div>

            {/* ── Bottom action dock ── */}
            <div className="av-start-dock">
              <Button
                className="av-start-button"
                type="submit"
                disabled={starting || !activeGroup || (!selectedBeaconIds.length && effectiveOnline)}
              >
                <Icon name="attendance" size={18} /> {starting ? 'Starting…' : 'Start attendance'}
              </Button>
              <p className="av-start-hint">Students nearby will be able to mark themselves present.</p>
            </div>
          </form>
        )
      )}
      {tab === 'reports' && <DailyReportsPanel apiUrl={apiUrl} scope="CLASS" />}
    </AttendanceShell>
  );
}

function formatElapsedTimer(createdAt, nowMs) {
  const startedMs = createdAt ? Date.parse(createdAt) : NaN;
  const elapsedSeconds = Number.isFinite(startedMs) ? Math.max(0, Math.floor((nowMs - startedMs) / 1000)) : 0;
  const mins = String(Math.floor(elapsedSeconds / 60)).padStart(2, '0');
  const secs = String(elapsedSeconds % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function shortRollTileLabel(rollNo, fallbackIndex) {
  const raw = String(rollNo || '').trim();
  if (!raw) return String(fallbackIndex + 1).padStart(2, '0');
  const trailingDigits = raw.match(/(\d{2,3})$/);
  if (trailingDigits) return trailingDigits[1].slice(-2);
  return raw.slice(-3);
}

function SessionCards({ apiUrl, sessions, onClose, onOverride }) {
  const [viewMode, setViewMode] = useState('list');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [auditRows, setAuditRows] = useState({});
  const [auditOpen, setAuditOpen] = useState({});
  const [auditLoading, setAuditLoading] = useState({});
  const [auditErrors, setAuditErrors] = useState({});

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const loadAudit = async (session) => {
    if (auditOpen[session.id]) {
      setAuditOpen((current) => ({ ...current, [session.id]: false }));
      return;
    }
    setAuditOpen((current) => ({ ...current, [session.id]: true }));
    if (auditRows[session.id]) return;
    setAuditLoading((current) => ({ ...current, [session.id]: true }));
    setAuditErrors((current) => ({ ...current, [session.id]: '' }));
    try {
      const rows = await requestJson(apiUrl, `/sessions/${encodeURIComponent(session.id)}/audit`);
      setAuditRows((current) => ({ ...current, [session.id]: rows }));
    } catch (loadError) {
      setAuditOpen((current) => ({ ...current, [session.id]: false }));
      setAuditErrors((current) => ({ ...current, [session.id]: extractErrorMessage(loadError) }));
    } finally {
      setAuditLoading((current) => ({ ...current, [session.id]: false }));
    }
  };

  return (
    <div className="av-live-cards-wrap">
      {sessions.map((session) => {
        const students = session.students || [];
        const presentCount = session.present_count ?? students.filter((student) => student.status === 'PRESENT').length;
        const absentStudents = students.filter((student) => student.status !== 'PRESENT');
        const manualCount = students.filter((student) => student.status === 'PRESENT' && student.method === 'MANUAL_OVERRIDE').length;
        const progress = students.length ? Math.round((presentCount / students.length) * 100) : 0;
        const timerText = formatElapsedTimer(session.created_at, nowMs);
        const contextLabel = [
          session.class_group || session.wing_name || session.course_code,
          session.beacon?.name || session.course_title
        ].filter(Boolean).join(' · ');

        return (
          <article className="av-live-session-shell" key={session.id}>
            {viewMode === 'list' ? (
              <>
                <header className="av-live-navy-header">
                  <div className="av-live-navy-top">
                    <button
                      type="button"
                      className="av-live-view-switch"
                      onClick={() => setViewMode('grid')}
                      aria-label="Switch to roll-number grid view"
                    >
                      Roll grid
                    </button>
                    <span className="av-live-timer-pill">
                      <i className="av-live-timer-dot" />
                      Live · <span className="av-tabular">{timerText}</span>
                    </span>
                  </div>
                  <p className="av-live-context-label">{contextLabel || 'Live session'}</p>
                  <div className="av-live-big-counter">
                    <strong className="av-tabular">{presentCount}</strong>
                    <span>/ {students.length} present</span>
                  </div>
                  <div className="av-live-bar-track" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
                    <span style={{ width: `${progress}%` }} />
                  </div>
                </header>

                <div className="av-live-body">
                  <div className="av-live-section-row">
                    <h3>Absent so far · <span className="av-tabular">{absentStudents.length}</span></h3>
                    <span>Tap to mark manually</span>
                  </div>

                  <div className="av-live-absent-card">
                    {absentStudents.map((item) => (
                      <div className="av-live-absent-row" key={`${session.id}-${item.roll_no}`}>
                        <span className="av-live-roll av-tabular">{item.roll_no}</span>
                        <span className="av-live-name">{item.student_name || item.student_id || 'Not linked'}</span>
                        {item.student_id && (
                          <button
                            type="button"
                            className="av-mark-present-btn"
                            aria-label={`Manual mark present ${item.roll_no}`}
                            onClick={() => onOverride(session, item)}
                          >
                            Mark present
                          </button>
                        )}
                      </div>
                    ))}
                    {!absentStudents.length && (
                      <p className="av-empty" style={{ padding: '16px' }}>All students are marked present.</p>
                    )}
                  </div>
                </div>
              </>
            ) : (
              <div className="av-live-grid-view">
                <div className="av-live-grid-top">
                  <button
                    type="button"
                    className="av-live-grid-back"
                    onClick={() => setViewMode('list')}
                    aria-label="Switch to absent list view"
                  >
                    <Icon name="arrow" size={18} />
                  </button>
                  <span className="av-live-timer-pill is-dark">
                    <i className="av-live-timer-dot" />
                    Live <span className="av-tabular">{timerText}</span>
                  </span>
                </div>

                <p className="av-live-grid-context">{contextLabel || 'Live session'}</p>
                <div className="av-live-grid-stats">
                  <div className="av-live-grid-count">
                    <strong className="av-tabular">{presentCount}</strong>
                    <span>of {students.length} present</span>
                  </div>
                  <div className="av-live-grid-pills">
                    <span className="av-pill-absent av-tabular">{absentStudents.length} absent</span>
                    <span className="av-pill-manual av-tabular">{manualCount} marked by you</span>
                  </div>
                </div>

                <div className="av-live-grid-legend">
                  <span><i className="is-present" /> Present</span>
                  <span><i className="is-absent" /> Absent</span>
                  <span><i className="is-manual" /> Manual</span>
                  <small>Tap to change</small>
                </div>

                <div className="av-roll-matrix" role="grid" aria-label="Roll-number attendance matrix">
                  {students.map((item, idx) => {
                    const isPresent = item.status === 'PRESENT';
                    const isManual = isPresent && item.method === 'MANUAL_OVERRIDE';
                    const stateClass = isManual ? 'is-manual' : isPresent ? 'is-present' : 'is-absent';
                    return (
                      <button
                        type="button"
                        key={`${session.id}-${item.roll_no}-${idx}`}
                        className={`av-roll-tile av-tabular ${stateClass}`}
                        title={`${item.roll_no} · ${item.student_name || ''}`}
                        aria-label={isPresent
                          ? `Mark ${item.roll_no} absent`
                          : `Manual mark present ${item.roll_no}`}
                        disabled={!item.student_id}
                        onClick={() => item.student_id && onOverride(session, item)}
                      >
                        {shortRollTileLabel(item.roll_no, idx)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="av-live-audit-wrap">
              <button type="button" className="av-secondary av-audit-btn" onClick={() => void loadAudit(session)}>
                {auditLoading[session.id] ? 'Loading audit…' : auditOpen[session.id] ? 'Hide audit trail' : 'View audit trail'}
              </button>
              {auditErrors[session.id] && <p className="av-error" role="alert">{auditErrors[session.id]}</p>}
            </div>

            <Drawer open={Boolean(auditOpen[session.id])} onOpenChange={(open) => {
              if (!open) setAuditOpen((current) => ({ ...current, [session.id]: false }));
            }}>
              <DrawerContent>
                <DrawerHeader>
                  <DrawerTitle>Audit Trail · {contextLabel || 'Live session'}</DrawerTitle>
                  <DrawerDescription>Manual overrides and timestamps recorded for this session.</DrawerDescription>
                </DrawerHeader>
                <div className="av-history-list" aria-live="polite">
                  {(auditRows[session.id] || []).map((entry) => (
                    <div className="av-history-row" key={entry.id}>
                      <span><strong>{entry.roll_no || entry.student_id}</strong> · {entry.previous_status || 'Unmarked'} → {entry.new_status}</span>
                      <span>{entry.actor_name || entry.actor_id}</span>
                      <small className="tabular-nums">{entry.reason} · {new Date(entry.created_at).toLocaleString()}</small>
                    </div>
                  ))}
                  {auditRows[session.id]?.length === 0 && <p className="av-empty">No manual attendance changes have been recorded.</p>}
                </div>
                <div className="mt-4">
                  <DrawerClose asChild>
                    <Button type="button" variant="secondary">Close</Button>
                  </DrawerClose>
                </div>
              </DrawerContent>
            </Drawer>

            <div className="av-live-end-dock">
              <button
                type="button"
                className="av-end-pdf-btn"
                onClick={() => onClose(session)}
              >
                <Icon name="file" size={18} />
                End and get PDF
              </button>
            </div>
          </article>
        );
      })}
      {!sessions.length && <p className="av-empty">No active session.</p>}
    </div>
  );
}

function ReportEmailSettings({ apiUrl }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const loadReportEmail = useCallback(async () => {
    setError('');
    try {
      const result = await requestJson(apiUrl, '/report-email');
      setEmail(result.email || '');
      setVerified(result.verified);
    } catch (loadError) {
      setError(extractErrorMessage(loadError));
    }
  }, [apiUrl]);

  useEffect(() => {
    void loadReportEmail();
  }, [loadReportEmail]);

  const sendCode = async (event) => {
    event.preventDefault();
    setBusy(true); setError(''); setMessage('');
    try {
      const result = await requestJson(apiUrl, '/report-email/verification', { method: 'POST', body: JSON.stringify({ email }) });
      setCodeSent(true);
      setVerified(false);
      if (result.development_notice && result.verification_code) {
        setCode(result.verification_code);
        setMessage(`${result.development_notice} Code: ${result.verification_code}`);
      } else {
        setMessage('Verification code sent. Check your inbox.');
      }
    } catch (sendError) { setError(extractErrorMessage(sendError)); }
    finally { setBusy(false); }
  };

  const verifyCode = async (event) => {
    event.preventDefault();
    setBusy(true); setError(''); setMessage('');
    try {
      await requestJson(apiUrl, '/report-email/verify', { method: 'POST', body: JSON.stringify({ email, code }) });
      setVerified(true);
      setCodeSent(false);
      setCode('');
      setMessage('Report email verified. Closed-session PDFs will be sent here.');
    } catch (verifyError) { setError(extractErrorMessage(verifyError)); }
    finally { setBusy(false); }
  };

  return (
    <section className="av-panel">
      <h2>Attendance report email</h2>
      <p className="av-subtitle">{verified ? `Verified: ${email}` : 'Verify an email address to receive closed-session PDF reports.'}</p>
      {error && (
        <div className="av-error av-inline-error" role="alert">
          <span>{error}</span>
          <button type="button" className="av-secondary" onClick={() => void loadReportEmail()}>Retry</button>
        </div>
      )}
      {message && <p className="av-success">{message}</p>}
      {!codeSent ? (
        <form className="av-inline-form" onSubmit={sendCode}>
          <label>Email for PDF reports<input type="email" required maxLength="254" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
          <button className="av-secondary" disabled={busy}>{busy ? 'Sending...' : verified ? 'Change email' : 'Send verification code'}</button>
        </form>
      ) : (
        <form className="av-inline-form" onSubmit={verifyCode}>
          <label>Six-digit email code<input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength="6" required value={code} onChange={(event) => setCode(event.target.value)} /></label>
          <button className="av-primary" disabled={busy}>{busy ? 'Verifying...' : 'Verify email'}</button>
        </form>
      )}
    </section>
  );
}

function DailyReportsPanel({ apiUrl, scope, showEmailSettings = true }) {
  const [date, setDate] = useState(localDateString);
  const [reports, setReports] = useState([]);
  const [auditSession, setAuditSession] = useState('');
  const [auditRows, setAuditRows] = useState([]);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (selectedDate) => {
    setBusy(true); setError('');
    try {
      const result = await requestJson(apiUrl, `/reports/sessions?scope=${scope}&date=${encodeURIComponent(selectedDate)}`);
      setReports(result);
    } catch (loadError) { setError(extractErrorMessage(loadError)); }
    finally { setBusy(false); }
  }, [apiUrl, scope]);

  useEffect(() => { void load(localDateString()); }, [load]);

  const submit = (event) => {
    event.preventDefault();
    void load(date);
  };

  const download = async (report) => {
    setError(''); setMessage('');
    try {
      const saved = await downloadPdf(apiUrl, `/reports/session/${encodeURIComponent(report.session_id)}.pdf`, `${date}-${report.scope.toLowerCase()}-attendance.pdf`);
      if (saved) setMessage('PDF saved to Downloads');
    } catch (downloadError) { setError(extractErrorMessage(downloadError)); }
  };
  const viewAudit = async (report) => {
    if (auditSession === report.session_id) {
      setAuditSession('');
      setAuditRows([]);
      return;
    }
    setError('');
    try {
      const rows = await requestJson(apiUrl, `/sessions/${encodeURIComponent(report.session_id)}/audit`);
      setAuditRows(rows);
      setAuditSession(report.session_id);
    } catch (auditError) {
      setError(extractErrorMessage(auditError));
    }
  };

  return (
    <>
      {showEmailSettings && <ReportEmailSettings apiUrl={apiUrl} />}
      <section className="av-panel">
        <div className="av-row-between">
          <div><h2>Daily attendance PDFs</h2><p className="av-subtitle">Download reports for your authorized sessions.</p></div>
          <form className="av-inline-form" onSubmit={submit}>
            <label>Date<input type="date" required value={date} onChange={(event) => setDate(event.target.value)} /></label>
            <button className="av-secondary" disabled={busy}>{busy ? 'Loading...' : 'View reports'}</button>
          </form>
        </div>
        {error && (
        <div className="av-error av-inline-error" role="alert">
          <span>{error}</span>
          <button type="button" className="av-secondary" onClick={() => void load(date)}>Retry</button>
        </div>
      )}
        {message && <p className="av-success" role="status">{message}</p>}
        <div className="av-list">
          {reports.map((report) => (
            <div key={report.session_id}>
              <div className="av-list-row">
                <div><strong>{report.title}</strong><small>{report.date} · {report.status} · {report.present}/{report.total} present · {report.absent} absent</small></div>
                <button type="button" className="av-secondary" onClick={() => void download(report)}>Download PDF</button>
                {report.audit_entries > 0 && <button type="button" className="av-secondary" onClick={() => void viewAudit(report)}>{auditSession === report.session_id ? 'Hide audit' : `Audit (${report.audit_entries})`}</button>}
              </div>
              {auditSession === report.session_id && (
                <div className="av-history-list">
                  {auditRows.map((entry) => (
                    <div className="av-history-row" key={entry.id}>
                      <span><strong>{entry.roll_no || entry.student_id}</strong> · {entry.previous_status || 'Unmarked'} → {entry.new_status}</span>
                      <span>{entry.actor_name || entry.actor_id}</span>
                      <small>{entry.reason} · {new Date(entry.created_at).toLocaleString()}</small>
                    </div>
                  ))}
                  {!auditRows.length && <p className="av-empty">No manual attendance changes have been recorded.</p>}
                </div>
              )}
            </div>
          ))}
          {!reports.length && !busy && <p className="av-empty">No attendance sessions for this date.</p>}
        </div>
      </section>
    </>
  );
}

export function FacultyAttendanceReports({ apiUrl, showEmailSettings = true }) {
  return (
    <div className="av-root w-full min-w-0">
      <DailyReportsPanel apiUrl={apiUrl} scope="CLASS" showEmailSettings={showEmailSettings} />
    </div>
  );
}

export function DeanAttendanceOverview({ apiUrl, modules = {} }) {
  const classEnabled = Boolean(modules.class_attendance);
  const hostelEnabled = Boolean(modules.hostel_attendance);
  const tabs = [
    ...(classEnabled ? [{ id: 'CLASS', label: 'Class attendance' }] : []),
    ...(hostelEnabled ? [{ id: 'HOSTEL', label: 'Hostel attendance' }] : [])
  ];
  const [scope, setScope] = useState(classEnabled ? 'CLASS' : 'HOSTEL');

  useEffect(() => {
    if (scope === 'CLASS' && !classEnabled) setScope('HOSTEL');
    else if (scope === 'HOSTEL' && !hostelEnabled) setScope('CLASS');
  }, [scope, classEnabled, hostelEnabled]);

  if (!tabs.length) return null;
  return (
    <div className="av-root">
      <header className="av-heading"><span className="av-brand-mark">VO</span><div><p className="av-kicker">VIDYUT OS</p><h1>Attendance reports</h1></div></header>
      {tabs.length > 1 && <nav className="av-tabs" aria-label="Attendance report scopes">{tabs.map((item) => <button key={item.id} className={scope === item.id ? 'is-active' : ''} onClick={() => setScope(item.id)}>{item.label}</button>)}</nav>}
      <DailyReportsPanel apiUrl={apiUrl} scope={scope} showEmailSettings={false} />
    </div>
  );
}

export function WardenAttendance({ apiUrl, modules, user }) {
  const [tab, setTab] = useState('rollcall');
  const [beacons, setBeacons] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [hostels, setHostels] = useState([]);
  const assignedHostel = String(user?.hostel_block || '').trim();
  const [hostelBlock, setHostelBlock] = useState(assignedHostel);
  const [wing, setWing] = useState('');
  const [selectedBeaconIds, setSelectedBeaconIds] = useState([]);
  const [duration, setDuration] = useState('3');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const reloadInFlightRef = useRef(false);
  const reload = useCallback(async ({ signal, skipIfInFlight = false } = {}) => {
    if (!modules?.hostel_attendance) {
      setBeacons([]);
      setSessions([]);
      return;
    }
    if (skipIfInFlight && reloadInFlightRef.current) return;
    reloadInFlightRef.current = true;
    try {
      const reqOpts = { signal, timeoutMs: STATUS_POLL_TIMEOUT_MS, retryOnTransient: true };
      const [beaconList, liveSessions] = await Promise.all([
        requestJson(apiUrl, '/beacons?scope=HOSTEL', reqOpts),
        requestJson(apiUrl, '/sessions?scope=HOSTEL', reqOpts)
      ]);
      if (signal?.aborted) return;
      setBeacons(beaconList);
      setSessions(liveSessions);
    } finally {
      reloadInFlightRef.current = false;
    }
  }, [apiUrl, modules?.hostel_attendance]);
  useEffect(() => {
    const controller = new AbortController();
    void reload({ signal: controller.signal }).catch((loadError) => {
      if (!controller.signal.aborted && loadError?.name !== 'AbortError') {
        setError(extractErrorMessage(loadError));
      }
    });
    return () => controller.abort();
  }, [reload]);
  useEffect(() => {
    let active = true;
    apiFetch(`${apiUrl}/api/hostels/config`)
      .then(async (response) => {
        const data = await response.json().catch(() => []);
        if (!response.ok) throw new Error(extractErrorMessage(data, 'Could not load configured hostel wings.'));
        if (!active) return;
        setHostels(data);
        const initialHostel = assignedHostel && assignedHostel.toLowerCase() !== 'all'
          ? assignedHostel
          : data[0]?.name || '';
        setHostelBlock((current) => current || initialHostel);
        setWing((current) => current || data.find((item) => item.name === initialHostel)?.wings?.[0] || '');
      })
      .catch((loadError) => { if (active) setError(extractErrorMessage(loadError)); });
    return () => { active = false; };
  }, [apiUrl, assignedHostel]);
  const run = async (action, success) => {
    setError('');
    try {
      const result = await action();
      setMessage(typeof success === 'function' ? success(result) : success);
      await reload();
    }
    catch (actionError) { setError(extractErrorMessage(actionError)); }
  };
  const start = async (event) => {
    event.preventDefault();
    if (starting) return;
    if (!selectedBeaconIds.length) {
      setError('Choose at least one active beacon for this hostel and wing.');
      return;
    }
    setStarting(true);
    try {
      await run(() => requestJson(apiUrl, '/sessions', {
        method: 'POST',
        body: JSON.stringify({
          scope: 'HOSTEL',
          hostel_block: hostelBlock,
          wing_name: wing,
          beacon_id: selectedBeaconIds[0],
          beacon_ids: selectedBeaconIds,
          duration_minutes: duration === 'manual' ? null : Number(duration)
        })
      }), `${wing === 'ALL' ? 'All-wing' : 'Wing'} roll call started.`);
    } finally {
      setStarting(false);
    }
  };
  const close = async (session) => {
    setError('');
    const prevSessions = sessions;
    setSessions((current) => applyOptimisticSessionClose(current, session.id));
    try {
      const result = await requestJson(apiUrl, `/sessions/${encodeURIComponent(session.id)}/close`, { method: 'POST' });
      setMessage(result.report_queued
        ? 'Roll call closed. Downloading the attendance report; an email copy is also queued.'
        : 'Roll call closed. Downloading the attendance report.');
      try {
        await downloadPdf(
          apiUrl,
          `/reports/session/${encodeURIComponent(session.id)}.pdf`,
          `${localDateString()}-${(session.wing_name || 'hostel-roll-call').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-attendance.pdf`
        );
      } catch (downloadError) {
        setError(`Roll call closed, but its PDF could not be downloaded: ${extractErrorMessage(downloadError)}`);
      }
      await reload().catch((loadError) => setError(extractErrorMessage(loadError)));
    } catch (closeError) {
      setSessions(prevSessions);
      setError(extractErrorMessage(closeError));
    }
  };
  const override = async (session, item) => {
    const reason = window.prompt(`Audit reason for ${item.roll_no} (minimum 3 characters):`);
    if (!reason?.trim()) return;
    if (reason.trim().length < 3) {
      setError('Enter an audit reason of at least 3 characters.');
      return;
    }
    const nextStatus = item.status === 'PRESENT' ? 'ABSENT' : 'PRESENT';
    const prevSessions = sessions;
    setSessions((current) => applyOptimisticOverride(current, session.id, item.student_id, nextStatus));
    setError('');
    try {
      await requestJson(apiUrl, `/sessions/${encodeURIComponent(session.id)}/override`, {
        method: 'POST',
        body: JSON.stringify({ student_id: item.student_id, status: nextStatus, reason }),
      });
      setMessage('Roll-call override recorded.');
      void reload().catch(() => {});
    } catch (overrideError) {
      setSessions(prevSessions);
      setError(extractErrorMessage(overrideError));
    }
  };
  const tabs = [
    ...(modules?.hostel_attendance ? [{ id: 'rollcall', label: 'Wing Roll Call' }] : []),
    ...(modules?.hostel_attendance ? [{ id: 'reports', label: 'Reports' }] : [])
  ];
  const selectedHostel = hostels.find((item) => item.name === hostelBlock);
  const availableBeacons = beacons.filter((beacon) => (
    beacon.is_active
    && beacon.is_provisioned
    && beacon.hostel_block?.toLowerCase() === hostelBlock.toLowerCase()
    && (wing.toUpperCase() === 'ALL' || beacon.wing_name?.toLowerCase() === wing.toLowerCase() || beacon.wing_name?.toUpperCase() === 'ALL')
  ));
  const updateWing = (value) => {
    setWing(value);
    setSelectedBeaconIds([]);
  };
  const toggleBeaconSelection = (beaconId) => {
    setSelectedBeaconIds((current) => current.includes(beaconId)
      ? current.filter((id) => id !== beaconId)
      : [...current, beaconId]);
  };
  return (
    <AttendanceShell title="Warden attendance" tabs={tabs} tab={tab} setTab={setTab} error={error} message={message} setMessage={setMessage} onRetry={() => {
      setError('');
      return reload().catch((loadError) => setError(extractErrorMessage(loadError)));
    }}>
      {tab === 'rollcall' && <section className={`av-panel${sessions.length ? ' av-live-container' : ''}`}>
        {sessions.length ? (
          <div className="av-live-session-stage">
            <div className="av-row-between">
              <div><h2>Wing roll call is live</h2><p className="av-subtitle">Record a manual check-in only if a resident cannot use their phone.</p></div>
              <StatusPill tone="live"><span className="av-live-dot" /> LIVE</StatusPill>
            </div>
            <SessionCards apiUrl={apiUrl} sessions={sessions} onClose={close} onOverride={override} />
          </div>
        ) : (
          <>
        <h2>Open hostel roll call</h2>
        <p className="av-subtitle">Student Onboarding maintains hostel and wing assignments. Start one wing or all wings; multi-wing roll calls can use multiple provisioned beacons.</p>
        <form className="av-form-grid" onSubmit={start}>
          <label>Hostel<select required value={hostelBlock} onChange={(event) => { setHostelBlock(event.target.value); setWing(''); setSelectedBeaconIds([]); }} disabled={assignedHostel && assignedHostel.toLowerCase() !== 'all'}><option value="">Choose hostel</option>{hostels.map((hostel) => <option key={hostel.hostel_id} value={hostel.name}>{hostel.name}</option>)}</select></label>
          <label>Wing<select required value={wing} onChange={(event) => updateWing(event.target.value)}><option value="">Choose wing</option>{selectedHostel?.wings?.map((item) => <option key={item} value={item}>{item}</option>)}<option value="ALL">All wings</option></select></label>
          <label>Session duration<select value={duration} onChange={(event) => setDuration(event.target.value)}><option value="2">2 minutes</option><option value="3">3 minutes</option><option value="5">5 minutes</option><option value="manual">Manual stop</option></select></label>
          <fieldset className="av-choice-field">
            <legend>Active beacon(s) for this selection</legend>
            {availableBeacons.map((beacon) => (
              <label className="av-beacon-option" key={beacon.id}>
                <input type="checkbox" checked={selectedBeaconIds.includes(beacon.id)} onChange={() => toggleBeaconSelection(beacon.id)} />
                <span><strong>{beacon.name}</strong><small>{beacon.wing_name} · code {beacon.beacon_code}</small></span>
              </label>
            ))}
            {!availableBeacons.length && <p className="av-empty">No active, provisioned beacon matches this hostel and wing. Ask the Beacon Manager to configure one.</p>}
          </fieldset>
          <button className="av-primary" disabled={starting || !hostelBlock || !wing || !selectedBeaconIds.length}>{starting ? 'Starting…' : 'Start roll call'}</button>
        </form>
          </>
        )}
      </section>}
      {tab === 'reports' && <DailyReportsPanel apiUrl={apiUrl} scope="HOSTEL" />}
    </AttendanceShell>
  );
}

function DeanAttendance({ apiUrl, user }) {
  return <AttendanceShell title="Institute staff" tabs={[{ id: 'staff', label: 'Staff & Faculty' }]} tab="staff" setTab={() => {}}>
    <DeanStaffManager apiUrl={apiUrl} />
    <StaffAccountAccess apiUrl={apiUrl} user={user} />
  </AttendanceShell>;
}

export default function AttendanceOnlyPortals({ apiUrl, user, modules = {}, onFacultySelectionChange }) {
  if (user?.role === 'Student') return <StudentAttendance apiUrl={apiUrl} modules={modules} user={user} />;
  if (user?.role === 'Faculty') return <FacultyAttendance apiUrl={apiUrl} user={user} onSelectionChange={onFacultySelectionChange} />;
  if (user?.role === 'Warden') return <WardenAttendance apiUrl={apiUrl} modules={modules} user={user} />;
  if (user?.role === 'Dean') return <DeanAttendance apiUrl={apiUrl} user={user} />;
  if (user?.role === 'BeaconManager') return <BeaconManagerPortal apiUrl={apiUrl} modules={modules} />;
  return <div className="av-root"><p className="av-empty">Attendance tools are not available for this account.</p></div>;
}