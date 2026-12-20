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
  getBleKeyAgreementPublicKey,
  installBleHmacKey,
} from '../../utils/hardwareAuth.js';
import {
  enrollDeviceKey,
  signChallenge as signDeviceChallenge,
} from '../../utils/deviceKey.js';
import {
  STATUS_POLL_TIMEOUT_MS,
  captureAlignedFaceImage,
  isTransientRequestError,
  requestJson,
  useDismissSheet,
} from './attendanceApi';

export function DeviceEnrollment({ apiUrl, onComplete, onClose }) {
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
