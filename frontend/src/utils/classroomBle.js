import { Capacitor, registerPlugin } from '@capacitor/core';

const ClassroomBlePlugin = registerPlugin('ClassroomBle');
const SIMULATOR_KEY = 'vidyut_classroom_ble_simulator_v1';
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

export async function scanClassroomBeacons({ durationMs = 5000 } = {}) {
  if (isNative()) return ClassroomBlePlugin.scanClassroomBeacons({ durationMs });
  const simulator = readSimulator();
  return {
    beacons: [{
      ...DEMO_BEACON,
      ...(simulator.beacon || {}),
      rssi: -54,
    }],
    simulated: true,
  };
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
