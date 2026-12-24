import { apiFetch } from '../api';
import {
  HardwareAuth,
  ensureDeviceKey,
  getActiveDeviceKey,
  getDeviceKeyMetadata,
  signChallenge,
} from './deviceKey.js';

export async function getHardwarePublicKey() {
  const result = await HardwareAuth.generateKeyPair();
  if (!result?.public_key) throw new Error('The device signing key was not returned.');
  return result.public_key;
}

export async function signAttendancePayload(payload) {
  const result = await HardwareAuth.signPayload({ payload });
  if (!result?.signature) throw new Error('The device attendance signature was not returned.');
  return result.signature;
}

export async function getBleKeyAgreementPublicKey() {
  const result = await HardwareAuth.getBleKeyAgreementPublicKey();
  if (!result?.public_key) throw new Error('The hardware BLE key-agreement public key was not returned.');
  return result.public_key;
}

export async function installBleHmacKey(encryptedKey) {
  await HardwareAuth.installBleHmacKey({
    ephemeral_public_key: encryptedKey.ble_key_ephemeral_public_key,
    salt: encryptedKey.ble_key_salt,
    nonce: encryptedKey.ble_key_nonce,
    ciphertext: encryptedKey.ble_key_ciphertext
  });
}

export async function ensureStudentAttendanceDeviceKey({ apiUrl, studentId, referenceImageBase64 }) {
  const normalizedStudentId = String(studentId || '').trim().toUpperCase();
  if (!normalizedStudentId) throw new Error('A student ID is required to bind this device.');

  const alias = `vidyut-checkin-${normalizedStudentId}`;
  const existingAlias = getActiveDeviceKey().alias || alias;
  const existingKey = await getDeviceKeyMetadata(existingAlias);
  if (existingKey) {
    return { alias: existingAlias, keyId: existingKey.keyId };
  }

  const statusResponse = await apiFetch(`${apiUrl}/api/attendance-v2/device/status`, {
    method: 'GET',
    suppressNetworkErrorBanner: true,
  });
  const status = await statusResponse.json().catch(() => ({}));
  if (!statusResponse.ok) {
    throw new Error(status.detail || `Device enrollment status failed (${statusResponse.status}).`);
  }

  if (status.device_locked) {
    const activeAlias = getActiveDeviceKey().alias;
    const existingAlias = activeAlias || alias;
    const existingKey = await getDeviceKeyMetadata(existingAlias);
    if (!existingKey) {
      throw new Error('This account is already bound to another device. Ask Student Onboarding Staff to reset enrollment.');
    }
    return { alias: existingAlias, keyId: existingKey.keyId };
  }
  if (!status.enrollment_window_expires_at) {
    throw new Error('Student device enrollment is closed. Ask Student Onboarding Staff to open a binding window.');
  }
  if (!referenceImageBase64) {
    throw new Error('A verified face image is required to bind this device.');
  }

  const key = await ensureDeviceKey(alias);
  const enrollmentNonce = btoa(`enroll:${key.keyId}`);
  const enrollmentSignature = await signChallenge(alias, enrollmentNonce);
  const blePublicKey = await getBleKeyAgreementPublicKey();
  const registrationResponse = await apiFetch(
    `${apiUrl}/api/attendance-v2/device/enrollment/complete`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challenge_id: key.keyId,
        credential: {
          id: alias,
          key_id: key.keyId,
          public_key_spki_b64: key.publicKeySpkiB64,
          signature: enrollmentSignature,
          enrollment_nonce: enrollmentNonce,
          type: 'ecdsa-device-key',
        },
        reference_image_base64: referenceImageBase64,
        ble_public_key: blePublicKey,
      }),
      suppressNetworkErrorBanner: true,
    },
  );
  const registration = await registrationResponse.json().catch(() => ({}));
  if (!registrationResponse.ok) {
    throw new Error(registration.detail || `Device binding failed (${registrationResponse.status}).`);
  }
  if (!registration.reverse_ble_enabled) {
    throw new Error('The server did not provision Reverse BLE for this device.');
  }
  await installBleHmacKey(registration);
  return { alias, keyId: key.keyId };
}

export async function computeBleAttendanceProof(nonce, rollId) {
  const result = await HardwareAuth.computeBleAttendanceProof({ nonce, roll_id: rollId });
  if (!result?.proof) throw new Error('The hardware BLE attendance proof was not returned.');
  return result.proof;
}

export async function startBleAdvertising(uuid) {
  let timeoutId;
  try {
    const result = await Promise.race([
      HardwareAuth.startBleAdvertising({ uuid }),
      new Promise((_, reject) => {
        timeoutId = window.setTimeout(
          () => reject(new Error('Native BLE advertising timed out waiting for Android BluetoothLeAdvertiser.')),
          10000
        );
      })
    ]);
    return { started: Boolean(result?.started ?? true), uuid: result?.uuid || uuid };
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
  }
}

export async function stopBleAdvertising() {
  await HardwareAuth.stopBleAdvertising();
}

