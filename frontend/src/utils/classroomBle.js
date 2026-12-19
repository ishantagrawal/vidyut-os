import { Capacitor, registerPlugin } from '@capacitor/core';

const ClassroomBlePlugin = registerPlugin('ClassroomBle');
const SIMULATOR_KEY = 'vidyut_classroom_ble_simulator_v1';

const DEMO_BEACON = {
  deviceAddress: 'SIMULATOR:CLASSROOM-01',
  room_id: 'Room-101',
  beacon_code: 'SIM10101',
  state: 'IDLE',
  sessionId: '0000000000000000',
  rollingNonce: 'a1b2c3d4',
  checkedInCount: 0,
  rssi: -54,
  timeSynced: true,
  simulated: true,
};

function isNative() {
  return Capacitor.isNativePlatform?.()
    && Capacitor.isPluginAvailable?.('ClassroomBle');
}

function readSimulator() {
  try {
    return JSON.parse(localStorage.getItem(SIMULATOR_KEY) || '{}');
  } catch {
    return {};
  }
}

function writeSimulator(value) {
  localStorage.setItem(SIMULATOR_KEY, JSON.stringify(value));
}

function randomHex(bytes) {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return Array.from(buffer, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function isRealRssi(rssi) {
  return typeof rssi === 'number' && Number.isFinite(rssi) && rssi > -127 && rssi <= 0;
}

export function formatBeaconRssi(rssi) {
  return isRealRssi(rssi) ? `${rssi} dBm` : 'Signal N/A';
}

export function hasLiveBleScanSupport() {
  return Boolean(isNative());
}

export function hasBluetoothPairSupport() {
  return false;
}

export const BEACON_RETENTION_MS = 20000;

export function mergeRetainedBeacons(
  previousBeacons = [],
  scannedBeacons = [],
  now = Date.now(),
  retentionMs = BEACON_RETENTION_MS,
  pinnedAddresses = [],
) {
  const pinned = new Set(pinnedAddresses.filter(Boolean));
  const byAddress = new Map();
  for (const beacon of previousBeacons) {
    if (!beacon?.deviceAddress) continue;
    const seenAt = Number(beacon.lastSeenAt || 0);
    if (pinned.has(beacon.deviceAddress) || (seenAt > 0 && now - seenAt <= retentionMs)) {
      byAddress.set(beacon.deviceAddress, beacon);
    }
  }
  for (const beacon of scannedBeacons) {
    if (!beacon?.deviceAddress) continue;
    const previous = byAddress.get(beacon.deviceAddress);
    byAddress.set(beacon.deviceAddress, {
      ...(previous || {}),
      ...beacon,
      rssi: isRealRssi(beacon.rssi) ? beacon.rssi : (previous?.rssi ?? null),
      lastSeenAt: Number(beacon.lastSeenAt || 0) || now,
    });
  }
  return Array.from(byAddress.values());
}

function normalizeRoomDeviceName(name) {
  return String(name || '').trim().replace(/^Vidyut-/i, '');
}

function getNativeScanError(error) {
  const message = String(error?.message || error || '');
  if (/nearby devices/i.test(message)) {
    return new Error('Nearby Devices permission was denied. Allow it in Android Settings to scan room beacons.');
  }
  if (/location permission/i.test(message)) {
    return new Error('Location permission is required for BLE scanning on Android 11 and older.');
  }
  if (/permission/i.test(message)) {
    return new Error('Bluetooth permission is required to scan and connect to room beacons.');
  }
  if (/bluetooth.*(?:off|unavailable|turned off)/i.test(message)) {
    return new Error('Bluetooth is off or unavailable. Turn on Bluetooth and try again; GPS/Location is not required on Android 12+.');
  }
  return error;
}

export async function scanClassroomBeacons({ durationMs = 5000, allowSimulator = true } = {}) {
  if (isNative()) {
    let result;
    try {
      result = await ClassroomBlePlugin.scanClassroomBeacons({ durationMs });
    } catch (error) {
      throw getNativeScanError(error);
    }
    const now = Date.now();
    return {
      ...result,
      beacons: (result?.beacons || []).map((beacon) => {
        const reportedName = beacon.deviceName || beacon.room_id || '';
        return {
          ...beacon,
          room_id: normalizeRoomDeviceName(beacon.room_id),
          deviceName: beacon.deviceName || reportedName || undefined,
          rssi: isRealRssi(beacon.rssi) ? beacon.rssi : null,
          lastSeenAt: Number(beacon.lastSeenAt || 0) || now,
        };
      }),
    };
  }
  if (!allowSimulator) return { beacons: [], scanUnsupported: true };
  const simulator = readSimulator();
  return {
    beacons: [{
      ...DEMO_BEACON,
      ...(simulator.beacon || {}),
      rssi: -54,
      lastSeenAt: Date.now(),
    }],
    simulated: true,
  };
}

export async function pairClassroomBeacon() {
  if (!isNative()) {
    throw new Error('Classroom beacon pairing is available only in the Vidyut OS Android app.');
  }
  return scanClassroomBeacons({ durationMs: 3500, allowSimulator: false });
}

export async function syncBeaconClock({ deviceAddress, epochSec = Math.floor(Date.now() / 1000) }) {
  if (!deviceAddress || String(deviceAddress).startsWith('SIMULATOR:')) {
    return { ok: true, simulated: true, epoch_sec: epochSec };
  }
  if (!isNative()) throw new Error('Classroom beacon time sync is available only in the Vidyut OS Android app.');
  return ClassroomBlePlugin.syncBeaconClock({ deviceAddress, epochSec });
}

export async function scanAdminBeacons({ durationMs = 5000 } = {}) {
  if (!isNative()) {
    throw new Error('Classroom beacon scanning is available only in the Vidyut OS Android app.');
  }
  return scanClassroomBeacons({ durationMs, allowSimulator: false });
}

export async function startClassroomSession(options) {
  if (isNative()) {
    return ClassroomBlePlugin.startClassroomSession({
      ...options,
      epochSec: Math.floor(Date.now() / 1000),
    });
  }
  const simulator = readSimulator();
  const beacon = {
    ...DEMO_BEACON,
    state: 'ACTIVE',
    sessionId: options.sessionId,
    checkedInCount: 0,
    rssi: -54,
  };
  writeSimulator({ ...simulator, beacon, records: [] });
  return { confirmed: true, rssi: beacon.rssi, simulated: true };
}

export async function submitStudentCheckIn(options) {
  if (isNative()) return ClassroomBlePlugin.submitStudentCheckIn(options);
  const simulator = readSimulator();
  const beacon = simulator.beacon || DEMO_BEACON;
  if (beacon.state !== 'ACTIVE' || beacon.sessionId !== options.sessionId) {
    throw new Error('The simulator beacon has no matching active classroom session.');
  }
  const record = {
    roll_no: options.rollNo,
    device_key_hash: randomHex(16),
    session_id: options.sessionId,
    rolling_nonce: options.rollingNonce,
    offset_sec: 0,
    rssi: -54,
    flags: 0,
    beacon_sig: randomHex(16),
    record_payload: randomHex(48),
    simulated: true,
  };
  writeSimulator({
    ...simulator,
    beacon: { ...beacon, checkedInCount: Number(beacon.checkedInCount || 0) + 1 },
    records: [...(simulator.records || []), record],
  });
  return { receipt: randomHex(32), device_key_hash: record.device_key_hash, rssi: -54, simulated: true };
}

export async function endAndDumpClassroomSession(options) {
  if (isNative()) {
    return ClassroomBlePlugin.endAndDumpClassroomSession({
      ...options,
      epochSec: Math.floor(Date.now() / 1000),
    });
  }
  const simulator = readSimulator();
  const records = simulator.records || [];
  writeSimulator({ beacon: { ...DEMO_BEACON, state: 'IDLE', checkedInCount: 0 }, records: [] });
  return {
    sessionId: options.sessionId,
    count: records.length,
    records,
    rawPayload: '',
    rssi: -54,
    simulated: true,
  };
}

export async function writeReverseBeaconActivation({
  deviceAddress,
  activationPayload,
  minRssi = -80,
}) {
  if (!isNative()) throw new Error('Room activation requires the Vidyut OS Android app.');
  return ClassroomBlePlugin.writeReverseBeaconActivation({
    deviceAddress,
    activationPayload: JSON.stringify(activationPayload),
    minRssi,
  });
}

export async function readReverseBeaconBatch({
  deviceAddress,
  sessionId,
  sessionNonce,
  minRssi = -80,
  stopChain = false,
}) {
  if (!isNative()) throw new Error('Room batch sync requires the Vidyut OS Android app.');
  const result = await ClassroomBlePlugin.readReverseBeaconBatch({
    deviceAddress,
    sessionId,
    sessionNonce,
    minRssi,
    stopChain,
  });
  let batch;
  try {
    batch = JSON.parse(result.batchJson);
  } catch (error) {
    throw new Error('The room ESP32 returned invalid batch JSON.', { cause: error });
  }
  const beaconsMask = Number.isFinite(Number(batch.beacons_mask))
    ? Number(batch.beacons_mask)
    : (Number.isFinite(Number(result.beacons_mask)) ? Number(result.beacons_mask) : 1);
  return { ...batch, beacons_mask: beaconsMask, rssi: result.rssi };
}

export async function addClassroomBleListener(eventName, listener) {
  if (!isNative() || typeof ClassroomBlePlugin.addListener !== 'function') {
    return { remove: async () => {} };
  }
  return ClassroomBlePlugin.addListener(eventName, listener);
}

export async function startBatchReadyListener({ deviceAddress, minRssi = -80 }) {
  if (!isNative() || !deviceAddress) return { listening: false };
  return ClassroomBlePlugin.startBatchReadyListener({ deviceAddress, minRssi });
}

export async function stopBatchReadyListener() {
  if (!isNative()) return { stopped: true };
  return ClassroomBlePlugin.stopBatchReadyListener();
}

export async function acknowledgeReverseBeaconBatch({
  deviceAddress,
  sessionId,
  sessionNonce,
  batchAckSig,
  minRssi = -80,
}) {
  if (!isNative()) throw new Error('Room batch acknowledgement requires the Vidyut OS Android app.');
  return ClassroomBlePlugin.acknowledgeReverseBeaconBatch({
    deviceAddress,
    sessionId,
    sessionNonce,
    batchAckSig,
    minRssi,
  });
}

export async function sendAdminBeaconCommand({
  deviceAddress = '',
  signedPayload,
  getSignedPayload,
  minRssi = -68,
} = {}) {
  if (!isNative()) {
    throw new Error('Beacon administration is available only in the Vidyut OS Android app.');
  }
  const payload = signedPayload || await getSignedPayload?.();
  if (!payload || typeof payload !== 'object') {
    throw new Error('A signed beacon admin command is required.');
  }
  return ClassroomBlePlugin.sendAdminBeaconCommand({
    deviceAddress,
    signedPayload: JSON.stringify({
      ...payload,
      epoch_sec: payload.epoch_sec || Math.floor(Date.now() / 1000),
    }),
    minRssi,
  });
}
