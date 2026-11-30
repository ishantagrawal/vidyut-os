import { attendanceUuidFromProof } from './reverseBle.ts';
import { registerPlugin } from '@capacitor/core';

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
  onStatus?.({
    stage: 'advertising',
    sessionNonce: nonce,
    rollId,
    uuid: advResult.uuid || uuid,
    started: Boolean(advResult.started)
  });
  try {
    await waitWithAbort(5000, signal);
  } finally {
    await stopBleAdvertising().catch(() => {});
  }
  onStatus?.({
    stage: 'completed',
    sessionNonce: nonce,
    rollId,
    uuid: advResult.uuid || uuid,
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
  onStatus?.({
    stage: 'advertising',
    sessionNonce,
    rollId,
    uuid: advResult.uuid || uuid,
    started: Boolean(advResult.started)
  });
  try {
    await waitWithAbort(5000, signal);
  } finally {
    await stopBleAdvertising().catch(() => {});
  }
  onStatus?.({
    stage: 'completed',
    sessionNonce,
    rollId,
    uuid: advResult.uuid || uuid,
    started: Boolean(advResult.started)
  });
  return { uuid: advResult.uuid || uuid, started: Boolean(advResult.started) };
}
