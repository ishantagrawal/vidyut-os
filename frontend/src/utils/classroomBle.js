import { Capacitor, registerPlugin } from '@capacitor/core';

const ClassroomBlePlugin = registerPlugin('ClassroomBle');
const SIMULATOR_KEY = 'vidyut_classroom_ble_simulator_v1';
const CLASSROOM_SERVICE_UUID = '4fafc201-1fb5-459e-8fcc-c5c9c331914b';
const CTRL_CHARACTERISTIC_UUID = 'beb5483e-36e1-4688-b7f5-ea07361b26a8';
const CHECKIN_CHARACTERISTIC_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
const DUMP_CHARACTERISTIC_UUID = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';
const ADMIN_CHARACTERISTIC_UUID = '6e400004-b5a3-f393-e0a9-e50e24dcca9e';
const TIME_SYNC_CHARACTERISTIC_UUID = '6e400005-b5a3-f393-e0a9-e50e24dcca9e';
const SERVICE_DATA_564F_UUID = '0000564f-0000-1000-8000-00805f9b34fb';

const webBluetoothDevices = new Map();

const DEMO_BEACON = {
  deviceAddress: 'SIMULATOR:CLASSROOM-01',
  room_id: 'LHC-101',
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

export function isRealRssi(rssi) {
  return typeof rssi === 'number' && Number.isFinite(rssi) && rssi > -127 && rssi <= 0;
}

export function formatBeaconRssi(rssi) {
  return isRealRssi(rssi) ? `${rssi} dBm` : 'Signal N/A';
}

export function hasLiveBleScanSupport() {
  return Boolean(isNative() || (typeof navigator !== 'undefined' && navigator.bluetooth?.requestLEScan));
}

export function hasBluetoothPairSupport() {
  return Boolean(typeof navigator !== 'undefined' && navigator.bluetooth?.requestDevice);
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

function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex, expectedBytes) {
  const clean = String(hex || '').trim().toLowerCase();
  if (!new RegExp(`^[0-9a-f]{${expectedBytes * 2}}$`).test(clean)) {
    throw new Error(`Expected ${expectedBytes} bytes of hex data.`);
  }
  const out = new Uint8Array(expectedBytes);
  for (let i = 0; i < expectedBytes; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function formatUuidBytes(bytes) {
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function parseVidyutManufacturerFrame(dataView) {
  if (!dataView) return null;
  const frame = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);
  if (frame.length < 15 || (frame[0] >>> 6) !== 1) return null;
  const roomLength = frame[0] & 0x0f;
  if (roomLength > 12 || frame.length !== 15 + roomLength) return null;
  const sessionOffset = 1 + roomLength;
  const nonceOffset = sessionOffset + 8;
  const countOffset = nonceOffset + 4;
  return {
    room_id: new TextDecoder().decode(frame.subarray(1, sessionOffset)),
    state: (frame[0] & 0x20) !== 0 ? 'ACTIVE' : 'IDLE',
    sessionId: bytesToHex(frame.subarray(sessionOffset, nonceOffset)),
    rollingNonce: bytesToHex(frame.subarray(nonceOffset, countOffset)),
    checkedInCount: frame[countOffset] | (frame[countOffset + 1] << 8),
  };
}

function parseIBeaconManufacturerFrame(dataView) {
  if (!dataView) return null;
  const frame = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);
  if (frame.length < 23 || frame[0] !== 0x02 || frame[1] !== 0x15) return null;
  const uuidBytes = frame.subarray(2, 18);
  const beaconCode = bytesToHex(uuidBytes.subarray(0, 4)).toUpperCase();
  return {
    ibeaconUuid: formatUuidBytes(uuidBytes),
    beacon_code: beaconCode === '00000000' ? '' : beaconCode,
  };
}

function parse564fServiceData(serviceDataMap) {
  if (!serviceDataMap) return null;
  for (const [key, dataView] of serviceDataMap.entries()) {
    const keyStr = String(key || '').toLowerCase();
    if (keyStr === SERVICE_DATA_564F_UUID || keyStr === '564f' || keyStr === '0x564f') {
      const bytes = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);
      if (bytes.length >= 5) {
        const hexCode = bytesToHex(bytes.subarray(0, 4)).toUpperCase();
        return {
          beacon_code: hexCode === '00000000' ? '' : hexCode,
          timeSynced: (bytes[4] & 0x01) !== 0,
        };
      }
    }
  }
  return null;
}

async function writeCharacteristicSingle(characteristic, payload) {
  if (characteristic.writeValueWithResponse) {
    await characteristic.writeValueWithResponse(payload);
  } else {
    await characteristic.writeValue(payload);
  }
}

async function writeCharacteristicBytes(characteristic, bytes) {
  if (bytes.length <= 480) {
    try {
      await writeCharacteristicSingle(characteristic, bytes);
      return;
    } catch (singleWriteError) {
      if (bytes.length <= 20) throw singleWriteError;
    }
  }
  const chunkSize = 180;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
    await writeCharacteristicSingle(characteristic, chunk);
  }
}

