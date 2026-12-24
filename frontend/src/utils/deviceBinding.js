import { Preferences } from '@capacitor/preferences';
import { apiFetch } from '../api';
import {
  getActiveDeviceKey,
  hasDeviceKey,
  signChallenge,
} from './deviceKey';

function bindingStorageKey(user) {
  const collegeId = user?.college_id || 'college';
  const studentId = user?.user_id || 'student';
  return `vidyut_device_binding_${collegeId}_${studentId}`;
}

export async function getOrCreateDeviceBindingToken(user) {
  const key = bindingStorageKey(user);
  const stored = await Preferences.get({ key });
  if (stored.value && /^[a-f0-9]{64}$/i.test(stored.value)) {
    return stored.value.toLowerCase();
  }

  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  await Preferences.set({ key, value: token });
  return token;
}

export async function getDeviceBindingToken(user) {
  const stored = await Preferences.get({ key: bindingStorageKey(user) });
  return stored.value && /^[a-f0-9]{64}$/i.test(stored.value)
    ? stored.value.toLowerCase()
    : null;
}

export async function getLocalDeviceKey() {
  const activeKey = getActiveDeviceKey();
  if (!activeKey.alias || !activeKey.keyId || !(await hasDeviceKey(activeKey.alias))) {
    return null;
  }
  return activeKey;
}

export async function hasLocalDeviceKey() {
  return Boolean(await getLocalDeviceKey());
}

export function isServerDeviceBindingConfirmed(user, localDeviceKey) {
  if (!localDeviceKey?.keyId) return false;
  return user?.device_bound === true
    || user?.approved_device_key_id === localDeviceKey.keyId;
}

export async function resyncDeviceBinding({ apiUrl, user }) {
  const localDeviceKey = await getLocalDeviceKey();
  if (!localDeviceKey) {
    throw new Error('No local device key was found. Set up this phone before syncing its binding.');
  }

  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const nonce = Array.from(randomBytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const studentId = String(user?.user_id || '').trim().toUpperCase();
  if (!studentId) throw new Error('Student account information is unavailable.');
  const challenge = `device-enrollment-resync:${studentId}:${localDeviceKey.keyId}:${nonce}`;
  const signature = await signChallenge(localDeviceKey.alias, challenge);
  const response = await apiFetch(`${apiUrl}/api/student/device-enrollment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      key_id: localDeviceKey.keyId,
      nonce,
      signature,
    }),
    suppressNetworkErrorBanner: true,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.detail || `Device binding sync failed (${response.status}).`);
  }
  if (data.device_bound !== true || data.approved_device_key_id !== localDeviceKey.keyId) {
    throw new Error('The server could not confirm this local device key.');
  }
  return data;
}
