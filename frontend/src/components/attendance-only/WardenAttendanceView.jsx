import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../api';
import { extractErrorMessage } from '../../utils/errorParser.ts';
import { StatusPill } from '../ui/DesignSystem';
import DeanStaffManager from '../DeanStaffManager';
import StaffAccountAccess from '../StaffAccountAccess';
import { AttendanceShell, applyOptimisticOverride, applyOptimisticSessionClose } from './AttendanceShell';
import { STATUS_POLL_TIMEOUT_MS, downloadPdf, localDateString, requestJson } from './attendanceApi';
import { DailyReportsPanel } from './DailyReportsPanel';
import { OverrideReasonDrawer } from './OverrideReasonDrawer';
import { SessionCards } from './SessionCards';

export function WardenAttendance({ apiUrl, modules, user }) {
  const [tab, setTab] = useState('rollcall');
  const [beacons, setBeacons] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [hostels, setHostels] = useState([]);
  const assignedHostel = String(user?.hostel_block || '').trim();
  const [hostelBlock, setHostelBlock] = useState(assignedHostel);
  const [wing, setWing] = useState('');
  const [selectedBeaconIds, setSelectedBeaconIds] = useState([]);
  const [duration, setDuration] = useState('3');
  const [starting, setStarting] = useState(false);
  const [overrideTarget, setOverrideTarget] = useState(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const reloadInFlightRef = useRef(false);
  const reload = useCallback(async ({ signal, skipIfInFlight = false } = {}) => {
    if (!modules?.hostel_attendance) {
      setBeacons([]);
      setSessions([]);
      return;
    }
    if (skipIfInFlight && reloadInFlightRef.current) return;
    reloadInFlightRef.current = true;
    try {
      const reqOpts = { signal, timeoutMs: STATUS_POLL_TIMEOUT_MS, retryOnTransient: true };
      const [beaconList, liveSessions] = await Promise.all([
        requestJson(apiUrl, '/beacons?scope=HOSTEL', reqOpts),
        requestJson(apiUrl, '/sessions?scope=HOSTEL', reqOpts)
      ]);
      if (signal?.aborted) return;
      setBeacons(beaconList);
      setSessions(liveSessions);
    } finally {
      reloadInFlightRef.current = false;
    }
  }, [apiUrl, modules?.hostel_attendance]);
  useEffect(() => {
    const controller = new AbortController();
    void reload({ signal: controller.signal }).catch((loadError) => {
      if (!controller.signal.aborted && loadError?.name !== 'AbortError') {
        setError(extractErrorMessage(loadError));
      }
    });
    return () => controller.abort();
  }, [reload]);
  useEffect(() => {
    let active = true;
    apiFetch(`${apiUrl}/api/hostels/config`)
      .then(async (response) => {
        const data = await response.json().catch(() => []);
        if (!response.ok) throw new Error(extractErrorMessage(data, 'Could not load configured hostel wings.'));
        if (!active) return;
        setHostels(data);
        const initialHostel = assignedHostel && assignedHostel.toLowerCase() !== 'all'
          ? assignedHostel
          : data[0]?.name || '';
        setHostelBlock((current) => current || initialHostel);
        setWing((current) => current || data.find((item) => item.name === initialHostel)?.wings?.[0] || '');
      })
      .catch((loadError) => { if (active) setError(extractErrorMessage(loadError)); });
    return () => { active = false; };
  }, [apiUrl, assignedHostel]);
  const run = async (action, success) => {
    setError('');
    try {
      const result = await action();
      setMessage(typeof success === 'function' ? success(result) : success);
      await reload();
    }
    catch (actionError) { setError(extractErrorMessage(actionError)); }
  };
  const start = async (event) => {
    event.preventDefault();
    if (starting) return;
    if (!selectedBeaconIds.length) {
      setError('Choose at least one active beacon for this hostel and wing.');
      return;
    }
    setStarting(true);
    try {
      await run(() => requestJson(apiUrl, '/sessions', {
        method: 'POST',
        body: JSON.stringify({
          scope: 'HOSTEL',
          hostel_block: hostelBlock,
          wing_name: wing,
          beacon_id: selectedBeaconIds[0],
          beacon_ids: selectedBeaconIds,
          duration_minutes: duration === 'manual' ? null : Number(duration)
        })
      }), `${wing === 'ALL' ? 'All-wing' : 'Wing'} roll call started.`);
    } finally {
      setStarting(false);
    }
  };
  const close = async (session) => {
    setError('');
    const prevSessions = sessions;
    setSessions((current) => applyOptimisticSessionClose(current, session.id));
    try {
      const result = await requestJson(apiUrl, `/sessions/${encodeURIComponent(session.id)}/close`, { method: 'POST' });
      setMessage(result.report_queued
        ? 'Roll call closed. Downloading the attendance report; an email copy is also queued.'
        : 'Roll call closed. Downloading the attendance report.');
      try {
        await downloadPdf(
          apiUrl,
          `/reports/session/${encodeURIComponent(session.id)}.pdf`,
          `${localDateString()}-${(session.wing_name || 'hostel-roll-call').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-attendance.pdf`
        );
      } catch (downloadError) {
        setError(`Roll call closed, but its PDF could not be downloaded: ${extractErrorMessage(downloadError)}`);
      }
      await reload().catch((loadError) => setError(extractErrorMessage(loadError)));
    } catch (closeError) {
      setSessions(prevSessions);
      setError(extractErrorMessage(closeError));
    }
  };
  const override = (session, item) => {
    setOverrideTarget({ session, item });
  };

  const submitOverride = async (session, item, reason) => {
    const nextStatus = item.status === 'PRESENT' ? 'ABSENT' : 'PRESENT';
    const prevSessions = sessions;
    setSessions((current) => applyOptimisticOverride(current, session.id, item.student_id, nextStatus));
    setError('');
    try {
      await requestJson(apiUrl, `/sessions/${encodeURIComponent(session.id)}/override`, {
        method: 'POST',
        body: JSON.stringify({ student_id: item.student_id, status: nextStatus, reason }),
      });
      setMessage('Roll-call override recorded.');
      void reload().catch(() => {});
    } catch (overrideError) {
      setSessions(prevSessions);
      setError(extractErrorMessage(overrideError));
    }
  };
  const tabs = [
    ...(modules?.hostel_attendance ? [{ id: 'rollcall', label: 'Wing Roll Call' }] : []),
    ...(modules?.hostel_attendance ? [{ id: 'reports', label: 'Reports' }] : [])
  ];
  const selectedHostel = hostels.find((item) => item.name === hostelBlock);
  const availableBeacons = beacons.filter((beacon) => (
    beacon.is_active
    && beacon.is_provisioned
    && beacon.hostel_block?.toLowerCase() === hostelBlock.toLowerCase()
    && (wing.toUpperCase() === 'ALL' || beacon.wing_name?.toLowerCase() === wing.toLowerCase() || beacon.wing_name?.toUpperCase() === 'ALL')
  ));
  const updateWing = (value) => {
    setWing(value);
    setSelectedBeaconIds([]);
  };
  const toggleBeaconSelection = (beaconId) => {
    setSelectedBeaconIds((current) => current.includes(beaconId)
      ? current.filter((id) => id !== beaconId)
      : [...current, beaconId]);
  };
  return (
    <AttendanceShell title="Warden attendance" tabs={tabs} tab={tab} setTab={setTab} error={error} message={message} setMessage={setMessage} onRetry={() => {
      setError('');
      return reload().catch((loadError) => setError(extractErrorMessage(loadError)));
    }}>
      {tab === 'rollcall' && <section className={`av-panel${sessions.length ? ' av-live-container' : ''}`}>
        {sessions.length ? (
          <div className="av-live-session-stage">
            <div className="av-row-between">
              <div><h2>Wing roll call is live</h2><p className="av-subtitle">Record a manual check-in only if a resident cannot use their phone.</p></div>
              <StatusPill tone="live"><span className="av-live-dot" /> LIVE</StatusPill>
            </div>
            <SessionCards apiUrl={apiUrl} sessions={sessions} onClose={close} onOverride={override} />
          </div>
        ) : (
          <>
        <h2>Open hostel roll call</h2>
        <p className="av-subtitle">Select a hostel, wing, and one or more provisioned beacons.</p>
        <form className="av-form-grid" onSubmit={start}>
          <label>Hostel<select required value={hostelBlock} onChange={(event) => { setHostelBlock(event.target.value); setWing(''); setSelectedBeaconIds([]); }} disabled={assignedHostel && assignedHostel.toLowerCase() !== 'all'}><option value="">Choose hostel</option>{hostels.map((hostel) => <option key={hostel.hostel_id} value={hostel.name}>{hostel.name}</option>)}</select></label>
          <label>Wing<select required value={wing} onChange={(event) => updateWing(event.target.value)}><option value="">Choose wing</option>{selectedHostel?.wings?.map((item) => <option key={item} value={item}>{item}</option>)}<option value="ALL">All wings</option></select></label>
          <label>Session duration<select value={duration} onChange={(event) => setDuration(event.target.value)}><option value="2">2 minutes</option><option value="3">3 minutes</option><option value="5">5 minutes</option><option value="manual">Manual stop</option></select></label>
          <fieldset className="av-choice-field">
            <legend>Active beacon(s) for this selection</legend>
            {availableBeacons.map((beacon) => (
              <label className="av-beacon-option" key={beacon.id}>
                <input type="checkbox" checked={selectedBeaconIds.includes(beacon.id)} onChange={() => toggleBeaconSelection(beacon.id)} />
                <span><strong>{beacon.name}</strong><small>{beacon.wing_name} · code {beacon.beacon_code}</small></span>
              </label>
            ))}
            {!availableBeacons.length && <p className="av-empty">No active, provisioned beacon matches this hostel and wing. Ask the Beacon Manager to configure one.</p>}
          </fieldset>
          <button className="av-primary" disabled={starting || !hostelBlock || !wing || !selectedBeaconIds.length}>{starting ? 'Starting…' : 'Start roll call'}</button>
        </form>
          </>
        )}
      </section>}
      {tab === 'reports' && <DailyReportsPanel apiUrl={apiUrl} scope="HOSTEL" />}
      <OverrideReasonDrawer
        target={overrideTarget}
        onClose={() => setOverrideTarget(null)}
        onSubmit={submitOverride}
      />
    </AttendanceShell>
  );
}

export function DeanAttendance({ apiUrl, user }) {
  return <AttendanceShell title="Institute staff" tabs={[{ id: 'staff', label: 'Staff & Faculty' }]} tab="staff" setTab={() => {}}>
    <DeanStaffManager apiUrl={apiUrl} />
    <StaffAccountAccess apiUrl={apiUrl} user={user} />
  </AttendanceShell>;
}