async function getWebDevice(deviceAddress) {
  const id = String(deviceAddress || '').replace(/^WEB:/, '');
  if (id && webBluetoothDevices.has(id)) {
    return webBluetoothDevices.get(id);
  }
  if (!navigator.bluetooth?.requestDevice) {
    throw new Error('Web Bluetooth is unavailable in this browser.');
  }
  const device = await navigator.bluetooth.requestDevice({
    filters: [{ services: [CLASSROOM_SERVICE_UUID] }],
    optionalServices: [CLASSROOM_SERVICE_UUID],
  });
  webBluetoothDevices.set(device.id, device);
  return device;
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
    const prev = byAddress.get(beacon.deviceAddress);
    byAddress.set(beacon.deviceAddress, {
      ...(prev || {}),
      ...beacon,
      rssi: isRealRssi(beacon.rssi) ? beacon.rssi : (prev?.rssi ?? null),
      beacon_code: beacon.beacon_code || prev?.beacon_code || '',
      ibeaconUuid: beacon.ibeaconUuid || prev?.ibeaconUuid || '',
      lastSeenAt: Number(beacon.lastSeenAt || 0) || now,
    });
  }
  return Array.from(byAddress.values());
}

export async function scanClassroomBeacons({ durationMs = 5000, allowSimulator = true } = {}) {
  const now = Date.now();
  if (isNative()) {
    const result = await ClassroomBlePlugin.scanClassroomBeacons({ durationMs });
    return {
      ...result,
      beacons: (result?.beacons || []).map((beacon) => ({
        ...beacon,
        rssi: isRealRssi(beacon.rssi) ? beacon.rssi : null,
        lastSeenAt: Number(beacon.lastSeenAt || 0) || now,
      })),
    };
  }
  if (typeof navigator !== 'undefined' && navigator.bluetooth?.requestLEScan) {
    const beacons = new Map();
    const onAdvertisement = (event) => {
      const custom = parseVidyutManufacturerFrame(event.manufacturerData?.get(0xffff));
      const ibeacon = parseIBeaconManufacturerFrame(event.manufacturerData?.get(0x004c));
      const svcMeta = parse564fServiceData(event.serviceData);
      const hasServiceUuid = (event.uuids || []).some(
        (u) => String(u).toLowerCase() === CLASSROOM_SERVICE_UUID,
      );
      if (!custom && !ibeacon && !svcMeta && !hasServiceUuid) return;
      webBluetoothDevices.set(event.device.id, event.device);
      const address = `WEB:${event.device.id}`;
      const existing = beacons.get(address);
      const rssi = isRealRssi(event.rssi) ? event.rssi : (existing?.rssi ?? null);
      beacons.set(address, {
        deviceAddress: address,
        room_id: custom?.room_id || existing?.room_id || svcMeta?.beacon_code || ibeacon?.beacon_code || event.device.name || event.device.id,
        state: custom?.state || existing?.state || 'IDLE',
        sessionId: custom?.sessionId || existing?.sessionId || '0000000000000000',
        rollingNonce: custom?.rollingNonce || existing?.rollingNonce || '00000000',
        checkedInCount: custom?.checkedInCount ?? existing?.checkedInCount ?? 0,
        beacon_code: svcMeta?.beacon_code || ibeacon?.beacon_code || existing?.beacon_code || '',
        ibeaconUuid: ibeacon?.ibeaconUuid || existing?.ibeaconUuid || '',
        timeSynced: svcMeta?.timeSynced ?? existing?.timeSynced,
        rssi,
        lastSeenAt: Date.now(),
      });
    };
    let scan;
    try {
      navigator.bluetooth.addEventListener('advertisementreceived', onAdvertisement);
      scan = await navigator.bluetooth.requestLEScan({
        acceptAllAdvertisements: true,
        keepRepeatedDevices: true,
      });
      await new Promise((resolve) => window.setTimeout(resolve, Math.max(1000, Math.min(15000, durationMs))));
      return { beacons: Array.from(beacons.values()) };
    } finally {
      navigator.bluetooth.removeEventListener('advertisementreceived', onAdvertisement);
      scan?.stop();
    }
  }
  const simulator = readSimulator();
  if (!allowSimulator && !simulator.beacon) {
    return {
      beacons: [],
      scanUnsupported: true,
    };
  }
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

export async function pairClassroomBeacon() {
  if (isNative()) {
    return scanClassroomBeacons({ durationMs: 3500 });
  }
  if (!navigator.bluetooth?.requestDevice) {
    throw new Error('Bluetooth pairing is unavailable in this browser. Use Chrome or Edge over HTTPS.');
  }
  const device = await navigator.bluetooth.requestDevice({
    filters: [
      { services: [CLASSROOM_SERVICE_UUID] },
      { namePrefix: 'Vidyut-' },
      { namePrefix: 'Room-' },
    ],
    optionalServices: [CLASSROOM_SERVICE_UUID],
  });
  webBluetoothDevices.set(device.id, device);
  const address = `WEB:${device.id}`;
  let info = {};
  try {
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(CLASSROOM_SERVICE_UUID);
    const epochSec = Math.floor(Date.now() / 1000);
    try {
      const timeChar = await service.getCharacteristic(TIME_SYNC_CHARACTERISTIC_UUID);
      const raw = await timeChar.readValue();
      const text = new TextDecoder().decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
      info = JSON.parse(text);
      if (!info.time_synced) {
        await writeCharacteristicBytes(timeChar, new TextEncoder().encode(JSON.stringify({ epoch_sec: epochSec })));
        info.time_synced = true;
      }
    } catch {
      const ctrl = await service.getCharacteristic(CTRL_CHARACTERISTIC_UUID);
      await ctrl.startNotifications();
      const reply = new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          ctrl.removeEventListener('characteristicvaluechanged', onVal);
          resolve({});
        }, 4000);
        const onVal = (event) => {
          window.clearTimeout(timer);
          ctrl.removeEventListener('characteristicvaluechanged', onVal);
          try {
            const val = event.target.value;
            resolve(JSON.parse(new TextDecoder().decode(new Uint8Array(val.buffer, val.byteOffset, val.byteLength))));
          } catch {
            resolve({});
          }
        };
        ctrl.addEventListener('characteristicvaluechanged', onVal);
      });
      await writeCharacteristicBytes(
        ctrl,
        new TextEncoder().encode(`${JSON.stringify({ cmd: 'INSPECT', epoch_sec: epochSec })}\n`),
      );
      info = await reply;
    }
  } finally {
    if (device.gatt?.connected) device.gatt.disconnect();
  }
  const fallbackRoomId = String(device.name || '').replace(/^Vidyut-/i, '').trim() || 'Classroom Beacon';
  return {
    beacons: [{
      deviceAddress: address,
      room_id: info.room_id || fallbackRoomId,
      state: info.state || 'IDLE',
      sessionId: info.session_id || '0000000000000000',
      rollingNonce: '00000000',
      checkedInCount: Number(info.checked_in_count || 0),
      beacon_code: info.beacon_code || '',
      ibeaconUuid: info.ibeacon_uuid || '',
      timeSynced: Boolean(info.time_synced ?? true),
      connectedVerified: true,
      rssi: typeof info.rssi === 'number' ? info.rssi : null,
      lastSeenAt: Date.now(),
    }],
  };
}

