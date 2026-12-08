/**
 * deviceKey.js – Silent ECDSA P-256 device-key helper.
 *
 * On the Android APK  → delegates to window.VidyutDeviceKey (JavascriptInterface
 *                        backed by Android Keystore hardware-backed, non-exportable key).
 * On web browsers     → non-extractable WebCrypto key pair stored in IndexedDB.
 *
 * Public API
 *   enrollDeviceKey(alias)   → { keyId: string, publicKeySpkiB64: string }
 *   signChallenge(alias, challengeB64) → base64url ECDSA-P256-SHA256 signature
 *   hasDeviceKey(alias)      → boolean
 */

const IDB_DB_NAME = 'vidyut-device-keys';
const IDB_STORE   = 'ecdsa-keys';
const IDB_VERSION = 1;
const ACTIVE_ALIAS_KEY = 'vidyut_device_key_alias';
const ACTIVE_KEY_ID_KEY = 'vidyut_device_key_id';

function saveActiveKeyMeta(alias, keyId) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ACTIVE_ALIAS_KEY, alias);
      localStorage.setItem(ACTIVE_KEY_ID_KEY, keyId);
    }
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

export function getActiveDeviceKey() {
  try {
    if (typeof localStorage !== 'undefined') {
      const alias = localStorage.getItem(ACTIVE_ALIAS_KEY) || '';
      const keyId = localStorage.getItem(ACTIVE_KEY_ID_KEY) || '';
      if (alias || keyId) return { alias, keyId };
    }
  } catch {
    // Ignore storage errors.
  }
  return { alias: '', keyId: '' };
}

// ── IndexedDB helpers ──────────────────────────────────────────────────────────

function openIdb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_DB_NAME, IDB_VERSION);
    req.onupgradeneeded = (event) => {
      event.target.result.createObjectStore(IDB_STORE);
    };
    req.onsuccess = (event) => resolve(event.target.result);
    req.onerror   = (event) => reject(event.target.error);
  });
}

async function idbGet(db, key) {
  return new Promise((resolve, reject) => {
    const tx  = db.transaction(IDB_STORE, 'readonly');
    const req = tx.objectStore(IDB_STORE).get(key);
    req.onsuccess = (event) => resolve(event.target.result ?? null);
    req.onerror   = (event) => reject(event.target.error);
  });
}

async function idbPut(db, key, value) {
  return new Promise((resolve, reject) => {
    const tx  = db.transaction(IDB_STORE, 'readwrite');
    const req = tx.objectStore(IDB_STORE).put(value, key);
    req.onsuccess = () => resolve();
    req.onerror   = (event) => reject(event.target.error);
  });
}

// ── Base64 helpers ─────────────────────────────────────────────────────────────

