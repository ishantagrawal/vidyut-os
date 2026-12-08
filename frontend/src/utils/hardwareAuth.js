import { attendanceUuidFromProof } from './reverseBle.ts';
import { registerPlugin } from '@capacitor/core';
import { apiFetch } from '../api';
import {
  ensureDeviceKey,
  getActiveDeviceKey,
  getDeviceKeyMetadata,
  signChallenge,
} from './deviceKey.js';

const HardwareAuth = registerPlugin('HardwareAuth');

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

  const statusResponse = await apiFetch(`${apiUrl}/api/attendance-v2/device/status`, {
    method: 'GET',
    suppressNetworkErrorBanner: true,
  });
  const status = await statusResponse.json().catch(() => ({}));
  if (!statusResponse.ok) {
    throw new Error(status.detail || `Device enrollment status failed (${statusResponse.status}).`);
  }

  const alias = `vidyut-checkin-${normalizedStudentId}`;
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

function waitWithAbort(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('BLE broadcast cancelled.', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    let onAbort;
    const timerId = window.setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      onAbort = () => {
        window.clearTimeout(timerId);
        reject(new DOMException('BLE broadcast cancelled.', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export async function broadcastAttendanceForFiveSeconds(nonce, rollId, { onStatus, signal } = {}) {
  onStatus?.({ stage: 'computing_proof', sessionNonce: nonce, rollId, started: false });
  const delay = Math.floor(Math.random() * 1501);
  await waitWithAbort(delay, signal);
  const proof = await computeBleAttendanceProof(nonce, rollId);
  const proofBytes = Uint8Array.from(proof.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16));
  const nonceBytes = Uint8Array.from(nonce.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16));
  const uuid = attendanceUuidFromProof(nonceBytes, rollId, proofBytes);
  onStatus?.({ stage: 'starting_advertising', sessionNonce: nonce, rollId, uuid, started: false });
  let advResult;
  try {
    advResult = await startBleAdvertising(uuid);
  } catch (advError) {
    onStatus?.({
      stage: 'error',
      sessionNonce: nonce,
      rollId,
      uuid,
      started: false,
      error: advError?.message || 'BLE advertising failed to start.'
    });
    throw advError;
  }
  let remainingSeconds = 5;
  try {
    while (remainingSeconds > 0) {
      onStatus?.({
        stage: 'advertising',
        sessionNonce: nonce,
        rollId,
        uuid: advResult.uuid || uuid,
        remainingSeconds,
        started: Boolean(advResult.started)
      });
      await waitWithAbort(1000, signal);
      remainingSeconds -= 1;
    }
  } finally {
    await stopBleAdvertising().catch(() => {});
  }
  onStatus?.({
    stage: 'completed',
    sessionNonce: nonce,
    rollId,
    uuid: advResult.uuid || uuid,
    remainingSeconds: 0,
    started: Boolean(advResult.started)
  });
  return { uuid: advResult.uuid || uuid, started: Boolean(advResult.started) };
}

export async function broadcastIosAttendanceForFiveSeconds(sessionNonce, rollId, attendanceToken, { onStatus, signal } = {}) {
  if (!/^[\da-f]{8}$/i.test(sessionNonce)) {
    throw new Error('The active attendance session nonce must be 4 bytes.');
  }
  if (!/^[\da-f]{16}$/i.test(attendanceToken)) {
    throw new Error('The server-issued attendance token must be 8 bytes.');
  }
  onStatus?.({ stage: 'computing_proof', sessionNonce, rollId, started: false });
  const nonceBytes = Uint8Array.from(
    sessionNonce.match(/.{2}/g),
    (byte) => Number.parseInt(byte, 16)
  );
  const tokenBytes = Uint8Array.from(
    attendanceToken.match(/.{2}/g),
    (byte) => Number.parseInt(byte, 16)
  );
  const uuid = attendanceUuidFromProof(nonceBytes, rollId, tokenBytes);
  const delay = Math.floor(Math.random() * 1501);
  await waitWithAbort(delay, signal);
  onStatus?.({ stage: 'starting_advertising', sessionNonce, rollId, uuid, started: false });
  let advResult;
  try {
    advResult = await startBleAdvertising(uuid);
  } catch (advError) {
    onStatus?.({
      stage: 'error',
      sessionNonce,
      rollId,
      uuid,
      started: false,
      error: advError?.message || 'BLE advertising failed to start.'
    });
    throw advError;
  }
  let remainingSeconds = 5;
  try {
    while (remainingSeconds > 0) {
      onStatus?.({
        stage: 'advertising',
        sessionNonce,
        rollId,
        uuid: advResult.uuid || uuid,
        remainingSeconds,
        started: Boolean(advResult.started)
      });
      await waitWithAbort(1000, signal);
      remainingSeconds -= 1;
    }
  } finally {
    await stopBleAdvertising().catch(() => {});
  }
  onStatus?.({
    stage: 'completed',
    sessionNonce,
    rollId,
    uuid: advResult.uuid || uuid,
    remainingSeconds: 0,
    started: Boolean(advResult.started)
  });
  return { uuid: advResult.uuid || uuid, started: Boolean(advResult.started) };
}
