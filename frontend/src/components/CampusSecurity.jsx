import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api';
import { getCached, setCached } from '../cache';
import { ListRowSkeleton } from './SkeletonLoader';
import { StatusPill } from './ui/DesignSystem';

async function readResponse(response, fallback) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || fallback);
  return data;
}

function localInputValue(isoValue) {
  if (!isoValue) return '';
  const date = new Date(isoValue);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function WardenOutpassPanel({ apiUrl }) {
  const [outpasses, setOutpasses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const [remarkById, setRemarkById] = useState({});
  const [timesById, setTimesById] = useState({});

  const loadOutpasses = useCallback(async () => {
    try {
      const data = await readResponse(
        await apiFetch(`${apiUrl}/api/outpasses?status=Pending`),
        'Could not load pending outpasses.'
      );
      setOutpasses(data.outpasses || []);
      setTimesById((current) => {
        const next = { ...current };
        (data.outpasses || []).forEach((item) => {
          if (!next[item.pass_id]) {
            next[item.pass_id] = {
              departure_at: localInputValue(item.departure_at),
              return_at: localInputValue(item.return_at)
            };
          }
        });
        return next;
      });
      setError('');
    } catch (loadError) {
      setError(loadError.message || 'Could not load pending outpasses.');
    } finally {
      setLoading(false);
    }
  }, [apiUrl]);

  // Pending requests are server-owned state and load when this panel opens.
  // oxlint-disable-next-line react/set-state-in-effect
  useEffect(() => { loadOutpasses(); }, [loadOutpasses]);

  const review = async (pass, decision) => {
    setBusyId(pass.pass_id);
    setError('');
    try {
      const times = timesById[pass.pass_id] || {};
      const data = await readResponse(
        await apiFetch(`${apiUrl}/api/outpasses/review`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pass_id: pass.pass_id,
            decision,
            departure_at: times.departure_at ? new Date(times.departure_at).toISOString() : pass.departure_at,
            return_at: times.return_at ? new Date(times.return_at).toISOString() : pass.return_at,
            remark: remarkById[pass.pass_id] || ''
          })
        }),
        'Could not review this outpass.'
      );
      if (data?.queuedOffline) {
        setError('');
      }
      setOutpasses((current) => current.filter((item) => item.pass_id !== pass.pass_id));
    } catch (reviewError) {
      setError(reviewError.message || 'Could not review this outpass.');
    } finally {
      setBusyId('');
    }
  };

  return (
    <div>
      <div className="ptm-drill-header"><h1 className="ptm-page-title">Outpass review</h1></div>
      {error && <div className="ptm-alert-error" role="alert">{error}</div>}
      <div className="ptm-card">
        <div className="ptm-section-title">Pending requests</div>
        {loading ? <ListRowSkeleton count={3} /> : outpasses.length === 0 ? <p className="ptm-list-sub">There are no pending outpass requests.</p> : (
          <div className="divide-y divide-[var(--vidyut-border)]">
            {outpasses.map((pass) => (
              <article className="py-3 first:pt-0 last:pb-0 flex flex-col gap-2.5" key={pass.pass_id}>
                <div className="ptm-list-title tabular-nums">{pass.student_id} · {pass.pass_type} pass</div>
                <div className="ptm-list-sub">{pass.destination} · {pass.purpose}</div>
                <p className="ptm-list-sub">Times validate in college time zone.</p>
                <div className="ptm-grid-2">
                  <label className="ptm-label">Approved departure
                    <input className="ptm-input" type="datetime-local" value={timesById[pass.pass_id]?.departure_at || ''} onChange={(event) => setTimesById((current) => ({ ...current, [pass.pass_id]: { ...current[pass.pass_id], departure_at: event.target.value } }))} />
                  </label>
                  <label className="ptm-label">Approved return
                    <input className="ptm-input" type="datetime-local" value={timesById[pass.pass_id]?.return_at || ''} onChange={(event) => setTimesById((current) => ({ ...current, [pass.pass_id]: { ...current[pass.pass_id], return_at: event.target.value } }))} />
                  </label>
                </div>
                <label className="ptm-label">Warden note
                  <input className="ptm-input" maxLength={500} value={remarkById[pass.pass_id] || ''} onChange={(event) => setRemarkById((current) => ({ ...current, [pass.pass_id]: event.target.value }))} />
                </label>
                <div className="ptm-row-between">
                  <button type="button" className="ptm-btn-secondary" disabled={Boolean(busyId)} onClick={() => review(pass, 'reject')}>Reject</button>
                  <button type="button" className="ptm-btn-primary" disabled={Boolean(busyId)} onClick={() => review(pass, 'approve')}>{busyId === pass.pass_id ? 'Saving…' : 'Approve exact times'}</button>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function WardenLeavePassPanel({
  apiUrl,
  user,
  leavePasses = [],
  attendanceLogs = [],
  onLeavePassesChange,
  onAttendanceLogsChange
}) {
  const [busyId, setBusyId] = useState('');
  const [remarkById, setRemarkById] = useState({});
  const [error, setError] = useState('');
  const [now, setNow] = useState(() => new Date());
  const leaveCacheKey = `warden_leave_passes_${user?.college_id || 'college'}_${user?.hostel_block || 'hostel'}`;
  const attendanceCacheKey = `warden_attendance_logs_${user?.college_id || 'college'}_${user?.hostel_block || 'hostel'}`;
  const digitalPasses = leavePasses.filter((pass) => Boolean(pass.leave_type));
  const pendingPasses = digitalPasses.filter((pass) => ['Pending', 'Pending Warden Approval'].includes(pass.status));
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const approvedPasses = digitalPasses.filter((pass) => pass.status === 'Approved');
  const currentlyOnLeave = approvedPasses.filter((pass) => (
    (pass.from_date || pass.departure_at?.slice(0, 10) || '') <= today
    && (pass.to_date || pass.return_at?.slice(0, 10) || '') >= today
  ));
  const currentlyOutside = approvedPasses.filter((pass) => !pass.actual_return_at);
  const returnedPasses = approvedPasses.filter((pass) => Boolean(pass.actual_return_at));

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  const review = async (pass, decision) => {
    if (busyId) return;
    setBusyId(pass.pass_id);
    setError('');
    const finalStatus = decision === 'approved' ? 'Approved' : 'Rejected';
    const previousPasses = leavePasses;
    const previousLogs = attendanceLogs;
    const optimisticPasses = leavePasses.map((item) => item.pass_id === pass.pass_id
      ? { ...item, status: finalStatus, warden_remark: remarkById[pass.pass_id] || '' }
      : item);
    onLeavePassesChange?.(optimisticPasses);
    setCached(leaveCacheKey, optimisticPasses);
    if (decision === 'approved') {
      const start = new Date(`${pass.from_date || pass.departure_at?.slice(0, 10)}T00:00:00Z`);
      const end = new Date(`${pass.to_date || pass.return_at?.slice(0, 10)}T00:00:00Z`);
      const approvedLogs = [];
      for (let day = new Date(start); day <= end; day.setUTCDate(day.getUTCDate() + 1)) {
        const date = `${day.getUTCFullYear()}-${String(day.getUTCMonth() + 1).padStart(2, '0')}-${String(day.getUTCDate()).padStart(2, '0')}`;
        approvedLogs.push({
          log_id: `local-${pass.pass_id}-${date}`,
          student_id: pass.student_id,
          student_name: pass.student_name,
          hostel_block: pass.hostel_block,
          wing: pass.wing || '',
          room: pass.room || '',
          date,
          time: '',
          status: 'On Approved Leave',
          verified_method: 'warden_approved_leave',
          optimistic: true
        });
      }
      const nextLogs = [
        ...approvedLogs,
        ...attendanceLogs.filter((log) => !approvedLogs.some((approved) => String(approved.student_id || '').toUpperCase() === String(log.student_id || '').toUpperCase() && approved.date === log.date))
      ];
      onAttendanceLogsChange?.(nextLogs);
      setCached(attendanceCacheKey, nextLogs);
    }

    try {
      const data = await readResponse(
        await apiFetch(`${apiUrl}/api/leave/action`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pass_id: pass.pass_id,
            status: finalStatus,
            warden_remark: remarkById[pass.pass_id] || ''
          })
        }),
        'Could not review this leave pass.'
      );
      const updatedPasses = optimisticPasses.map((item) => (
        item.pass_id === pass.pass_id
          ? (data.leave_pass || { ...item, queuedOffline: Boolean(data.queuedOffline) })
          : item
      ));
      onLeavePassesChange?.(updatedPasses);
      setCached(leaveCacheKey, updatedPasses);
    } catch (reviewError) {
      onLeavePassesChange?.(previousPasses);
      setCached(leaveCacheKey, previousPasses);
      if (decision === 'approved') {
        onAttendanceLogsChange?.(previousLogs);
        setCached(attendanceCacheKey, previousLogs);
      }
      setError(reviewError.message || 'Could not review this leave pass.');
    } finally {
      setBusyId('');
    }
  };

  return (
    <div>
      <div className="ptm-drill-header"><h1 className="ptm-page-title">Digital Leave Passes</h1></div>
      {error && <div className="ptm-alert-error" role="alert">{error}</div>}
      <div className="ptm-card">
        <div className="ptm-section-title">Pending Warden approval</div>
        <p className="ptm-list-sub">Approved passes mark the student on leave for the selected dates.</p>
        {pendingPasses.length === 0 ? <p className="ptm-list-sub">There are no pending leave requests.</p> : (
          <div className="divide-y divide-[var(--vidyut-border)]">
            {pendingPasses.map((pass) => {
              const phoneLink = String(pass.parent_phone || '').replace(/[^\d+]/g, '');
              return (
                <article className="py-3 first:pt-0 last:pb-0 flex flex-col gap-2" key={pass.pass_id}>
                  <div className="ptm-list-title">{pass.student_name || pass.student_id} · {pass.leave_type || pass.pass_type}</div>
                  <div className="ptm-list-sub tabular-nums">{pass.student_id} · {pass.hostel_block} · {pass.wing || 'Wing not assigned'} · Room {pass.room || '-'}</div>
                  <div className="ptm-list-sub tabular-nums"><strong>Dates:</strong> {pass.from_date || pass.departure_at?.slice(0, 10)} — {pass.to_date || pass.return_at?.slice(0, 10)}</div>
                  <div className="ptm-list-sub"><strong>Destination:</strong> {pass.destination}</div>
                  <div className="ptm-list-sub"><strong>Reason:</strong> {pass.reason || pass.purpose}</div>
                  {phoneLink && <a className="ptm-btn-secondary !inline-flex !w-auto no-underline self-start tabular-nums" href={`tel:${phoneLink}`}>☎ Call parent · {pass.parent_phone}</a>}
                  <label className="ptm-label">Warden remark
                    <input className="ptm-input" maxLength={500} value={remarkById[pass.pass_id] || ''} onChange={(event) => setRemarkById((current) => ({ ...current, [pass.pass_id]: event.target.value }))} />
                  </label>
                  <div className="ptm-row-between">
                    <button type="button" className="ptm-btn-secondary" disabled={Boolean(busyId)} onClick={() => review(pass, 'rejected')}>{busyId === pass.pass_id ? 'Saving…' : '✕ Reject'}</button>
                    <button type="button" className="ptm-btn-primary" disabled={Boolean(busyId)} onClick={() => review(pass, 'approved')}>{busyId === pass.pass_id ? 'Saving…' : '✓ Approve'}</button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
      <div className="ptm-card">
        <div className="ptm-section-title">Students Currently on Approved Leave</div>
        {currentlyOnLeave.length === 0 ? <p className="ptm-list-sub">No approved passes cover today.</p> : (
          <div className="ptm-list">
            {currentlyOnLeave.map((pass) => (
              <article className="ptm-list-row" key={`today-${pass.pass_id}`}>
                <div className="ptm-list-main">
                  <div className="ptm-list-title tabular-nums">{pass.student_name || pass.student_id} · {pass.student_id}</div>
                  <div className="ptm-list-sub tabular-nums">{pass.hostel_block} · {pass.wing || 'Wing not assigned'} · Room {pass.room || '-'}</div>
                  <div className="ptm-list-sub"><strong>Destination:</strong> {pass.destination}</div>
                  <div className="ptm-list-sub tabular-nums"><strong>Approved range:</strong> {pass.from_date} — {pass.to_date}</div>
                  <div className="ptm-list-sub tabular-nums"><strong>Return by:</strong> {pass.to_date} · {pass.expected_return_time || '22:00'}</div>
                </div>
                {pass.actual_return_at ? (
                  <span className="ptm-status-badge tabular-nums bg-[var(--status-info-bg)] text-[var(--status-info-text)] border border-[var(--status-info-border)]">
                    Returned {pass.actual_return_at}
                  </span>
                ) : (
                  <StatusPill tone="success">Currently outside</StatusPill>
                )}
              </article>
            ))}
          </div>
        )}
      </div>
      <div className="ptm-card">
        <div className="ptm-section-title">🚶 Currently Outside Campus</div>
        {currentlyOutside.length === 0 ? <p className="ptm-list-sub">No approved passes are awaiting a beacon return.</p> : (
          <div className="ptm-list">
            {currentlyOutside.map((pass) => {
              const deadline = new Date(`${pass.to_date}T${pass.expected_return_time || '22:00'}:00`);
              const overdue = Number.isFinite(deadline.getTime()) && now > deadline;
              const studentPhone = String(pass.phone || '').replace(/[^\d+]/g, '');
              const parentPhone = String(pass.parent_phone || '').replace(/[^\d+]/g, '');
              return (
                <article
                  className={`ptm-list-row ${overdue ? 'border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] rounded-[var(--radius-md)] p-3' : ''}`}
                  key={`outside-${pass.pass_id}`}
                >
                  <div className="ptm-list-main">
                    <div className="ptm-list-title tabular-nums">{pass.student_name || pass.student_id} · {pass.student_id}</div>
                    <div className="ptm-list-sub tabular-nums">{pass.hostel_block} · {pass.wing || 'Wing not assigned'} · Room {pass.room || '-'}</div>
                    <div className="ptm-list-sub"><strong>Destination:</strong> {pass.destination}</div>
                    <div className="ptm-list-sub tabular-nums"><strong>Allowed deadline:</strong> {pass.to_date} · {pass.expected_return_time || '22:00'}</div>
                    {overdue && <span className="ptm-status-badge bg-[var(--status-danger-bg)] text-[var(--status-danger-text)] border border-[var(--status-danger-border)]">🚨 OVERDUE — PAST RETURN TIME</span>}
                    <div className="ptm-row-between !justify-start gap-2 mt-2">
                      {studentPhone && <a className="ptm-btn-secondary !w-auto no-underline" href={`tel:${studentPhone}`}>☎ Call student</a>}
                      {parentPhone && <a className="ptm-btn-secondary !w-auto no-underline" href={`tel:${parentPhone}`}>☎ Call parent</a>}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
      <div className="ptm-card">
        <div className="ptm-section-title">🏠 Returned to Hostel Log</div>
        {returnedPasses.length === 0 ? <p className="ptm-list-sub">No beacon-verified returns yet.</p> : (
          <div className="ptm-list">
            {returnedPasses.map((pass) => (
              <article className="ptm-list-row" key={`returned-${pass.pass_id}`}>
                <div className="ptm-list-main">
                  <div className="ptm-list-title tabular-nums">{pass.student_name || pass.student_id} · {pass.student_id}</div>
                  <div className="ptm-list-sub tabular-nums">{pass.hostel_block} · {pass.wing || 'Wing not assigned'} · Room {pass.room || '-'}</div>
                  <div className="ptm-list-sub"><strong>Destination:</strong> {pass.destination}</div>
                  <div className="ptm-list-sub tabular-nums"><strong>Allowed deadline:</strong> {pass.to_date} · {pass.expected_return_time || '22:00'}</div>
                  <div className="ptm-list-sub tabular-nums"><strong>Actual beacon return:</strong> {pass.actual_return_at}</div>
                  <div className="ptm-list-sub tabular-nums"><strong>Verified wing beacon:</strong> {pass.return_beacon_id}</div>
                  {pass.return_timing && <div className="ptm-list-sub tabular-nums">{pass.return_timing}</div>}
                </div>
                {pass.return_status === 'Returned Late' ? (
                  <span className="ptm-status-badge bg-[var(--status-danger-bg)] text-[var(--status-danger-text)] border border-[var(--status-danger-border)]">
                    🚨 Returned Late (After Deadline)
                  </span>
                ) : (
                  <StatusPill tone="success">✅ Returned On Time / Early</StatusPill>
                )}
              </article>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function WardenAttendancePanel({ apiUrl, user }) {
  const hostel = user?.hostel_block || '';
  const configCacheKey = `warden_attendance_config_${user?.college_id || 'college'}_${hostel}`;
  const [sessions, setSessions] = useState([]);
  const [selectedSession, setSelectedSession] = useState(null);
  const [records, setRecords] = useState([]);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [studentId, setStudentId] = useState('');
  const [reason, setReason] = useState('');
  const [exceptionStatus, setExceptionStatus] = useState('Present');
  const [showExceptionForm, setShowExceptionForm] = useState(false);
  const [config, setConfig] = useState(() => ({
    start_time: '21:00',
    end_time: '22:00',
    wings: [],
    wing_beacons: {},
    test_mode: false,
    ...getCached(configCacheKey)
  }));
  const [configBusy, setConfigBusy] = useState(false);

  const loadConfig = useCallback(async () => {
    try {
      const data = await readResponse(
        await apiFetch(`${apiUrl}/api/warden/attendance-config`),
        'Could not load attendance settings.'
      );
      setConfig({
        start_time: data.start_time || '21:00',
        end_time: data.end_time || '22:00',
        wings: Array.isArray(data.wings) ? data.wings : [],
        wing_beacons: data.wing_beacons || {},
        test_mode: Boolean(data.test_mode)
      });
      setCached(configCacheKey, {
        start_time: data.start_time || '21:00',
        end_time: data.end_time || '22:00',
        wings: Array.isArray(data.wings) ? data.wings : [],
        wing_beacons: data.wing_beacons || {},
        test_mode: Boolean(data.test_mode)
      });
    } catch (configError) {
      setError(configError.message || 'Could not load attendance settings.');
    }
  }, [apiUrl, configCacheKey]);

  // Attendance settings are server-owned and load when this panel opens.
  // oxlint-disable-next-line react/set-state-in-effect
  useEffect(() => { loadConfig(); }, [loadConfig]);

  const loadSessions = useCallback(async () => {
    try {
      const data = await readResponse(
        await apiFetch(`${apiUrl}/api/attendance/sessions?hostel_block=${encodeURIComponent(hostel)}`),
        'Could not load roll calls.'
      );
      setSessions(data.sessions || []);
      setSelectedSession((current) => {
        const latest = (data.sessions || []).find((item) => item.session_id === current?.session_id);
        if (current && latest?.status !== current.status) return latest || current;
        if (!current) return (data.sessions || []).find((item) => item.status === 'Open') || null;
        return current;
      });
    } catch (loadError) {
      setError(loadError.message || 'Could not load roll calls.');
    }
  }, [apiUrl, hostel]);

  // Roll-call sessions are server-owned state and load when this panel opens.
  // oxlint-disable-next-line react/set-state-in-effect
  useEffect(() => { loadSessions(); }, [loadSessions]);

  const loadSelected = useCallback(async ({ signal } = {}) => {
    if (!selectedSession) return;
    try {
      const sessionData = await readResponse(
        await apiFetch(`${apiUrl}/api/attendance/sessions/${encodeURIComponent(selectedSession.session_id)}`, { signal }),
        'Could not load roll-call records.'
      );
      if (signal?.aborted) return;
      setRecords(sessionData.records || []);
      setError('');
    } catch (loadError) {
      if (loadError?.name === 'AbortError' || signal?.aborted) return;
      setError(loadError.message || 'Could not refresh this roll call.');
    }
  }, [apiUrl, selectedSession]);

  // Refreshes the selected session from the server and binds the live QR.
  useEffect(() => {
    if (!selectedSession) return undefined;
    let active = true;
    let inFlight = false;
    let activeController = null;
    const poll = async (skipIfInFlight) => {
      if (!active || (skipIfInFlight && inFlight)) return;
      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      try {
        await loadSelected({ signal: controller.signal });
        if (skipIfInFlight && active && !controller.signal.aborted) {
          await loadSessions();
        }
      } finally {
        if (activeController === controller) activeController = null;
        inFlight = false;
      }
    };
    // oxlint-disable-next-line react/set-state-in-effect
    void poll(false);
    const timer = window.setInterval(() => {
      if (!document.hidden) void poll(true);
    }, 10000);
    return () => {
      active = false;
      window.clearInterval(timer);
      activeController?.abort();
    };
  }, [loadSelected, loadSessions, selectedSession]);

  const startRollCall = async () => {
    setBusy(true);
    setError('');
    try {
      const data = await readResponse(
        await apiFetch(`${apiUrl}/api/attendance/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        }),
        'Could not start roll call.'
      );
      setSelectedSession(data.session);
      await loadSessions();
    } catch (startError) {
      setError(startError.message || 'Could not start roll call.');
    } finally {
      setBusy(false);
    }
  };

  const saveConfig = async (event) => {
    event.preventDefault();
    setConfigBusy(true);
    setError('');
    const previousConfig = getCached(configCacheKey);
    setCached(configCacheKey, config);
    try {
      const data = await readResponse(
        await apiFetch(`${apiUrl}/api/warden/attendance-config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            start_time: config.start_time,
            end_time: config.end_time,
            wing_beacons: config.wing_beacons,
            test_mode: Boolean(config.test_mode)
          })
        }),
        'Could not save attendance settings.'
      );
      setError('');
      await loadConfig();
      setMessage(data.message || 'Attendance settings saved.');
    } catch (saveError) {
      setCached(configCacheKey, previousConfig);
      setError(saveError.message || 'Could not save attendance settings.');
    } finally {
      setConfigBusy(false);
    }
  };

  const saveException = async (event) => {
    event.preventDefault();
    if (!selectedSession) return;
    setBusy(true);
    setError('');
    try {
      await readResponse(
        await apiFetch(`${apiUrl}/api/attendance/exceptions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            session_id: selectedSession.session_id,
            student_id: studentId,
            status: exceptionStatus,
            reason
          })
        }),
        'Could not save this attendance exception.'
      );
      setStudentId('');
      setReason('');
      await loadSelected();
    } catch (exceptionError) {
      setError(exceptionError.message || 'Could not save this attendance exception.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="ptm-drill-header"><h1 className="ptm-page-title">Night roll call · {hostel}</h1></div>
      {error && <div className="ptm-alert-error" role="alert">{error}</div>}
      {message && <div className="ptm-sync-note" role="status">{message}</div>}
      <div className="ptm-card">
        <div className="ptm-section-title">Attendance time and BLE beacon settings</div>
        <p className="ptm-list-sub">Set the daily window and wing ESP32 beacon names.</p>
        <form className="ptm-form-stack" onSubmit={saveConfig}>
          <div className="ptm-grid-2">
            <label className="ptm-label">Attendance starts
              <input className="ptm-input tabular-nums" type="time" required value={config.start_time} onChange={(event) => setConfig((current) => ({ ...current, start_time: event.target.value }))} />
            </label>
            <label className="ptm-label">Attendance ends
              <input className="ptm-input tabular-nums" type="time" required value={config.end_time} onChange={(event) => setConfig((current) => ({ ...current, end_time: event.target.value }))} />
            </label>
          </div>
          <div className="border-t border-[var(--vidyut-border)] pt-3.5 mt-1">
            <div className="ptm-section-title">Expected BLE beacon per wing</div>
            <p className="ptm-list-sub mb-2.5">Exact advertised BLE name for each wing ESP32 beacon.</p>
            <div className="ptm-grid-2">
              {config.wings.length === 0
                ? <p className="ptm-list-sub">No wings are configured for {hostel}. Ask your Dean to configure this hostel’s wings first.</p>
                : config.wings.map((wing) => (
                  <label className="ptm-label" key={wing}>{wing} beacon name
                    <input
                      className="ptm-input"
                      maxLength={128}
                      value={config.wing_beacons?.[wing] || ''}
                      onChange={(event) => setConfig((current) => ({
                        ...current,
                        wing_beacons: { ...current.wing_beacons, [wing]: event.target.value }
                      }))}
                      placeholder={`e.g. ${wing}-BEACON`}
                    />
                  </label>
                ))}
            </div>
          </div>
          <label className="ptm-list-sub" style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            <input
              type="checkbox"
              checked={Boolean(config.test_mode)}
              onChange={(event) => setConfig((current) => ({ ...current, test_mode: event.target.checked }))}
            />
            <span>
              Enable Test Mode for simulated wing beacon checks
              <br />
              <strong>Use only for supervised testing.</strong> When enabled, a student can simulate a beacon without being physically near it.
            </span>
          </label>
          <button type="submit" className="ptm-btn-primary" disabled={configBusy}>{configBusy ? 'Saving…' : 'Save attendance settings'}</button>
        </form>
      </div>
      <div className="ptm-card">
        <div className="ptm-section-title">Roll calls</div>
        <button type="button" className="ptm-btn-primary tabular-nums" disabled={busy} onClick={startRollCall}>
          {busy ? 'Please wait…' : `Start roll call (${config.start_time}–${config.end_time})`}
        </button>
        <div className="ptm-list">
          {sessions.map((session) => (
            <button type="button" className="ptm-list-row" key={session.session_id} onClick={() => setSelectedSession(session)}>
              <span className="ptm-list-main">
                <span className="ptm-list-title tabular-nums">{session.session_date} · {session.hostel_block}</span>
                <span className="ptm-list-sub tabular-nums">{session.status} · closes {new Date(session.closes_at).toLocaleTimeString()}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
      {selectedSession && (
        <>
          {selectedSession.status === 'Open' && (
            <div className="ptm-sync-note" role="status">
              Roll call active — students verify wing beacon + blink check.
            </div>
          )}
          <div className="ptm-card">
            <div className="ptm-section-title tabular-nums">Recorded attendance ({records.length})</div>
            {records.length === 0 ? <p className="ptm-list-sub">No students marked yet; unmarked residents mark absent at close.</p> : (
              <div className="ptm-list">
                {records.map((record) => (
                  <div className="ptm-list-row" key={record.student_id}>
                    <div className="ptm-list-main">
                      <div className="ptm-list-title">{record.full_name || record.student_id}</div>
                      <div className="ptm-list-sub tabular-nums">{record.student_id} · {record.status} · {record.method}</div>
                      {record.exception_reason && <div className="ptm-list-sub">Reason: {record.exception_reason}</div>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="ptm-card">
            <button type="button" className="ptm-btn-secondary" onClick={() => setShowExceptionForm((current) => !current)}>
              Manual Warden Override (Mark Present/Exception)
            </button>
            {showExceptionForm && (
              <>
                <p className="ptm-list-sub">Use only for an explained correction. The change is retained with the Warden’s reason.</p>
                <form className="ptm-form-stack" onSubmit={saveException}>
                  <label className="ptm-label">Student roll number
                    <input className="ptm-input" required value={studentId} onChange={(event) => setStudentId(event.target.value)} />
                  </label>
                  <label className="ptm-label">Corrected status
                    <select className="ptm-input" value={exceptionStatus} onChange={(event) => setExceptionStatus(event.target.value)}>
                      <option>Present</option><option>Absent</option><option>Excused</option>
                    </select>
                  </label>
                  <label className="ptm-label">Reason
                    <textarea className="ptm-input" required maxLength={500} rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
                  </label>
                  <button type="submit" className="ptm-btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save reasoned exception'}</button>
                </form>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function GateSecurityPortal({ user, apiUrl }) {
  const videoRef = useRef(null);
  const [activePasses, setActivePasses] = useState([]);
  const [code, setCode] = useState('');
  const [direction, setDirection] = useState('OUT');
  const [cameraOpen, setCameraOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');

  const loadPasses = useCallback(async () => {
    try {
      const data = await readResponse(await apiFetch(`${apiUrl}/api/outpasses`), 'Could not load active passes.');
      setActivePasses(data.outpasses || []);
    } catch (loadError) {
      setError(loadError.message || 'Could not load active passes.');
    }
  }, [apiUrl]);

  // Active passes are server-owned state and load when this portal opens.
  // oxlint-disable-next-line react/set-state-in-effect
  useEffect(() => { loadPasses(); }, [loadPasses]);

  useEffect(() => {
    if (!cameraOpen) return undefined;
    let active = true;
    let stream;
    let timer;
    const startCamera = async () => {
      if (!('BarcodeDetector' in window)) {
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        if (!active || !videoRef.current) return;
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
        const scan = async () => {
          if (!active || !videoRef.current) return;
          try {
            const codes = await detector.detect(videoRef.current);
            if (codes[0]?.rawValue) {
              setCode(codes[0].rawValue);
              setCameraOpen(false);
              return;
            }
          } catch {
            setError('Could not read the QR code. Adjust the camera and try again.');
          }
          timer = window.setTimeout(scan, 250);
        };
        scan();
      } catch (cameraError) {
        setError(cameraError.message || 'Camera permission is unavailable. Enter the code manually.');
        setCameraOpen(false);
      }
    };
    startCamera();
    return () => {
      active = false;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, [cameraOpen]);

  const scanPass = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setResult('');
    try {
      const raw = code.trim();
      let parsedPayload = null;
      if (raw.startsWith('{')) {
        try {
          parsedPayload = JSON.parse(raw);
        } catch {
          parsedPayload = null;
        }
      }
      if (parsedPayload?.pass_id) {
        const data = await readResponse(
          await apiFetch(`${apiUrl}/api/hostel/passes/${encodeURIComponent(parsedPayload.pass_id)}/scan`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ qr_payload: parsedPayload })
          }),
          'Gate scan was rejected.'
        );
        const scanTime = data.scan_stage === 'EXIT' ? data.exit_scanned_at : data.return_scanned_at;
        setResult(`${data.student_id} ${data.scan_stage === 'EXIT' ? 'exit' : 'return'} recorded at ${new Date(scanTime).toLocaleTimeString()}.`);
        setCode('');
        await loadPasses();
        return;
      }
      const data = await readResponse(
        await apiFetch(`${apiUrl}/api/outpasses/scan`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: raw, direction })
        }),
        'Gate scan was rejected.'
      );
      if (data?.queuedOffline) {
        setResult(data.message || 'Saved offline — will auto-sync');
        setCode('');
        return;
      }
      setResult(`${data.student_id} scanned ${data.direction.toLowerCase()} at ${new Date(data.scanned_at).toLocaleTimeString()}.`);
      setCode('');
      await loadPasses();
    } catch (scanError) {
      setError(scanError.message || 'Gate scan was rejected.');
    } finally {
      setBusy(false);
    }
  };

  return (
      <div className="ptm-page-wrap pb-28 max-w-[880px] mx-auto">
        <div className="ptm-drill-header"><h1 className="ptm-page-title">Gate Security</h1></div>
        <div className="ptm-card">
          <div className="ptm-section-title">Validate a student outpass</div>
          <p className="ptm-list-sub">Only active, approved passes scan; OUT must precede RETURN.</p>
          {error && <div className="ptm-alert-error" role="alert">{error}</div>}
          {result && <div className="ptm-sync-note" role="status">{result}</div>}
          <div className="ptm-row-between">
            <label className="ptm-label">Scan direction
              <select className="ptm-input" value={direction} onChange={(event) => setDirection(event.target.value)}>
                <option value="OUT">Leaving hostel</option>
                <option value="RETURN">Returning to hostel</option>
              </select>
            </label>
            <button type="button" className="ptm-btn-secondary" onClick={() => setCameraOpen((open) => !open)}>{cameraOpen ? 'Stop camera' : 'Scan with camera'}</button>
          </div>
          {cameraOpen && !('BarcodeDetector' in window) && <p className="ptm-list-sub">QR camera scanning is not supported in this browser. Use a supported mobile browser or enter the scanned code manually.</p>}
          {cameraOpen && <video ref={videoRef} className="ptm-security-camera" playsInline muted aria-label="Outpass QR scanner" />}
          <form className="ptm-form-stack" onSubmit={scanPass}>
            <label className="ptm-label">QR code
              <input className="ptm-input" value={code} onChange={(event) => setCode(event.target.value)} placeholder="Scan or enter the student’s rotating code" required />
            </label>
            <button type="submit" className="ptm-btn-primary" disabled={busy || !code.trim()}>{busy ? 'Verifying…' : `Validate ${direction}`}</button>
          </form>
        </div>
        <div className="ptm-card">
          <div className="ptm-section-title">Active approved passes</div>
          <div className="divide-y divide-[var(--vidyut-border)]">
            {activePasses.map((pass) => (
              <article className="border-l-4 border-l-[var(--status-ok-text)] pl-3 py-2.5 first:pt-1 last:pb-1" key={pass.pass_id}>
                <div className="ptm-list-main">
                  <div className="ptm-list-title tabular-nums">{pass.student_id} · {pass.destination}</div>
                  <div className="my-1">
                    <StatusPill tone="success">WARDEN APPROVED</StatusPill>
                  </div>
                  <div className="ptm-list-sub tabular-nums"><strong>Permission from:</strong> {new Date(pass.departure_at).toLocaleString()}</div>
                  <div className="ptm-list-sub tabular-nums"><strong>Permission until:</strong> {new Date(pass.return_at).toLocaleString()}</div>
                </div>
              </article>
            ))}
            {activePasses.length === 0 && <p className="ptm-list-sub">No active passes.</p>}
          </div>
        </div>
        <p className="ptm-list-sub">Signed in: {user?.full_name || user?.user_id}</p>
      </div>
  );
}
