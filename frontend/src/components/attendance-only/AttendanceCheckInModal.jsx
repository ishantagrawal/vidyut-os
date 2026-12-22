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
import { Icon } from '../ui/DesignSystem';
import {
  STATUS_POLL_TIMEOUT_MS,
  captureAlignedFaceImage,
  requestAttendanceApi,
  requestJson,
  useDismissSheet,
} from './attendanceApi';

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
  const [faceCaptured, setFaceCaptured] = useState(false);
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
      setFaceStatus('Refreshing session challenge…');
      activeSession = await fetchFreshSession();
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      setFaceStatus("Signing attendance challenge with this device\u2019s key\u2026");
      const signature = await signDeviceChallenge(alias, activeSession.current_nonce);
      setFaceStatus('Device key confirmed. Matching your face with the enrolled reference…');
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
          && (postError?.status === 409 || msg.includes('challenge expired'));
        if (!isExpiredChallenge || controller.signal.aborted) {
          throw postError;
        }
        setFaceStatus('Refreshing session challenge…');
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
    setFaceCaptured(false);
    setError('');
    reportBleStatus(null);
    let timedOut = false;
    try {
      liveImageRef.current = await captureAlignedFaceImage(videoRef.current, setFaceStatus, controller.signal);
      setFaceCaptured(true);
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
        setError(msg);
        reportBleStatus({ stage: 'error', started: false, pollStatus: 'Failed', error: msg });
      }
      setFaceCaptured(false);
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
    const isBleBroadcasting = bleStatus?.stage === 'advertising' || bleStatus?.stage === 'starting_advertising';
    const inlineStatus = isBroadcasting
      ? `Broadcasting to ${roomName}… ${bleStatus.remainingSeconds ?? 5}s`
      : busy
        ? (faceStatus || 'Checking attendance…')
        : error
          ? 'Check-in needs another try.'
          : 'Center your face and blink once to continue.';
    const inlineSubtitle = isBleBroadcasting
      ? 'Keep the app open while your phone broadcasts to the classroom beacon.'
      : faceCaptured
        ? 'Face captured — verifying with server, you can lower your phone.'
        : 'Keep your face centered in the preview.';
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
              {inlineSubtitle}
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