export async function syncBeaconClock({ deviceAddress, epochSec = Math.floor(Date.now() / 1000) }) {
  if (!deviceAddress || String(deviceAddress).startsWith('SIMULATOR:')) {
    return { ok: true, simulated: true, epoch_sec: epochSec };
  }
  if (isNative()) {
    return ClassroomBlePlugin.syncBeaconClock({ deviceAddress, epochSec });
  }
  const device = await getWebDevice(deviceAddress);
  try {
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(CLASSROOM_SERVICE_UUID);
    const payload = new TextEncoder().encode(JSON.stringify({ epoch_sec: epochSec }));
    try {
      const timeChar = await service.getCharacteristic(TIME_SYNC_CHARACTERISTIC_UUID);
      await writeCharacteristicBytes(timeChar, payload);
    } catch {
      const ctrl = await service.getCharacteristic(CTRL_CHARACTERISTIC_UUID);
      await writeCharacteristicBytes(
        ctrl,
        new TextEncoder().encode(`${JSON.stringify({ cmd: 'TIME_SYNC', epoch_sec: epochSec })}\n`),
      );
    }
    return { ok: true, epoch_sec: epochSec };
  } finally {
    if (device.gatt?.connected) device.gatt.disconnect();
  }
}

export async function scanAdminBeacons({ durationMs = 5000 } = {}) {
  const now = Date.now();
  if (isNative()) {
    const result = await ClassroomBlePlugin.scanClassroomBeacons({ durationMs });
    return {
      ...result,
      beacons: (result?.beacons || []).map((beacon) => ({
        ...beacon,
        rssi: isRealRssi(beacon.rssi) ? beacon.rssi : null,
        lastSeenAt: Number(beacon.lastSeenAt || 0) || now,
      })),
    };
  }
  if (!navigator.bluetooth?.requestLEScan) {
    throw new Error('Live BLE scanning is unavailable in this browser. Use Chrome or Edge with Web Bluetooth enabled; you can still select a beacon from the connection picker when sending a command.');
  }
  return scanClassroomBeacons({ durationMs });
}