export async function broadcastAttendanceForFiveSeconds(nonce, rollId, { onStatus, signal } = {}) {
  if (!/^[\da-f]{8}$/i.test(String(nonce || ''))) {
    throw new Error('The active attendance session nonce must be 4 bytes.');
  }
  if (!Number.isInteger(rollId) || rollId < 0 || rollId > 0xffffffff) {
    throw new Error('The student roll ID must be an unsigned 32-bit integer.');
  }
  if (signal?.aborted) {
    throw new DOMException('BLE broadcast cancelled.', 'AbortError');
  }
  onStatus?.({ stage: 'starting_advertising', sessionNonce: nonce, rollId, started: false });

  let remainingSeconds = 5;
  let countdownTimerId;
  let abortHandler;
  try {
    const broadcastPromise = HardwareAuth.broadcastAttendanceProof({
      nonce,
      rollId,
      jitterMs: 3500,
      durationMs: 5000,
    });
    const abortPromise = new Promise((_, reject) => {
      if (!signal) return;
      abortHandler = () => {
        void stopBleAdvertising().catch(() => {});
        reject(new DOMException('BLE broadcast cancelled.', 'AbortError'));
      };
      signal.addEventListener('abort', abortHandler, { once: true });
    });

    onStatus?.({
      stage: 'advertising',
      sessionNonce: nonce,
      rollId,
      remainingSeconds,
      started: true,
    });
    countdownTimerId = window.setInterval(() => {
      remainingSeconds = Math.max(1, remainingSeconds - 1);
      onStatus?.({
        stage: 'advertising',
        sessionNonce: nonce,
        rollId,
        remainingSeconds,
        started: true,
      });
    }, 1000);

    const result = await (signal ? Promise.race([broadcastPromise, abortPromise]) : broadcastPromise);
    onStatus?.({
      stage: 'completed',
      sessionNonce: nonce,
      rollId,
      remainingSeconds: 0,
      started: Boolean(result?.started ?? true),
    });
    return {
      started: Boolean(result?.started ?? true),
      completed: Boolean(result?.completed ?? true),
    };
  } catch (advError) {
    onStatus?.({
      stage: 'error',
      sessionNonce: nonce,
      rollId,
      started: false,
      error: advError?.message || 'BLE advertising failed to start.',
    });
    throw advError;
  } finally {
    if (countdownTimerId !== undefined) window.clearInterval(countdownTimerId);
    if (signal && abortHandler) signal.removeEventListener('abort', abortHandler);
  }
}

export async function broadcastIosAttendanceForFiveSeconds(sessionNonce, rollId, attendanceToken, { onStatus, signal } = {}) {
  if (!/^[\da-f]{8}$/i.test(String(sessionNonce || ''))) {
    throw new Error('The active attendance session nonce must be 4 bytes.');
  }
  if (!/^[\da-f]{16}$/i.test(String(attendanceToken || ''))) {
    throw new Error('The server-issued attendance token must be 8 bytes.');
  }
  if (!Number.isInteger(rollId) || rollId < 0 || rollId > 0xffffffff) {
    throw new Error('The student roll ID must be an unsigned 32-bit integer.');
  }
  if (signal?.aborted) {
    throw new DOMException('BLE broadcast cancelled.', 'AbortError');
  }
  onStatus?.({ stage: 'starting_advertising', sessionNonce, rollId, started: false });

  let remainingSeconds = 5;
  let countdownTimerId;
  let abortHandler;
  try {
    const broadcastPromise = HardwareAuth.broadcastIosAttendanceProof({
      sessionNonce,
      rollId,
      attendanceToken,
      jitterMs: 3500,
      durationMs: 5000,
    });
    const abortPromise = new Promise((_, reject) => {
      if (!signal) return;
      abortHandler = () => {
        void stopBleAdvertising().catch(() => {});
        reject(new DOMException('BLE broadcast cancelled.', 'AbortError'));
      };
      signal.addEventListener('abort', abortHandler, { once: true });
    });

    onStatus?.({
      stage: 'advertising',
      sessionNonce,
      rollId,
      remainingSeconds,
      started: true,
    });
    countdownTimerId = window.setInterval(() => {
      remainingSeconds = Math.max(1, remainingSeconds - 1);
      onStatus?.({
        stage: 'advertising',
        sessionNonce,
        rollId,
        remainingSeconds,
        started: true,
      });
    }, 1000);

    const result = await (signal ? Promise.race([broadcastPromise, abortPromise]) : broadcastPromise);
    onStatus?.({
      stage: 'completed',
      sessionNonce,
      rollId,
      remainingSeconds: 0,
      started: Boolean(result?.started ?? true),
    });
    return {
      started: Boolean(result?.started ?? true),
      completed: Boolean(result?.completed ?? true),
    };
  } catch (advError) {
    onStatus?.({
      stage: 'error',
      sessionNonce,
      rollId,
      started: false,
      error: advError?.message || 'BLE advertising failed to start.',
    });
    throw advError;
  } finally {
    if (countdownTimerId !== undefined) window.clearInterval(countdownTimerId);
    if (signal && abortHandler) signal.removeEventListener('abort', abortHandler);
  }
}
