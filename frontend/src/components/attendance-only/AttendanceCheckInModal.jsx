import React, { useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { extractErrorMessage } from '../../utils/errorParser.ts';
import {
  acquireFrontCameraStream,
  formatCameraError,
  stopMediaStream,
  stopVideoElementStream
} from '../../utils/cameraStream.js';
import {
  broadcastIosAttendanceForFiveSeconds,
  broadcastAttendanceForFiveSeconds,
  ensureStudentAttendanceDeviceKey,
  stopBleAdvertising
} from '../../utils/hardwareAuth.js';
import {
  getActiveDeviceKey,
  signChallenge as signDeviceChallenge,
} from '../../utils/deviceKey.js';
import { computeBleRollId } from '../../utils/bleRollId.js';
import { impactSuccess } from '../../utils/nativeFeedback';
import {
  FACE_CHECK_PROMPT_COPY,
  FACE_VERIFIED_SENDING_COPY,
} from '../../utils/faceCheckCopy.js';
import {
  captureAlignedFaceImage,
  requestAttendanceApi,
  requestJson,
} from './attendanceApi';

export function AttendanceCheckIn({
  apiUrl,
  session,
  user,
  onDone,
  onClose,
  autoStart = false,
  mode = 'checkin',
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
  const isReenrollMode = mode === 'reenroll';
  const [cameraReady, setCameraReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState('face');
  const [faceCaptured, setFaceCaptured] = useState(false);
  const [faceStatus, setFaceStatus] = useState(FACE_CHECK_PROMPT_COPY);
  const [bleStatus, setBleStatus] = useState(null);
  const [needsFaceUpgrade, setNeedsFaceUpgrade] = useState(isReenrollMode);
  const [error, setError] = useState('');

  const reportBleStatus = (next) => {
    setBleStatus(next);
    onBleStatusChange?.(next);
  };

  useEffect(() => {
    let active = true;
    const videoEl = videoRef.current;
    void import('../../utils/faceBiometrics')
      .then((mod) => mod.prewarmFaceLandmarker?.())
      .catch(() => {});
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

  const performFaceReenroll = async (controller) => {
    const activeKey = getActiveDeviceKey();
    const studentUpper = String(user?.user_id || user?.roll_number || user?.roll_no || '').trim().toUpperCase();
    const alias = activeKey.alias || `vidyut-checkin-${studentUpper || 'student'}`;
    if (!activeKey.keyId) {
      throw new Error('Bound device key was not found on this phone. Ask Student Onboarding Staff to unlock enrollment.');
    }
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const challenge = `face-reenroll:${studentUpper}:${activeKey.keyId}:${nonce}`;
    const signature = await signDeviceChallenge(alias, challenge);
    await requestJson(apiUrl, '/device/face-reenroll', {
      method: 'POST',
      signal: controller.signal,
      timeoutMs: 45000,
      body: JSON.stringify({
        challenge,
        credential: {
          id: alias,
          key_id: activeKey.keyId,
          signature,
          type: 'ecdsa-device-key',
        },
        reference_image_base64: liveImageRef.current,
      }),
    });
    setNeedsFaceUpgrade(false);
    setFaceStatus('Face profile updated.');
    liveImageRef.current = '';
    onDone({ reenrolled: true });
  };

  const requestBleTokenWithNonceRetry = async (controller, initialSession) => {
    let activeSession = initialSession;
    const activeKey = Capacitor.getPlatform() === 'android'
      ? await ensureStudentAttendanceDeviceKey({
        apiUrl,
        studentId: user?.roll_number ?? user?.roll_no ?? user?.user_id,
        referenceImageBase64: liveImageRef.current,
      })
      : getActiveDeviceKey();
    const alias = activeKey.alias || `vidyut-checkin-${user?.user_id || 'student'}`;
    const tokenEndpoint = `/sessions/${encodeURIComponent(session.id)}/${isIos ? 'ios-ble-token' : 'android-ble-nonce'}`;

    const fetchFreshSession = async () => {
      const openList = await requestJson(apiUrl, '/student/open-sessions', {
        signal: controller.signal,
        timeoutMs: 15000,
        retryOnTransient: true,
      });
      const refreshed = Array.isArray(openList)
        ? openList.find((item) => item.id === session.id)
        : null;
      if (!refreshed) {
        throw new Error('This attendance session is no longer open.');
      }
      currentSessionRef.current = refreshed;
      return refreshed;
    };

    const expiresMs = Date.parse(activeSession.nonce_expires_at || '');
    const remainingMs = Number.isFinite(expiresMs) ? expiresMs - Date.now() : NaN;
    if (!activeSession.current_nonce || (Number.isFinite(remainingMs) && remainingMs < 45000)) {
      activeSession = await fetchFreshSession();
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const signature = await signDeviceChallenge(alias, activeSession.current_nonce);
      reportBleStatus({
        stage: 'token_request',
        pollStatus: attempt === 0 ? 'Requesting BLE token' : 'Retrying with fresh challenge',
      });
      try {
        return await requestAttendanceApi(apiUrl, tokenEndpoint, {
          method: 'POST',
          signal: controller.signal,
          timeoutMs: 45000,
          body: JSON.stringify({
            session_nonce: activeSession.current_nonce,
            credential: {
              id: alias,
              key_id: activeKey.keyId || undefined,
              signature,
              type: 'ecdsa-device-key',
            },
            live_image_base64: liveImageRef.current,
          }),
        });
      } catch (postError) {
        const msg = String(postError?.message || '').toLowerCase();
        const isExpiredChallenge = attempt === 0
          && (postError?.status === 409 || msg.includes('challenge expired'))
          && !msg.includes('re-enrollment')
          && !msg.includes('upgraded');
        if (!isExpiredChallenge || controller.signal.aborted) {
          throw postError;
        }
        activeSession = await fetchFreshSession();
      }
    }
    throw new Error('The session challenge expired. Please try again.');
  };

  async function confirmDeviceSign(controller) {
    const currentSession = currentSessionRef.current;
    if (!currentSession || !liveImageRef.current) return;
    try {
      const token = await requestBleTokenWithNonceRetry(controller, currentSession);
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
    setFaceCaptured(false);
    setFaceStatus(FACE_CHECK_PROMPT_COPY);
    setError('');
    reportBleStatus(null);
    let timedOut = false;
    try {
      liveImageRef.current = await captureAlignedFaceImage(videoRef.current, setFaceStatus, controller.signal);
      setFaceCaptured(true);
      setFaceStatus(FACE_VERIFIED_SENDING_COPY);

      if (needsFaceUpgrade || isReenrollMode) {
        setPhase('signing');
        await performFaceReenroll(controller);
        return;
      }

      let currentSession = session;
      const initialExpiresMs = Date.parse(currentSession?.nonce_expires_at || '');
      const initialRemainingMs = Number.isFinite(initialExpiresMs) ? initialExpiresMs - Date.now() : NaN;
      if (!currentSession?.current_nonce || (Number.isFinite(initialRemainingMs) && initialRemainingMs < 35000)) {
        currentSession = (await requestJson(apiUrl, '/student/open-sessions', {
          signal: controller.signal,
          timeoutMs: 15000,
          retryOnTransient: true
        }))
          .find((item) => item.id === session.id);
      }
      if (!currentSession) {
        throw new Error('This attendance session is no longer open.');
      }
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
          pollStatus: 'Timed out (45s)',
          error: 'Reverse-BLE check-in timed out after 45 seconds.'
        });
        setError('Reverse-BLE check-in timed out after 45 seconds. Check Bluetooth and tap Retry.');
        setPhase('face');
        setBusy(false);
      }, 45000);
      // ── Silent ECDSA device-key sign (no passkey prompt) ──
      await confirmDeviceSign(controller);
    } catch (checkInError) {
      liveImageRef.current = '';
      currentSessionRef.current = null;
      if (!timedOut && !controller.signal.aborted) {
        const msg = extractErrorMessage(checkInError, 'Could not verify this check-in.');
        if (checkInError?.status === 409 && (msg.toLowerCase().includes('re-enrollment') || msg.toLowerCase().includes('upgraded'))) {
          setNeedsFaceUpgrade(true);
        }
        setError(msg);
        reportBleStatus({ stage: 'error', started: false, pollStatus: 'Failed', error: msg });
      }
      setFaceCaptured(false);
      setPhase('face');
      setFaceStatus(FACE_CHECK_PROMPT_COPY);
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

  const roomName = session?.room_code || session?.beacon?.name || 'classroom';
  const isBroadcasting = bleStatus?.stage === 'advertising';
  const currentStep = isBroadcasting ? 3 : busy && (faceCaptured || phase === 'signing') ? 2 : 1;
  const steps = isReenrollMode || needsFaceUpgrade
    ? [
      { number: 1, label: 'Blink or turn head slightly' },
      { number: 2, label: 'Updating face profile' },
    ]
    : [
      { number: 1, label: 'Blink or turn head slightly' },
      { number: 2, label: 'Verifying' },
      { number: 3, label: `Broadcasting to ${roomName}` },
    ];

  return (
    <div className="av-face-check">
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
      <p className="mb-3 text-xs font-medium text-[var(--text-secondary)]" role="status" aria-live="polite">
        {faceStatus}
      </p>
      <div className="flex items-center gap-4">
        <div className="av-face-camera">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            data-testid="av-camera-video"
            className="h-full w-full object-cover"
            style={{ transform: 'scaleX(-1)' }}
          />
          <span className="av-face-camera-oval" />
        </div>
        <div className="min-w-0 flex-1">
          <ol className="av-face-steps" aria-label="Face check progress" aria-live="polite">
            {steps.map((step) => (
              <li
                key={step.number}
                className={step.number < currentStep ? 'is-complete' : step.number === currentStep ? 'is-current' : ''}
              >
                <span>{step.number}</span>
                <span>{step.label}</span>
                {step.number === 3 && isBroadcasting && (
                  <small>{bleStatus.remainingSeconds ?? 5}s</small>
                )}
              </li>
            ))}
          </ol>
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
        <span>
          {busy
            ? isBroadcasting
              ? `Broadcasting (${bleStatus.remainingSeconds ?? 5}s)…`
              : (faceCaptured || phase === 'signing')
                ? 'Verifying & signing…'
                : 'Detecting blink…'
            : !cameraReady
              ? 'Starting camera…'
              : needsFaceUpgrade
                ? 'Update Face Profile'
                : error
                  ? 'Try again'
                  : 'Start face check'}
        </span>
      </button>
    </div>
  );
}
