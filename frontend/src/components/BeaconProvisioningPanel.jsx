import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../api';
import { extractErrorMessage } from '../utils/errorParser.ts';
import {
  fetchFirmwareImages,
  firmwareImagesFromFiles,
  flashAndConfigureEsp32,
  quickManageEsp32,
} from '../utils/espFlasher.js';
import { mergeRetainedBeacons, scanAdminBeacons, sendAdminBeaconCommand } from '../utils/classroomBle.js';

async function responseJson(response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(extractErrorMessage(data, `Request failed (${response.status}).`));
  }
  return data;
}

export default function BeaconProvisioningPanel({ apiUrl, onRegistered }) {
  const [bundle, setBundle] = useState(null);
  const [roomId, setRoomId] = useState('');
  const [mode, setMode] = useState('classroom');
  const [beacons, setBeacons] = useState([]);
  const [selectedBeacon, setSelectedBeacon] = useState('');
  const [usbInfo, setUsbInfo] = useState(null);
  const [images, setImages] = useState(null);
  const [busy, setBusy] = useState('');
  const [progress, setProgress] = useState(0);
  const [terminal, setTerminal] = useState([]);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [pendingRotation, setPendingRotation] = useState(null);

  const request = useCallback(async (path, options = {}) => {
    const response = await apiFetch(`${apiUrl}${path}`, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
    });
    return responseJson(response);
  }, [apiUrl]);

  const refreshBundle = useCallback(async () => {
    const next = await request('/api/admin/beacon-provisioning-bundle');
    setBundle(next);
    setRoomId((current) => current || next.inventory?.[0]?.room_id || '');
    return next;
  }, [request]);

  useEffect(() => {
    let active = true;
    request('/api/admin/beacon-provisioning-bundle')
      .then((next) => {
        if (!active) return;
        setBundle(next);
        setRoomId(next.inventory?.[0]?.room_id || '');
      })
      .catch((loadError) => {
        if (active) setError(extractErrorMessage(loadError));
      });
    return () => { active = false; };
  }, [request]);

  useEffect(() => {
    let active = true;
    if (!bundle?.firmware?.available) return undefined;
    fetchFirmwareImages(bundle.firmware)
      .then((downloaded) => { if (active) setImages(downloaded); })
      .catch((downloadError) => { if (active) setError(extractErrorMessage(downloadError)); });
    return () => { active = false; };
  }, [bundle?.firmware]);

  const runSerial = async (command, successMessage) => {
    setError('');
    setMessage('');
    setBusy('serial');
    try {
      const result = await quickManageEsp32(command);
      setUsbInfo(result);
      if (result.room_id) setRoomId(result.room_id);
      if (result.mode === 'classroom' || result.mode === 'hostel') setMode(result.mode);
      setMessage(successMessage || `USB command ${command.cmd} completed.`);
      return result;
    } catch (serialError) {
      setError(extractErrorMessage(serialError));
      return null;
    } finally {
      setBusy('');
    }
  };

  const registerHardware = async (hardware, event) => {
    const address = String(hardware?.mac_address || hardware?.deviceAddress || '').trim();
    if (!address) throw new Error('The beacon did not provide a hardware address for inventory registration.');
    await request('/api/admin/beacons/register-hardware', {
      method: 'POST',
      body: JSON.stringify({
        room_id: hardware.room_id || roomId.trim(),
        mac_address: address,
        node_mode: hardware.mode || mode,
        firmware_version: hardware.firmware_version || bundle?.firmware?.version || '',
        event,
      }),
    });
    await refreshBundle();
    onRegistered?.();
  };

  const loadUsbInfo = () => runSerial({ cmd: 'GET_INFO' }, 'Beacon information loaded over USB.');

  const applyUsbConfiguration = async () => {
    if (!bundle?.hmac_secret) {
      setError('Load the tenant provisioning bundle before configuring a beacon.');
      return;
    }
    const result = await runSerial({
      cmd: 'SET_CONFIG',
      room_id: roomId.trim(),
      secret: bundle.hmac_secret,
      previous_secret: bundle.previous_hmac_secret || '',
      mode,
    }, 'Room, mode, and tenant key were saved to beacon NVS.');
    if (result) {
      try {
        await registerHardware({
          ...result,
          mac_address: result.mac_address || usbInfo?.mac_address,
          room_id: roomId.trim(),
          mode,
        }, 'provisioned');
      } catch (registrationError) {
        setError(extractErrorMessage(registrationError));
      }
    }
  };

  const runUsbReset = async (factory) => {
    if (factory && !window.confirm('Factory reset will erase the beacon room assignment and HMAC keys. Continue?')) return;
    const result = await runSerial(
      { cmd: factory ? 'FACTORY_RESET' : 'RESET_SESSION' },
      factory ? 'Beacon configuration and session data were erased.' : 'Beacon session data was reset.',
    );
    if (!result) return;
    if (!factory) {
      try {
        await registerHardware({
          ...result,
          mac_address: result.mac_address || usbInfo?.mac_address,
          room_id: result.room_id || roomId,
          mode: result.mode || mode,
        }, 'reset');
      } catch (registrationError) {
        setError(extractErrorMessage(registrationError));
      }
    }
  };

  const scan = async () => {
    setError('');
    setMessage('');
    setBusy('scan');
    try {
      const result = await scanAdminBeacons({ durationMs: 5000 });
      const merged = mergeRetainedBeacons(beacons, result.beacons || [], Date.now());
      setBeacons(merged);
      if (merged.length > 0) {
        setMessage((current) => (current === 'No classroom beacons were found. Move closer and scan again.' ? '' : current));
        setError((current) => (/-127\s*dBm|Beacon signal is too weak|No classroom beacons/i.test(current) ? '' : current));
      } else {
        setMessage('No classroom beacons were found. Move closer and scan again.');
      }
    } catch (scanError) {
      setError(extractErrorMessage(scanError));
    } finally {
      setBusy('');
    }
  };

  const signedCommand = async (op, targetRoomId = '') => {
    const result = await request('/api/admin/beacons/sign-admin-command', {
      method: 'POST',
      body: JSON.stringify({ op, room_id: targetRoomId }),
    });
    if (!result.signed_payload) throw new Error('The server did not return a signed beacon command.');
    return result.signed_payload;
  };

  const runWireless = async (op) => {
    setError('');
    setMessage('');
    setBusy('ble');
    try {
      const result = await sendAdminBeaconCommand({
        deviceAddress: selectedBeacon,
        getSignedPayload: async () => {
          const payload = op === 'ROTATE_SECRET' && pendingRotation
            ? pendingRotation
            : await signedCommand(op, op === 'SET_ROOM_ID' ? roomId.trim() : '');
          if (op === 'ROTATE_SECRET') setPendingRotation(payload);
          return payload;
        },
        minRssi: -68,
      });
      await registerHardware({
        mac_address: result.deviceAddress || selectedBeacon,
        room_id: result.room_id || roomId.trim(),
        mode,
        firmware_version: bundle?.firmware?.version || '',
      }, op === 'RESET_SESSION' ? 'reset' : 'registered');
      if (op === 'ROTATE_SECRET') setPendingRotation(null);
      if (result.room_id) setRoomId(result.room_id);
      setMessage(`${op.replaceAll('_', ' ')} confirmed by ${result.room_id || 'the beacon'}.`);
    } catch (commandError) {
      setError(extractErrorMessage(commandError));
    } finally {
      setBusy('');
    }
  };

  const handleFirmwareFiles = async (event) => {
    setError('');
    try {
      setImages(await firmwareImagesFromFiles(event.target.files));
      setMessage('All four firmware images are loaded and ready to flash.');
    } catch (fileError) {
      setImages(null);
      setError(extractErrorMessage(fileError));
    }
  };

  const flash = async () => {
    if (!images || !bundle?.hmac_secret || !roomId.trim()) {
      setError('Load firmware images and choose a room before flashing.');
      return;
    }
    setError('');
    setMessage('');
    setProgress(0);
    setTerminal([]);
    setBusy('flash');
    try {
      const result = await flashAndConfigureEsp32({
        images,
        configuration: {
          room_id: roomId.trim(),
          secret: bundle.hmac_secret,
          previous_secret: bundle.previous_hmac_secret || '',
          mode,
        },
        onProgress: setProgress,
        onLog: (line) => setTerminal((current) => [...current.slice(-49), line]),
      });
      setUsbInfo(result);
      await registerHardware({ ...result, room_id: roomId.trim(), mode }, 'provisioned');
      setMessage(`${roomId.trim()} was flashed and provisioned successfully.`);
    } catch (flashError) {
      setError(extractErrorMessage(flashError));
      setTerminal((current) => [...current.slice(-49), `ERROR: ${extractErrorMessage(flashError)}`]);
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="av-panel" aria-labelledby="beacon-provisioning-title">
      <h2 id="beacon-provisioning-title">ESP32 Flash &amp; Provisioning</h2>
      <p className="av-subtitle">
        Assign a room or wing, provision the tenant key, flash firmware, and manage mounted beacons without changing the existing hostel beacon workflow.
      </p>
      <p className="av-subtitle">
        USB flashing and live desktop BLE scanning require Chrome or Edge over HTTPS. Safari and Firefox can use Android BLE management; Web Bluetooth may also be unavailable in some browser versions.
      </p>
      {error && <div className="av-error av-inline-error" role="alert">{error}</div>}
      {message && <p className="av-message" role="status">{message}</p>}
      <div className="av-form-grid">
        <label>
          Room / Wing ID
          <input
            value={roomId}
            maxLength={12}
            pattern="[A-Za-z0-9._-]{1,12}"
            onChange={(event) => setRoomId(event.target.value)}
            placeholder="LHC-101"
          />
        </label>
        <label>
          Beacon mode
          <select value={mode} onChange={(event) => setMode(event.target.value)}>
            <option value="classroom">Classroom</option>
            <option value="hostel">Hostel</option>
          </select>
        </label>
      </div>
      <div className="av-list-row">
        <div>
          <strong>Tenant HMAC key</strong>
          <small>{bundle ? 'Provisioned in memory; key material is not displayed.' : 'Loading tenant provisioning bundle…'}</small>
        </div>
        <button type="button" className="av-secondary" disabled={busy !== ''} onClick={() => {
          setError('');
          refreshBundle().then(() => setMessage('Provisioning bundle refreshed.')).catch((loadError) => setError(extractErrorMessage(loadError)));
        }}>Refresh bundle</button>
      </div>
      <h3>USB flash &amp; quick manage</h3>
      <div className="av-form-grid">
        <label>
          Firmware build images &amp; manifest
          <input type="file" accept=".bin,.json,application/octet-stream,application/json" multiple onChange={handleFirmwareFiles} />
        </label>
        <div>
          <small>{images ? 'Four images passed the manifest SHA-256 checks.' : bundle?.firmware?.available ? 'Downloading and verifying published firmware images…' : 'Select bootloader.bin, partitions.bin, boot_app0.bin, firmware.bin, and manifest.json from one build artifact.'}</small>
        </div>
        <button type="button" className="av-secondary" disabled={busy !== ''} onClick={loadUsbInfo}>
          {busy === 'serial' ? 'Connecting…' : 'Inspect USB beacon'}
        </button>
        <button type="button" className="av-secondary" disabled={busy !== '' || !bundle?.hmac_secret} onClick={applyUsbConfiguration}>
          Apply room &amp; tenant key over USB
        </button>
        <button type="button" className="av-secondary" disabled={busy !== ''} onClick={() => runUsbReset(false)}>
          Reset session over USB
        </button>
        <button type="button" className="av-secondary" disabled={busy !== ''} onClick={() => runUsbReset(true)}>
          Factory reset over USB
        </button>
        <button type="button" className="av-primary" disabled={busy !== '' || !images || !bundle?.hmac_secret || !roomId.trim()} onClick={flash}>
          {busy === 'flash' ? 'Flashing…' : 'Flash firmware & provision'}
        </button>
      </div>
      {busy === 'flash' && <progress className="av-progress" max="100" value={progress}>{progress}%</progress>}
      {usbInfo && (
        <div className="av-list-row" role="status">
          <div>
            <strong>Connected ESP32</strong>
            <small>{usbInfo.mac_address || 'MAC unavailable'} · {usbInfo.room_id || 'unassigned'} · {usbInfo.mode || 'unknown mode'} · {usbInfo.state || 'unknown state'}</small>
          </div>
          <span>{usbInfo.checked_in_count ?? 0} check-ins</span>
        </div>
      )}
      {terminal.length > 0 && <pre className="av-terminal" aria-label="ESP32 flash log">{terminal.join('\n')}</pre>}

      <h3>Wireless BLE fleet actions</h3>
      <div className="av-list-row">
        <div>
          <strong>Nearby classroom beacons</strong>
          <small>Admin commands are signed by the backend and expire after two minutes. Android enforces -68 dBm; desktop Web Bluetooth hides RSSI, so keep the beacon close.</small>
        </div>
        <button type="button" className="av-secondary" disabled={busy !== ''} onClick={scan}>
          {busy === 'scan' ? 'Scanning…' : 'Scan nearby'}
        </button>
      </div>
      {beacons.map((beacon) => (
        <label className="av-list-row" key={beacon.deviceAddress}>
          <span>
            <strong>{beacon.room_id}</strong>
            <small>{beacon.state} · {beacon.rssi} dBm · {beacon.checkedInCount} check-ins · {beacon.deviceAddress}</small>
          </span>
          <input
            type="radio"
            name="selected-admin-beacon"
            value={beacon.deviceAddress}
            checked={selectedBeacon === beacon.deviceAddress}
            onChange={() => {
              setSelectedBeacon(beacon.deviceAddress);
              setRoomId(beacon.room_id || '');
            }}
          />
        </label>
      ))}
      <div className="av-form-grid">
        <button type="button" className="av-secondary" disabled={busy !== ''} onClick={() => runWireless('RESET_SESSION')}>Force reset session</button>
        <button type="button" className="av-secondary" disabled={busy !== '' || !roomId.trim()} onClick={() => runWireless('SET_ROOM_ID')}>Rename room</button>
        <button type="button" className="av-secondary" disabled={busy !== '' || !bundle?.hmac_secret} onClick={() => runWireless('ROTATE_SECRET')}>
          {pendingRotation ? 'Retry pending key rotation' : 'Rotate tenant secret'}
        </button>
      </div>
      {bundle?.inventory?.length > 0 && (
        <>
          <h3>Registered hardware</h3>
          <div className="av-list">
            {bundle.inventory.map((node) => (
              <div className="av-list-row" key={`${node.mac_address}-${node.room_id}`}>
                <div>
                  <strong>{node.room_id} · {node.node_mode}</strong>
                  <small>{node.mac_address} · firmware {node.firmware_version || 'unknown'} · last reset {node.last_reset_at || 'not recorded'}</small>
                </div>
                {node.last_provisioned_at && <small>Provisioned {node.last_provisioned_at}</small>}
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
