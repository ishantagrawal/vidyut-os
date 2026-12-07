import { Capacitor, registerPlugin } from '@capacitor/core';

const ClassroomBlePlugin = registerPlugin('ClassroomBle');
const SIMULATOR_KEY = 'vidyut_classroom_ble_simulator_v1';
const CLASSROOM_SERVICE_UUID = '4fafc201-1fb5-459e-8fcc-c5c9c331914b';
const ADMIN_CHARACTERISTIC_UUID = '6e400004-b5a3-f393-e0a9-e50e24dcca9e';
const DEMO_BEACON = {
  deviceAddress: 'SIMULATOR:CLASSROOM-01',
  room_id: 'LHC-101',
  state: 'IDLE',
  sessionId: '0000000000000000',
  rollingNonce: 'a1b2c3d4',
  checkedInCount: 0,
  rssi: -54,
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

export const BEACON_RETENTION_MS = 20000;

export function mergeRetainedBeacons(
  previousBeacons = [],
  scannedBeacons = [],
  now = Date.now(),
  retentionMs = BEACON_RETENTION_MS,
) {
  const byAddress = new Map();
  for (const beacon of previousBeacons) {
    if (!beacon?.deviceAddress) continue;
    const seenAt = Number(beacon.lastSeenAt || 0);
    if (seenAt > 0 && now - seenAt <= retentionMs) {
      byAddress.set(beacon.deviceAddress, beacon);
    }
  }
  for (const beacon of scannedBeacons) {
    if (!beacon?.deviceAddress) continue;
    byAddress.set(beacon.deviceAddress, {
      ...beacon,
      lastSeenAt: Number(beacon.lastSeenAt || 0) || now,
    });
  }
  return Array.from(byAddress.values());
}

export async function scanClassroomBeacons({ durationMs = 5000 } = {}) {
  const now = Date.now();
  if (isNative()) {
    const result = await ClassroomBlePlugin.scanClassroomBeacons({ durationMs });
    return {
      ...result,
      beacons: (result?.beacons || []).map((beacon) => ({
        ...beacon,
        lastSeenAt: Number(beacon.lastSeenAt || 0) || now,
      })),
    };
  }
  const simulator = readSimulator();
  return {
    beacons: [{
      ...DEMO_BEACON,
      ...(simulator.beacon || {}),
      rssi: -54,
      lastSeenAt: now,
    }],
    simulated: true,
  };
}

export async function scanAdminBeacons({ durationMs = 5000 } = {}) {
  const now = Date.now();
  if (isNative()) {
    const result = await ClassroomBlePlugin.scanClassroomBeacons({ durationMs });
    return {
      ...result,
      beacons: (result?.beacons || []).map((beacon) => ({
        ...beacon,
        lastSeenAt: Number(beacon.lastSeenAt || 0) || now,
      })),
    };
  }
  if (!navigator.bluetooth?.requestLEScan) {
    throw new Error('Live BLE scanning is unavailable in this browser. Use Chrome or Edge with Web Bluetooth enabled; you can still select a beacon from the connection picker when sending a command.');
  }
  const beacons = new Map();
  const onAdvertisement = (event) => {
    const data = event.manufacturerData?.get(0xffff);
    if (!data) return;
    const frame = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (frame.length < 15 || (frame[0] >>> 6) !== 1) return;
    const roomLength = frame[0] & 0x0f;
    if (roomLength > 12 || frame.length !== 15 + roomLength) return;
    const sessionOffset = 1 + roomLength;
    const nonceOffset = sessionOffset + 8;
    const countOffset = nonceOffset + 4;
    const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    beacons.set(event.device.id, {
      deviceAddress: `WEB:${event.device.id}`,
      room_id: new TextDecoder().decode(frame.subarray(1, sessionOffset)),
      state: (frame[0] & 0x20) !== 0 ? 'ACTIVE' : 'IDLE',
      sessionId: hex(frame.subarray(sessionOffset, nonceOffset)),
      rollingNonce: hex(frame.subarray(nonceOffset, countOffset)),
      checkedInCount: frame[countOffset] | (frame[countOffset + 1] << 8),
      rssi: event.rssi,
      lastSeenAt: Date.now(),
    });
  };
  let scan;
  try {
    navigator.bluetooth.addEventListener('advertisementreceived', onAdvertisement);
    scan = await navigator.bluetooth.requestLEScan({
      filters: [{ services: [CLASSROOM_SERVICE_UUID] }],
      keepRepeatedDevices: true,
    });
    await new Promise((resolve) => window.setTimeout(resolve, Math.max(1000, Math.min(15000, durationMs))));
    return { beacons: Array.from(beacons.values()) };
  } finally {
    navigator.bluetooth.removeEventListener('advertisementreceived', onAdvertisement);
    scan?.stop();
  }
}

export async function startClassroomSession(options) {
  if (isNative()) return ClassroomBlePlugin.startClassroomSession(options);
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
  const receipt = randomHex(32);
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
  return { receipt, device_key_hash: record.device_key_hash, rssi: -54, simulated: true };
}

export async function endAndDumpClassroomSession(options) {
  if (isNative()) return ClassroomBlePlugin.endAndDumpClassroomSession(options);
  const simulator = readSimulator();
  const records = simulator.records || [];
  writeSimulator({
    beacon: { ...DEMO_BEACON, state: 'IDLE', checkedInCount: 0 },
    records: [],
  });
  return {
    sessionId: options.sessionId,
    count: records.length,
    records,
    rawPayload: '',
    rssi: -54,
    simulated: true,
  };
}

export async function sendAdminBeaconCommand({
  deviceAddress = '',
  signedPayload,
  getSignedPayload,
  minRssi = -68,
} = {}) {
  const loadPayload = async () => {
    const payload = signedPayload || await getSignedPayload?.();
    if (!payload || typeof payload !== 'object') {
      throw new Error('A signed beacon admin command is required.');
    }
    return payload;
  };
  if ((!signedPayload || typeof signedPayload !== 'object')
      && typeof getSignedPayload !== 'function') {
    throw new Error('A signed beacon admin command is required.');
  }
  if (isNative()) {
    const payload = await loadPayload();
    return ClassroomBlePlugin.sendAdminBeaconCommand({
      deviceAddress,
      signedPayload: JSON.stringify(payload),
      minRssi,
    });
  }
  if (!navigator.bluetooth?.requestDevice) {
    throw new Error('Wireless BLE management is unavailable in this browser. Use Chrome or Edge over HTTPS, or connect an Android device.');
  }

  const device = await navigator.bluetooth.requestDevice({
    filters: [{ services: [CLASSROOM_SERVICE_UUID] }],
    optionalServices: [CLASSROOM_SERVICE_UUID],
  });
  let characteristic;
  try {
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(CLASSROOM_SERVICE_UUID);
    characteristic = await service.getCharacteristic(ADMIN_CHARACTERISTIC_UUID);
    await characteristic.startNotifications();
    signedPayload = await loadPayload();
    let cleanupAcknowledgement = () => {};
    const commandBytes = new TextEncoder().encode(JSON.stringify(signedPayload));
    if (commandBytes.length > 500) throw new Error('The signed BLE command exceeds the beacon payload limit.');
    const acknowledgement = new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        characteristic.removeEventListener('characteristicvaluechanged', onValue);
        reject(new Error('The beacon did not confirm the BLE admin command.'));
      }, 12000);
      const onValue = (event) => {
        window.clearTimeout(timeout);
        characteristic.removeEventListener('characteristicvaluechanged', onValue);
        const value = event.target.value;
        const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        let response;
        try {
          response = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          reject(new Error('The beacon returned an invalid admin response.'));
          return;
        }
        if (response.status !== 'OK'
            || response.op !== signedPayload.op
            || response.nonce !== signedPayload.nonce) {
          reject(new Error(response.error || 'The beacon rejected the BLE admin command.'));
          return;
        }
        resolve(response);
      };
      characteristic.addEventListener('characteristicvaluechanged', onValue);
      cleanupAcknowledgement = () => {
        window.clearTimeout(timeout);
        characteristic.removeEventListener('characteristicvaluechanged', onValue);
      };
    });
    try {
      if (characteristic.writeValueWithResponse) {
        await characteristic.writeValueWithResponse(commandBytes);
      } else {
        await characteristic.writeValue(commandBytes);
      }
      const response = await acknowledgement;
      return {
        confirmed: true,
        op: response.op,
        room_id: response.room_id,
        state: response.state,
        deviceAddress: `WEB:${device.id}`,
      };
    } finally {
      cleanupAcknowledgement();
    }
  } finally {
    if (device.gatt?.connected) device.gatt.disconnect();
  }
}