export async function startClassroomSession(options) {
  const epochSec = Math.floor(Date.now() / 1000);
  if (isNative()) {
    return ClassroomBlePlugin.startClassroomSession({ ...options, epochSec });
  }
  if (String(options?.deviceAddress || '').startsWith('WEB:')) {
    const device = await getWebDevice(options.deviceAddress);
    try {
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(CLASSROOM_SERVICE_UUID);
      const control = await service.getCharacteristic(CTRL_CHARACTERISTIC_UUID);
      await control.startNotifications();
      const ackPromise = new Promise((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          control.removeEventListener('characteristicvaluechanged', onValue);
          reject(new Error('The beacon did not confirm the start-session GATT command.'));
        }, 12000);
        const onValue = (event) => {
          window.clearTimeout(timeout);
          control.removeEventListener('characteristicvaluechanged', onValue);
          const text = new TextDecoder().decode(
            new Uint8Array(event.target.value.buffer, event.target.value.byteOffset, event.target.value.byteLength),
          ).trim();
          if (text === 'OK') resolve(true);
          else reject(new Error(`Beacon rejected start-session command (${text || 'ERR'}).`));
        };
        control.addEventListener('characteristicvaluechanged', onValue);
      });
      const cmd = `START_SESSION|${options.facultyId}|${options.courseCode}|${options.sessionId}|${options.expiresAt}|${options.facultyTicket}|${epochSec}\n`;
      await writeCharacteristicBytes(control, new TextEncoder().encode(cmd));
      await ackPromise;
      return { confirmed: true, rssi: null };
    } finally {
      if (device.gatt?.connected) device.gatt.disconnect();
    }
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
  if (String(options?.deviceAddress || '').startsWith('WEB:')) {
    const device = await getWebDevice(options.deviceAddress);
    try {
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(CLASSROOM_SERVICE_UUID);
      const checkinChar = await service.getCharacteristic(CHECKIN_CHARACTERISTIC_UUID);
      await checkinChar.startNotifications();
      const receiptPromise = new Promise((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          checkinChar.removeEventListener('characteristicvaluechanged', onValue);
          reject(new Error('The beacon did not return a check-in receipt.'));
        }, 10000);
        const onValue = (event) => {
          window.clearTimeout(timeout);
          checkinChar.removeEventListener('characteristicvaluechanged', onValue);
          const bytes = new Uint8Array(
            event.target.value.buffer,
            event.target.value.byteOffset,
            event.target.value.byteLength,
          );
          if (bytes.length === 32) {
            resolve(btoa(String.fromCharCode(...bytes)));
          } else {
            const text = new TextDecoder().decode(bytes);
            reject(new Error(`Beacon rejected check-in (${text || 'ERROR'}).`));
          }
        };
        checkinChar.addEventListener('characteristicvaluechanged', onValue);
      });
      const rollBytes = new TextEncoder().encode(String(options.rollNo || '').trim());
      if (!rollBytes.length || rollBytes.length > 16) {
        throw new Error('Roll number must be 1 to 16 ASCII bytes.');
      }
      const keyHash = hexToBytes(randomHex(16), 16);
      const sessionBytes = hexToBytes(options.sessionId, 8);
      const nonceBytes = hexToBytes(options.rollingNonce, 4);
      const packet = new Uint8Array(44);
      packet.set(rollBytes, 0);
      packet.set(keyHash, 16);
      packet.set(sessionBytes, 32);
      packet.set(nonceBytes, 40);
      await writeCharacteristicBytes(checkinChar, packet);
      const receipt = await receiptPromise;
      return { receipt, device_key_hash: bytesToHex(keyHash), rssi: null };
    } finally {
      if (device.gatt?.connected) device.gatt.disconnect();
    }
  }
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
  const epochSec = Math.floor(Date.now() / 1000);
  if (isNative()) {
    return ClassroomBlePlugin.endAndDumpClassroomSession({ ...options, epochSec });
  }
  if (String(options?.deviceAddress || '').startsWith('WEB:')) {
    const device = await getWebDevice(options.deviceAddress);
    try {
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(CLASSROOM_SERVICE_UUID);
      const control = await service.getCharacteristic(CTRL_CHARACTERISTIC_UUID);
      const dump = await service.getCharacteristic(DUMP_CHARACTERISTIC_UUID);
      await control.startNotifications();
      await dump.startNotifications();
      const rawChunks = [];
      let expectedCount = -1;
      const dumpDone = new Promise((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          reject(new Error('Timed out waiting for classroom beacon dump.'));
        }, 30000);
        const maybeResolve = () => {
          if (expectedCount >= 0 && rawChunks.length >= expectedCount) {
            window.clearTimeout(timeout);
            resolve();
          }
        };
        dump.addEventListener('characteristicvaluechanged', (event) => {
          const bytes = new Uint8Array(
            event.target.value.buffer,
            event.target.value.byteOffset,
            event.target.value.byteLength,
          );
          if (bytes.length === 64) {
            rawChunks.push(bytes);
            maybeResolve();
          }
        });
        control.addEventListener('characteristicvaluechanged', (event) => {
          const bytes = new Uint8Array(
            event.target.value.buffer,
            event.target.value.byteOffset,
            event.target.value.byteLength,
          );
          if (bytes.length === 2) {
            expectedCount = bytes[0] | (bytes[1] << 8);
            maybeResolve();
          } else {
            const text = new TextDecoder().decode(bytes);
            if (text === 'ERR') {
              window.clearTimeout(timeout);
              reject(new Error('The beacon rejected the END_SESSION command.'));
            }
          }
        });
      });
      await writeCharacteristicBytes(
        control,
        new TextEncoder().encode(`END_SESSION|${options.facultyId}|${options.sessionId}|${options.expiresAt}|${options.facultyTicket}|${epochSec}\n`),
      );
      await dumpDone;
      const records = rawChunks.map((record) => {
        let rollLen = 0;
        while (rollLen < 16 && record[rollLen] !== 0) rollLen += 1;
        const signedByte = record[46] > 127 ? record[46] - 256 : record[46];
        return {
          roll_no: new TextDecoder().decode(record.subarray(0, rollLen)),
          device_key_hash: bytesToHex(record.subarray(16, 32)),
          session_id: bytesToHex(record.subarray(32, 40)),
          rolling_nonce: bytesToHex(record.subarray(40, 44)),
          offset_sec: record[44] | (record[45] << 8),
          rssi: signedByte,
          flags: record[47],
          beacon_sig: bytesToHex(record.subarray(48, 64)),
          record_payload: bytesToHex(record.subarray(0, 48)),
        };
      });
      await writeCharacteristicBytes(
        control,
        new TextEncoder().encode(`ACK_DUMP|${options.facultyId}|${options.sessionId}|${options.expiresAt}|${options.facultyTicket}|${epochSec}\n`),
      );
      return {
        sessionId: options.sessionId,
        count: records.length,
        records,
        rawPayload: rawChunks.map(bytesToHex).join(''),
        rssi: null,
      };
    } finally {
      if (device.gatt?.connected) device.gatt.disconnect();
    }
  }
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
    return {
      ...payload,
      epoch_sec: payload.epoch_sec || Math.floor(Date.now() / 1000),
    };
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
    const commandBytes = new TextEncoder().encode(`${JSON.stringify(signedPayload)}\n`);
    if (commandBytes.length > 2048) throw new Error('The signed BLE command exceeds the beacon payload limit.');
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
      await writeCharacteristicBytes(characteristic, commandBytes);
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
