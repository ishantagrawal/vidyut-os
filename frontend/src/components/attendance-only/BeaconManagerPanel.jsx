import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../api';
import { extractErrorMessage } from '../../utils/errorParser.ts';
import BeaconProvisioningPanel from '../BeaconProvisioningPanel';
import { requestJson } from './attendanceApi';

export function BeaconManager({ apiUrl, scope, refreshTrigger = 0 }) {
  const [beacons, setBeacons] = useState([]);
  const [hostels, setHostels] = useState([]);
  const [form, setForm] = useState({ name: '', hostel_block: '', wing_name: '', min_rssi: -78 });
  const [provisioning, setProvisioning] = useState(null);
  const [editingBeaconId, setEditingBeaconId] = useState('');
  const [editingBeaconName, setEditingBeaconName] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(async () => setBeacons(await requestJson(apiUrl, `/beacons?scope=${scope}`)), [apiUrl, scope]);
  useEffect(() => { void load().catch((loadError) => setError(extractErrorMessage(loadError))); }, [load, refreshTrigger]);
  useEffect(() => {
    if (scope !== 'HOSTEL') return undefined;
    let active = true;
    apiFetch(`${apiUrl}/api/hostels/config`)
      .then(async (response) => {
        const data = await response.json().catch(() => []);
        if (!response.ok) throw new Error(extractErrorMessage(data, 'Could not load hostel wings.'));
        if (active) {
          setHostels(data);
          setForm((current) => ({
            ...current,
            hostel_block: current.hostel_block || data[0]?.name || '',
            wing_name: current.wing_name || data[0]?.wings?.[0] || ''
          }));
        }
      })
      .catch((loadError) => { if (active) setError(extractErrorMessage(loadError)); });
    return () => { active = false; };
  }, [apiUrl, scope]);
  const save = async (event) => {
    event.preventDefault();
    setError('');
    setProvisioning(null);
    try {
      const created = await requestJson(apiUrl, '/beacons', {
        method: 'POST',
        body: JSON.stringify({ ...form, scope, min_rssi: Number(form.min_rssi) })
      });
      setProvisioning(created);
      setForm((current) => ({ ...current, name: '', min_rssi: -78 }));
      await load();
    } catch (saveError) { setError(extractErrorMessage(saveError)); }
  };
  const updateRssi = async (beacon, value) => {
    try {
      await requestJson(apiUrl, `/beacons/${encodeURIComponent(beacon.id)}`, { method: 'PATCH', body: JSON.stringify({ ...beacon, min_rssi: Number(value) }) });
      await load();
    } catch (updateError) { setError(extractErrorMessage(updateError)); }
  };
  const toggle = async (beacon) => {
    try { await requestJson(apiUrl, `/beacons/${encodeURIComponent(beacon.id)}/toggle`, { method: 'POST' }); await load(); }
    catch (toggleError) { setError(extractErrorMessage(toggleError)); }
  };
  const rotateKey = async (beacon) => {
    setError('');
    setProvisioning(null);
    try {
      const result = await requestJson(apiUrl, `/beacons/${encodeURIComponent(beacon.id)}/provision`, { method: 'POST' });
      setProvisioning({ ...beacon, ...result });
      await load();
    } catch (provisionError) { setError(extractErrorMessage(provisionError)); }
  };
  const renameBeacon = async (beacon) => {
    const name = editingBeaconName.trim();
    if (!name) {
      setError('Beacon display name is required.');
      return;
    }
    setError('');
    try {
      await requestJson(apiUrl, `/beacons/${encodeURIComponent(beacon.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ ...beacon, name })
      });
      setEditingBeaconId('');
      setEditingBeaconName('');
      await load();
    } catch (renameError) {
      setError(extractErrorMessage(renameError));
    }
  };
  const selectedHostel = hostels.find((hostel) => hostel.name === form.hostel_block);
  const updateHostel = (hostelName) => {
    const hostel = hostels.find((item) => item.name === hostelName);
    setForm((current) => ({
      ...current,
      hostel_block: hostelName,
      wing_name: hostel?.wings?.[0] || ''
    }));
  };
  return (
    <section className="av-panel">
      <h2>{scope === 'CLASS' ? 'Room Beacons' : 'Hostel Beacons'}</h2>
      <p className="av-subtitle">Beacon names are display labels in Vidyut OS. Use the unified ESP32 Flash &amp; Provisioning panel below to provision hardware over USB in a single step.</p>
      {error && (
        <div className="av-error av-inline-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="av-secondary"
            onClick={() => {
              setError('');
              void load().catch((loadError) => setError(extractErrorMessage(loadError)));
            }}
          >Retry</button>
        </div>
      )}
      <form className="av-form-grid" onSubmit={save}>
        <label>Display name<input required maxLength="100" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder={scope === 'CLASS' ? 'Room-101' : 'Gajjar · Wing A beacon 1'} /></label>
        {scope === 'HOSTEL' && <>
          <label>Hostel<select required value={form.hostel_block} onChange={(event) => updateHostel(event.target.value)}><option value="">Choose a hostel</option>{hostels.map((hostel) => <option key={hostel.hostel_id} value={hostel.name}>{hostel.name}</option>)}</select></label>
          <label>Wing<select required value={form.wing_name} onChange={(event) => setForm({ ...form, wing_name: event.target.value })}><option value="">Choose a wing</option>{(selectedHostel?.wings || []).map((wing) => <option key={wing} value={wing}>{wing}</option>)}</select></label>
        </>}
        <label>Minimum RSSI <b className="av-tabular">{form.min_rssi} dBm</b><input type="range" min="-85" max="-65" value={form.min_rssi} onChange={(event) => setForm({ ...form, min_rssi: event.target.value })} /></label>
        <button className="av-primary" disabled={scope === 'HOSTEL' && !form.wing_name}>Register room record</button>
      </form>
      {provisioning?.provisioning_secret && (
        <div className="av-credentials" role="status">
          <strong>One-time ESP32 provisioning values</strong>
          <p>Vidyut OS stores only an encrypted copy. Use &ldquo;Provision ESP32 via USB&rdquo; in the unified panel below to push room credentials and tenant key to the board.</p>
          <div className="av-list-row"><span>Beacon code</span><code>{provisioning.beacon_code}</code></div>
          <div className="av-list-row"><span>Signing secret</span><code className="av-temp-password">{provisioning.provisioning_secret}</code></div>
        </div>
      )}
      <div className="av-list">
        {beacons.map((beacon) => (
          <div className="av-list-row" key={beacon.id}>
            <div>
              {editingBeaconId === beacon.id
                ? <form className="av-inline-form" onSubmit={(event) => { event.preventDefault(); void renameBeacon(beacon); }}><label>Display name<input required maxLength="100" value={editingBeaconName} onChange={(event) => setEditingBeaconName(event.target.value)} /></label><button className="av-secondary">Save name</button></form>
                : <><strong>{beacon.name}</strong><small>{beacon.scope === 'HOSTEL' ? `${beacon.hostel_block} · ${beacon.wing_name} · ` : ''}Beacon code {beacon.beacon_code || 'not provisioned'} · {beacon.is_active ? 'Active' : 'Inactive'}</small></>}
            </div>
            <label className="av-rssi-slider">Min {beacon.min_rssi} dBm<input type="range" min="-85" max="-65" value={beacon.min_rssi} onChange={(event) => updateRssi(beacon, event.target.value)} /></label>
            {!beacon.is_provisioned && <span className="av-status is-absent">Provisioning required</span>}
            <button type="button" className="av-secondary" onClick={() => { setEditingBeaconId(editingBeaconId === beacon.id ? '' : beacon.id); setEditingBeaconName(beacon.name); }}>Rename</button>
            <button type="button" className="av-secondary" onClick={() => rotateKey(beacon)}>{beacon.is_provisioned ? 'Rotate key' : 'Generate code'}</button>
            <button type="button" className="av-secondary" onClick={() => toggle(beacon)}>{beacon.is_active ? 'Deactivate' : 'Activate'}</button>
          </div>
        ))}
        {!beacons.length && <p className="av-empty">No beacons configured for this scope.</p>}
      </div>
    </section>
  );
}

export function BeaconManagerPortal({ apiUrl, modules }) {
  const [beaconRefreshKey, setBeaconRefreshKey] = useState(0);
  const scopes = [
    ...(modules?.class_attendance ? ['CLASS'] : []),
    ...(modules?.hostel_attendance ? ['HOSTEL'] : [])
  ];
  return (
    <div className="av-root">
      <header className="av-heading">
        <span className="av-brand-mark">VO</span>
        <div><p className="av-kicker">VIDYUT OS</p><h1>Beacon management</h1></div>
      </header>
      {!scopes.length && <p className="av-empty">Beacon attendance modules are not enabled for this college.</p>}
      {scopes.map((scope) => <BeaconManager key={scope} apiUrl={apiUrl} scope={scope} refreshTrigger={beaconRefreshKey} />)}
      <BeaconProvisioningPanel apiUrl={apiUrl} onRegistered={() => setBeaconRefreshKey((k) => k + 1)} />
    </div>
  );
}