function bufToB64url(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ── Android Keystore bridge ────────────────────────────────────────────────────

function hasAndroidBridge() {
  return typeof window !== 'undefined' && typeof window.VidyutDeviceKey === 'object' && window.VidyutDeviceKey !== null;
}

async function androidEnroll(alias) {
  const result = await Promise.resolve().then(() => window.VidyutDeviceKey.enrollKey(alias));
  const parsed = typeof result === 'string' ? JSON.parse(result) : result;
  if (parsed?.error) throw new Error(parsed.error);
  if (!parsed?.keyId || !parsed?.publicKeySpkiB64) {
    throw new Error('Android device key bridge returned an invalid enrollment payload.');
  }
  saveActiveKeyMeta(alias, parsed.keyId);
  return { keyId: parsed.keyId, publicKeySpkiB64: parsed.publicKeySpkiB64 };
}

async function androidSign(alias, challenge) {
  const raw = await Promise.resolve().then(() => window.VidyutDeviceKey.signChallenge(alias, String(challenge)));
  const parsed = typeof raw === 'string' && raw.trim().startsWith('{') ? JSON.parse(raw) : raw;
  if (parsed?.error) throw new Error(parsed.error);
  const signature = typeof parsed === 'string' ? parsed : parsed?.signature;
  if (!signature) throw new Error('Android device key bridge returned an empty signature.');
  return signature;
}

async function androidHasKey(alias) {
  try {
    const result = await Promise.resolve().then(() => window.VidyutDeviceKey.hasKey(alias));
    const parsed = typeof result === 'string' ? JSON.parse(result) : result;
    return Boolean(parsed?.exists ?? parsed);
  } catch {
    return false;
  }
}

async function androidGetKeyMetadata(alias) {
  const raw = await Promise.resolve().then(() => window.VidyutDeviceKey.getKeyMetadata(alias));
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (parsed?.error) throw new Error(parsed.error);
  if (!parsed?.exists) return null;
  if (!parsed.keyId || !parsed.publicKeySpkiB64) {
    throw new Error('Android device key bridge returned incomplete key metadata.');
  }
  saveActiveKeyMeta(alias, parsed.keyId);
  return { keyId: parsed.keyId, publicKeySpkiB64: parsed.publicKeySpkiB64 };
}

// ── WebCrypto + IndexedDB fallback ─────────────────────────────────────────────

const ALGO = { name: 'ECDSA', namedCurve: 'P-256' };

async function webEnroll(alias) {
  const keyPair = await crypto.subtle.generateKey(ALGO, false, ['sign', 'verify']);
  const spki    = await crypto.subtle.exportKey('spki', keyPair.publicKey);
  const spkiB64 = bufToB64url(spki);

  // Derive a stable keyId from the SPKI fingerprint.
  const digest = await crypto.subtle.digest('SHA-256', spki);
  const keyId  = bufToB64url(digest).slice(0, 32);

  const db = await openIdb();
  await idbPut(db, alias, { privateKey: keyPair.privateKey, publicKey: keyPair.publicKey, keyId, spkiB64 });
  db.close();
  saveActiveKeyMeta(alias, keyId);
  return { keyId, publicKeySpkiB64: spkiB64 };
}

async function webSign(alias, challenge) {
  const db  = await openIdb();
  const rec = await idbGet(db, alias);
  db.close();
  if (!rec) throw new Error(`Device key not found for alias "${alias}". Re-enroll this device.`);
  const challengeBytes = new TextEncoder().encode(String(challenge));
  const sigBuf = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, rec.privateKey, challengeBytes);
  return bufToB64url(sigBuf);
}

async function webHasKey(alias) {
  try {
    const db  = await openIdb();
    const rec = await idbGet(db, alias);
    db.close();
    return rec !== null;
  } catch {
    return false;
  }
}

async function webGetKeyMetadata(alias) {
  const db = await openIdb();
  const record = await idbGet(db, alias);
  db.close();
  if (!record) return null;
  saveActiveKeyMeta(alias, record.keyId);
  return { keyId: record.keyId, publicKeySpkiB64: record.spkiB64 };
}

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Generate (or regenerate) an ECDSA P-256 device key pair for `alias`.
 * Returns { keyId, publicKeySpkiB64 } where publicKeySpkiB64 is a standard
 * base64 (not base64url) DER SPKI-encoded public key.
 */
export async function enrollDeviceKey(alias) {
  if (hasAndroidBridge()) return androidEnroll(alias);
  return webEnroll(alias);
}

export async function getDeviceKeyMetadata(alias) {
  if (hasAndroidBridge()) return androidGetKeyMetadata(alias);
  return webGetKeyMetadata(alias);
}

export async function ensureDeviceKey(alias) {
  const existing = await getDeviceKeyMetadata(alias);
  return existing || enrollDeviceKey(alias);
}

/**
 * Sign `challengeB64` (base64url-encoded bytes) with the stored key for `alias`.
 * Returns the signature as a base64url string (raw P-1363 IEEE r||s on WebCrypto;
 * ASN.1 DER from Android – the backend accepts both).
 */
export async function signChallenge(alias, challengeB64) {
  if (hasAndroidBridge()) return androidSign(alias, challengeB64);
  return webSign(alias, challengeB64);
}

/**
 * Returns true if a device key already exists for `alias`.
 */
export async function hasDeviceKey(alias) {
  if (hasAndroidBridge()) return androidHasKey(alias);
  return webHasKey(alias);
}
