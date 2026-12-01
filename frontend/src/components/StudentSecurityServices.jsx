import React, { useCallback, useEffect, useState } from 'react';
import { BleClient, ScanMode } from '@capacitor-community/bluetooth-le';
import { apiFetch } from '../api';
import { getCached, setCached } from '../cache';
import { getDeviceBindingToken, getOrCreateDeviceBindingToken } from '../utils/deviceBinding';
import { getHardwarePublicKey, signAttendancePayload } from '../utils/hardwareAuth';
import LocalFaceCheckModal from './LocalFaceCheckModal';
import { ListRowSkeleton } from './SkeletonLoader';
import { Button, Icon } from './ui/DesignSystem';

async function responseData(response, fallback) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = Array.isArray(data.detail)
      ? data.detail.map((item) => {
        if (typeof item !== 'object' || item === null) return String(item);
        const location = Array.isArray(item.loc) ? ` (${item.loc.join('.')})` : '';
        return `${item.msg || item.message || JSON.stringify(item)}${location}`;
      }).join('; ')
      : typeof data.detail === 'object' && data.detail !== null
        ? `${data.detail.msg || data.detail.message || JSON.stringify(data.detail)}${Array.isArray(data.detail.loc) ? ` (${data.detail.loc.join('.')})` : ''}`
        : data.detail;
    throw new Error(detail || data.message || fallback);
  }
  return data;
}

function errorText(error, fallback) {
  return error?.message || fallback;
}

function formatTicketDate(dateValue) {
  if (!dateValue) return '—';
  const parsed = new Date(String(dateValue).length === 10 ? `${dateValue}T00:00:00` : dateValue);
  if (Number.isNaN(parsed.getTime())) return String(dateValue);
  return parsed.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
}

function formatTicketTime(timeValue, fallback = '6:00 PM') {
  if (!timeValue) return fallback;
  const match = String(timeValue).match(/^(\d{1,2}):(\d{2})/);
  if (!match) return String(timeValue);
  const hours = Number(match[1]);
  const minutes = match[2];
  const suffix = hours >= 12 ? 'PM' : 'AM';
  const hour12 = hours % 12 || 12;
  return `${hour12}:${minutes} ${suffix}`;
}

function formatStepTimestamp(value, fallback) {
  if (!value) return fallback;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return String(value);
  return parsed.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit'
  });
}

function OutPassDetailView({
  pass,
  user,
  onBack,
  onCancelRequest,
  onMessageWarden,
  returningPassId,
  expectedBeacon,
  onConfirmReturn
}) {
  const isApproved = pass.status === 'Approved';
  const isRejected = pass.status === 'Rejected';
  const hasReturned = Boolean(pass.actual_return_at);
  const fromPlace = [pass.hostel_block || user?.hostel_block || 'Hostel', pass.wing || user?.wing]
    .filter(Boolean)
    .join(' ');
  const roomLabel = pass.room || user?.room ? `Room ${pass.room || user?.room}` : 'Hostel resident';
  const parentApproved = Boolean(pass.parent_approved || pass.parent_approved_at || isApproved);
  const statusPillClass = isApproved ? 'is-approved' : isRejected ? 'is-rejected' : '';
  const statusPillText = isApproved ? 'Approved' : isRejected ? 'Rejected' : 'In review';

  const steps = [
    {
      title: 'Requested',
      detail: formatStepTimestamp(pass.created_at, 'Submitted'),
      state: 'done'
    },
    {
      title: 'Parent approved',
      detail: pass.parent_approved_at
        ? formatStepTimestamp(pass.parent_approved_at, 'Confirmed')
        : isApproved
          ? 'Verified for pass approval'
          : 'Guardian notified on file',
      state: parentApproved ? 'done' : 'done'
    },
    {
      title: 'Warden review',
      detail: isApproved
        ? `Approved by ${pass.approved_by || 'Hostel Warden'}`
        : isRejected
          ? (pass.review_remark || 'Declined by warden')
          : 'Your warden is looking at it. This is usually quick.',
      state: isApproved ? 'done' : isRejected ? 'rejected' : 'active'
    },
    {
      title: 'Gate exit',
      detail: hasReturned
        ? `Returned ${pass.actual_return_at}`
        : isApproved
          ? 'Ready for gate departure & return verification.'
          : 'Opens once the warden approves.',
      state: hasReturned ? 'done' : isApproved ? 'active' : 'pending'
    }
  ];

  return (
    <div className="v-outpass-detail">
      <header className="v-outpass-detail-head">
        <button type="button" className="v-outpass-back" onClick={onBack} aria-label="Back to passes">
          <Icon name="arrow" size={18} />
        </button>
        <span className="v-outpass-kicker">Out pass</span>
        <h1>{pass.destination || pass.leave_type || 'Out pass'}</h1>
      </header>

      <article className="v-ticket-card">
        <div className="v-ticket-top">
          <div className="v-ticket-top-row">
            <span className={`v-ticket-status-pill ${statusPillClass}`}>
              <i className="v-ticket-status-dot" />
              {statusPillText}
            </span>
            <span className="v-ticket-id">{pass.pass_id}</span>
          </div>

          <div className="v-ticket-route">
            <div className="v-ticket-place">
              <span>From</span>
              <strong>{fromPlace || 'Campus'}</strong>
              <small>{roomLabel}</small>
            </div>
            <span className="v-ticket-arrow" aria-hidden="true">
              <Icon name="arrow" size={20} />
            </span>
            <div className="v-ticket-place v-ticket-place--right">
              <span>To</span>
              <strong>{pass.destination || 'Home'}</strong>
              <small>{isApproved ? 'Warden approved' : parentApproved ? 'Parent approved' : pass.leave_type}</small>
            </div>
          </div>

          <div className="v-ticket-times">
            <div className="v-ticket-time-box">
              <span>Out</span>
              <strong>{formatTicketDate(pass.from_date || pass.departure_at)}</strong>
              <time>{pass.departure_at ? formatTicketTime(new Date(pass.departure_at).toTimeString().slice(0, 5), '6:00 PM') : '12:00 PM'}</time>
            </div>
            <div className="v-ticket-time-box">
              <span>Back</span>
              <strong>{formatTicketDate(pass.to_date || pass.return_at)}</strong>
              <time>{formatTicketTime(pass.expected_return_time, '8:00 PM')}</time>
            </div>
          </div>
        </div>

        <div className="v-ticket-divider" aria-hidden="true">
          <span className="v-ticket-perforation" />
        </div>

        <div className="v-ticket-timeline">
          {steps.map((step) => (
            <div key={step.title} className={`v-timeline-step is-${step.state}`}>
              <div className="v-timeline-rail">
                <span className="v-timeline-dot" aria-hidden="true">
                  {step.state === 'done' ? <Icon name="check" size={13} /> : null}
                </span>
              </div>
              <div className="v-timeline-copy">
                <strong>{step.title}</strong>
                <small>{step.detail}</small>
              </div>
            </div>
          ))}
        </div>
      </article>

      {isApproved && !hasReturned && (
        <div className="leave-pass-return-action">
          <button
            type="button"
            className="ptm-btn-primary"
            disabled={Boolean(returningPassId) || !expectedBeacon || user?.biometric_status !== 'Locked'}
            onClick={() => onConfirmReturn(pass)}
          >
            {returningPassId === pass.pass_id ? 'Scanning beacon and verifying…' : '📡 Confirm Return at Hostel Wing Beacon'}
          </button>
          {!expectedBeacon && <span className="ptm-list-sub">Your Warden must configure the {user?.wing || 'assigned wing'} beacon.</span>}
          {user?.biometric_status !== 'Locked' && <span className="ptm-list-sub">Ask Student Onboarding Staff to unlock device enrollment before return verification.</span>}
        </div>
      )}

      <p className="v-outpass-note">
        {isApproved
          ? 'Show this pass at the gate or tap Confirm Return when you are back in your wing.'
          : 'You will get a notification the moment your warden decides.'}
      </p>

      <div className="v-outpass-actions">
        <Button variant="outline" type="button" onClick={() => onCancelRequest(pass)}>
          Cancel request
        </Button>
        <Button type="button" onClick={() => onMessageWarden(pass)}>
          Message warden
        </Button>
      </div>
    </div>
  );
}

export function StudentLeavePassPanel({ apiUrl, user, hostels = [], initialPasses = [], onPassesChange, onMessageWarden }) {
  const cacheKey = `digital_leave_passes_${user?.college_id || 'college'}_${user?.user_id || 'student'}`;
  const [passes, setPasses] = useState(() => getCached(cacheKey) || initialPasses);
  const [selectedPassId, setSelectedPassId] = useState('');
  const [form, setForm] = useState({
    leave_type: 'Day Outpass',
    from_date: '',
    to_date: '',
    expected_return_time: '22:00',
    destination: '',
    reason: '',
    parent_phone: user?.guardian_phone || ''
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [returningPassId, setReturningPassId] = useState('');
  const [pendingReturn, setPendingReturn] = useState(null);
  const [clock, setClock] = useState(() => new Date());
  const expectedBeacon = hostels.find((hostel) => hostel.name === user?.hostel_block)?.wing_beacons?.[user?.wing] || '';
  const digitalPasses = passes.filter((pass) => Boolean(pass.leave_type));
  const selectedPass = digitalPasses.find((pass) => pass.pass_id === selectedPassId) || null;

  // Bootstrap owns the server list; synchronize it when the parent refreshes.
  // oxlint-disable-next-line react/set-state-in-effect
  useEffect(() => {
    setPasses(initialPasses);
    setCached(cacheKey, initialPasses);
  }, [cacheKey, initialPasses]);

  useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const savePasses = useCallback((next) => {
    setPasses(next);
    setCached(cacheKey, next);
    onPassesChange?.(next);
  }, [cacheKey, onPassesChange]);

  const submitLeave = async (event) => {
    event.preventDefault();
    setError('');
    setMessage('');
    const days = Math.floor((Date.parse(`${form.to_date}T00:00:00Z`) - Date.parse(`${form.from_date}T00:00:00Z`)) / 86400000) + 1;
    if (!Number.isFinite(days) || days < 1) {
      setError('Choose a valid start and end date.');
      return;
    }
    if (form.leave_type === 'Day Outpass' && days !== 1) {
      setError('A Day Outpass must start and end on the same date.');
      return;
    }
    if (form.leave_type === 'Home Leave' && days > 30) {
      setError('Home Leave cannot exceed 30 calendar days.');
      return;
    }

    const optimisticId = `local-${crypto.randomUUID()}`;
    const optimisticPass = {
      pass_id: optimisticId,
      student_id: user?.user_id || '',
      student_name: user?.full_name || '',
      hostel_block: user?.hostel_block || '',
      wing: user?.wing || '',
      room: user?.room || '',
      phone: user?.phone || '',
      leave_type: form.leave_type,
      from_date: form.from_date,
      to_date: form.to_date,
      expected_return_time: form.expected_return_time || (form.leave_type === 'Day Outpass' ? '22:00' : '21:00'),
      days_count: days,
      destination: form.destination.trim(),
      reason: form.reason.trim(),
      status: 'Pending Warden Approval',
      created_at: new Date().toISOString(),
      optimistic: true
    };
    const previous = passes;
    savePasses([optimisticPass, ...previous]);
    setSubmitting(true);
    try {
      const data = await responseData(
        await apiFetch(`${apiUrl}/api/leave/apply`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(form)
        }),
        'Could not submit your leave request.'
      );
      savePasses([data.leave_pass, ...previous]);
      setForm({
        leave_type: 'Day Outpass',
        from_date: '',
        to_date: '',
        expected_return_time: '22:00',
        destination: '',
        reason: '',
        parent_phone: user?.guardian_phone || ''
      });
      setMessage('Digital leave pass sent to your Warden for approval.');
    } catch (submitError) {
      savePasses(previous);
      setError(errorText(submitError, 'Could not submit your leave request.'));
    } finally {
      setSubmitting(false);
    }
  };

  const confirmReturn = async (pass) => {
    if (returningPassId) return;
    setError('');
    setMessage('');
    if (user?.biometric_status !== 'Locked') {
      setError('Ask Student Onboarding Staff to unlock device enrollment before confirming your return.');
      return;
    }
    if (!expectedBeacon) {
      setError(`The Beacon Manager has not configured the ${user?.wing || 'assigned wing'} beacon yet.`);
      return;
    }
    setReturningPassId(pass.pass_id);
    const previousPasses = passes;
    try {
      const beacon = await scanWingBeacon(expectedBeacon);
      setPendingReturn({ pass, beacon, previousPasses });
    } catch (returnError) {
      savePasses(previousPasses);
      setError(errorText(returnError, 'Could not confirm your return.'));
      setReturningPassId('');
    }
  };

  const completeReturnFaceCheck = useCallback(async (result) => {
    if (!pendingReturn) return;
    if (!result.success) {
      setError(result.error || 'The local face check was not completed.');
      setPendingReturn(null);
      setReturningPassId('');
      return;
    }
    const { pass, beacon, previousPasses } = pendingReturn;
    try {
      const deviceBindingToken = await getDeviceBindingToken(user);
      if (!deviceBindingToken) {
        throw new Error('This device binding is missing. Ask Student Onboarding Staff to unlock device enrollment again.');
      }
      const requestBody = {
        pass_id: pass.pass_id,
        device_binding_token: deviceBindingToken,
        live_image_base64: result.imageBase64 || '',
        ...beacon
      };
      const nowText = clock.toLocaleString();
      const optimisticPasses = previousPasses.map((item) => item.pass_id === pass.pass_id
        ? { ...item, actual_return_at: nowText, return_status: 'Return confirmed', return_beacon_id: beacon.wing_beacon_id, optimistic: true }
        : item);
      savePasses(optimisticPasses);
      const data = await responseData(
        await apiFetch(`${apiUrl}/api/leave/mark-return`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody)
        }),
        'Could not verify your return.'
      );
      savePasses(optimisticPasses.map((item) => item.pass_id === pass.pass_id ? data.leave_pass : item));
      setMessage('Return confirmed with the assigned wing beacon and an on-device blink check.');
      setPendingReturn(null);
    } catch (returnError) {
      savePasses(previousPasses);
      setError(errorText(returnError, 'Could not confirm your return.'));
      setPendingReturn(null);
    } finally {
      setReturningPassId('');
    }
  }, [apiUrl, clock, pendingReturn, savePasses, user]);

  const handleCancelRequest = (pass) => {
    if (pass.optimistic) {
      savePasses(passes.filter((item) => item.pass_id !== pass.pass_id));
      setSelectedPassId('');
      setMessage('Draft request cancelled.');
      return;
    }
    setMessage('Submitted out-pass requests can only be withdrawn by contacting your hostel warden.');
  };

  const handleMessageWarden = (pass) => {
    if (onMessageWarden) {
      onMessageWarden(pass);
      return;
    }
    setMessage(`Contact your ${user?.hostel_block || 'hostel'} warden regarding pass ${pass.pass_id}.`);
  };

  if (selectedPass) {
    return (
      <>
        {error && <div className="ptm-alert-error" role="alert">{error}</div>}
        {message && <div className="ptm-sync-note" role="status">{message}</div>}
        <OutPassDetailView
          pass={selectedPass}
          user={user}
          onBack={() => setSelectedPassId('')}
          onCancelRequest={handleCancelRequest}
          onMessageWarden={handleMessageWarden}
          returningPassId={returningPassId}
          expectedBeacon={expectedBeacon}
          onConfirmReturn={confirmReturn}
        />
        {pendingReturn && <LocalFaceCheckModal purpose="return" onResult={completeReturnFaceCheck} />}
      </>
    );
  }

  return (
    <div>
      <div className="ptm-drill-header"><h1 className="ptm-page-title">Digital Gate Leave Pass</h1></div>
      {error && <div className="ptm-alert-error" role="alert">{error}</div>}
      {message && <div className="ptm-sync-note" role="status">{message}</div>}
      <div className="ptm-card">
        <div className="ptm-section-title">Apply for leave</div>
        <p className="ptm-list-sub">Your Warden approves the pass. Parent approval is not required.</p>
        <form className="ptm-form-stack" onSubmit={submitLeave}>
          <label className="ptm-label">Leave type
            <select className="ptm-input" value={form.leave_type} onChange={(event) => setForm((current) => ({
              ...current,
              leave_type: event.target.value,
              expected_return_time: event.target.value === 'Day Outpass' ? '22:00' : '21:00'
            }))}>
              <option>Day Outpass</option>
              <option>Home Leave</option>
            </select>
          </label>
          <div className="ptm-grid-2">
            <label className="ptm-label">From date
              <input className="ptm-input" type="date" required value={form.from_date} onChange={(event) => setForm((current) => ({ ...current, from_date: event.target.value }))} />
            </label>
            <label className="ptm-label">To date
              <input className="ptm-input" type="date" required min={form.from_date || undefined} value={form.to_date} onChange={(event) => setForm((current) => ({ ...current, to_date: event.target.value }))} />
            </label>
          </div>
          <label className="ptm-label">Expected return time
            <input className="ptm-input" type="time" required value={form.expected_return_time} onChange={(event) => setForm((current) => ({ ...current, expected_return_time: event.target.value }))} />
          </label>
          <label className="ptm-label">Destination
            <input className="ptm-input" required maxLength={160} value={form.destination} onChange={(event) => setForm((current) => ({ ...current, destination: event.target.value }))} />
          </label>
          <label className="ptm-label">Reason
            <textarea className="ptm-input" required maxLength={500} rows={3} value={form.reason} onChange={(event) => setForm((current) => ({ ...current, reason: event.target.value }))} />
          </label>
          <label className="ptm-label">Parent / guardian phone
            <input className="ptm-input" type="tel" autoComplete="tel" maxLength={24} value={form.parent_phone} onChange={(event) => setForm((current) => ({ ...current, parent_phone: event.target.value }))} />
          </label>
          <button className="ptm-btn-primary" type="submit" disabled={submitting}>{submitting ? 'Submitting…' : 'Submit leave request'}</button>
        </form>
      </div>
      <div className="ptm-card">
        <div className="ptm-section-title">Your digital passes</div>
        {digitalPasses.length === 0 ? <p className="ptm-list-sub">No leave passes yet.</p> : (
          <div className="ptm-list" style={{ gap: '12px' }}>
            {digitalPasses.map((pass) => (
              <article className="ptm-card" key={pass.pass_id} style={{ marginBottom: 0 }}>
                {pass.status === 'Approved' ? (
                  <div className="leave-pass-guard-card">
                    <div className="leave-pass-approval-banner">
                      <span className="leave-pass-live-dot" aria-label="Live pass" />
                      <span>✅ APPROVED BY WARDEN — ALLOW GATE EXIT</span>
                      <time>{clock.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true })}</time>
                    </div>
                    <div className="leave-pass-guard-content">
                      <div className="ptm-row-between">
                        <strong className="leave-pass-type">
                          {(pass.leave_type || '').toLowerCase() === 'day outpass' || pass.pass_type === 'day'
                            ? 'DAY OUTPASS'
                            : 'OUTSTATION LEAVE'}
                        </strong>
                        <span className="ptm-status-badge" style={{ background: '#DCFCE7', color: '#166534' }}>WARDEN APPROVED</span>
                      </div>
                      <div className="leave-pass-student-name">{pass.student_name || user?.full_name}</div>
                      <div className="leave-pass-detail"><strong>Roll Number:</strong> {pass.student_id || user?.user_id}</div>
                      <div className="leave-pass-detail"><strong>Hostel & Room:</strong> {pass.hostel_block || user?.hostel_block} · {pass.wing || user?.wing} · Room {pass.room || user?.room}</div>
                      <div className="leave-pass-detail"><strong>Destination:</strong> {pass.destination}</div>
                      <div className="leave-pass-validity">
                        <div>
                          <span>VALID FROM</span>
                          <strong>{pass.from_date || pass.departure_at?.slice(0, 10)} · 12:00 AM</strong>
                        </div>
                        <div>
                          <span>EXPECTED RETURN</span>
                          <strong>{pass.to_date || pass.return_at?.slice(0, 10)} · {pass.expected_return_time || '22:00'}</strong>
                        </div>
                      </div>
                      <div className="ptm-list-sub">Approved by {pass.approved_by || 'Chief Warden'}</div>
                      {pass.actual_return_at ? (
                        <div className="leave-pass-returned" role="status">
                          <strong>🏠 Returned to Hostel at {pass.actual_return_at}</strong>
                          <span className="ptm-status-badge" style={{
                            background: pass.return_status === 'Returned Late' ? '#FEE2E2' : '#DCFCE7',
                            color: pass.return_status === 'Returned Late' ? '#B91C1C' : '#166534'
                          }}>
                            {pass.return_status === 'Returned Late' ? '🚨 Returned Late' : `✅ ${pass.return_status || 'Returned On Time'}`}
                          </span>
                          <span className="ptm-list-sub">Beacon: {pass.return_beacon_id} · {pass.return_timing}</span>
                        </div>
                      ) : (
                        <div className="leave-pass-return-action">
                          <button
                            type="button"
                            className="ptm-btn-primary"
                            disabled={Boolean(returningPassId) || !expectedBeacon || user?.biometric_status !== 'Locked'}
                            onClick={() => confirmReturn(pass)}
                          >
                            {returningPassId === pass.pass_id ? 'Scanning beacon and verifying…' : '📡 Confirm Return at Hostel Wing Beacon'}
                          </button>
                          {!expectedBeacon && <span className="ptm-list-sub">Your Warden must configure the {user?.wing || 'assigned wing'} beacon.</span>}
                          {user?.biometric_status !== 'Locked' && <span className="ptm-list-sub">Ask Student Onboarding Staff to unlock device enrollment before return verification.</span>}
                        </div>
                      )}
                      <button type="button" className="ptm-btn-secondary" onClick={() => setSelectedPassId(pass.pass_id)}>
                        View boarding pass &amp; timeline
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="v-outpass-preview"
                    onClick={() => setSelectedPassId(pass.pass_id)}
                  >
                    <div className="v-outpass-preview-top">
                      <span className="ptm-list-title">{pass.destination || pass.leave_type}</span>
                      <span className="ptm-status-badge" style={{ background: '#EFF6FF', color: '#1D4ED8' }}>
                        {pass.status === 'Pending' || pass.status === 'Pending Warden Approval' ? 'In review' : pass.status}
                      </span>
                    </div>
                    <div className="ptm-list-sub v-tabular">
                      {pass.pass_id} · {formatTicketDate(pass.from_date || pass.departure_at)} → {formatTicketDate(pass.to_date || pass.return_at)}
                    </div>
                    <div className="ptm-list-sub">{pass.reason || pass.purpose}</div>
                    <span className="ptm-text-action" style={{ minHeight: 'auto' }}>Open boarding pass &amp; timeline →</span>
                  </button>
                )}
              </article>
            ))}
          </div>
        )}
      </div>
      {pendingReturn && <LocalFaceCheckModal purpose="return" onResult={completeReturnFaceCheck} />}
    </div>
  );
}

export function StudentOutpassPanel({ apiUrl }) {
  const [outpasses, setOutpasses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [form, setForm] = useState({
    pass_type: 'day',
    destination: '',
    purpose: '',
    departure_at: '',
    return_at: ''
  });

  const loadOutpasses = useCallback(async () => {
    try {
      const data = await responseData(await apiFetch(`${apiUrl}/api/outpasses`), 'Could not load your outpasses.');
      setOutpasses(data.outpasses || []);
      setError('');
    } catch (loadError) {
      setError(errorText(loadError, 'Could not load your outpasses.'));
    } finally {
      setLoading(false);
    }
  }, [apiUrl]);

  // The list is server-owned state and is fetched when this panel opens.
  // oxlint-disable-next-line react/set-state-in-effect
  useEffect(() => { loadOutpasses(); }, [loadOutpasses]);

  const submitRequest = async (event) => {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    setMessage('');
    try {
      const data = await responseData(
        await apiFetch(`${apiUrl}/api/outpasses`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...form,
            departure_at: new Date(form.departure_at).toISOString(),
            return_at: new Date(form.return_at).toISOString()
          })
        }),
        'Could not submit your outpass request.'
      );
      setOutpasses((current) => [data.outpass, ...current]);
      setForm({ pass_type: 'day', destination: '', purpose: '', departure_at: '', return_at: '' });
      setMessage('Outpass request sent to your warden for review.');
    } catch (submitError) {
      setError(errorText(submitError, 'Could not submit your outpass request.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div>
      <div className="ptm-drill-header">
        <h1 className="ptm-page-title">Gate outpasses</h1>
      </div>
      <div className="ptm-card">
        <div className="ptm-section-title">Request an outpass</div>
        <p className="ptm-list-sub">Your warden reviews the request and confirms the approved departure and return times.</p>
        {error && <div className="ptm-alert-error" role="alert">{error}</div>}
        {message && <div className="ptm-sync-note" role="status">{message}</div>}
        <form className="ptm-form-stack" onSubmit={submitRequest}>
          <label className="ptm-label">Pass type
            <select className="ptm-input" value={form.pass_type} onChange={(event) => setForm((current) => ({ ...current, pass_type: event.target.value }))}>
              <option value="day">Day outpass</option>
              <option value="outstation">Outstation leave (up to 30 days)</option>
            </select>
          </label>
          <label className="ptm-label">Destination
            <input className="ptm-input" required maxLength={160} value={form.destination} onChange={(event) => setForm((current) => ({ ...current, destination: event.target.value }))} />
          </label>
          <label className="ptm-label">Reason
            <textarea className="ptm-input" required maxLength={500} rows={3} value={form.purpose} onChange={(event) => setForm((current) => ({ ...current, purpose: event.target.value }))} />
          </label>
          <div className="ptm-grid-2">
            <label className="ptm-label">Departure time
              <input className="ptm-input" type="datetime-local" required value={form.departure_at} onChange={(event) => setForm((current) => ({ ...current, departure_at: event.target.value }))} />
            </label>
            <label className="ptm-label">Return time
              <input className="ptm-input" type="datetime-local" required value={form.return_at} onChange={(event) => setForm((current) => ({ ...current, return_at: event.target.value }))} />
            </label>
          </div>
          <p className="ptm-list-sub">Times are submitted from your device time zone and checked against the college time zone.</p>
          <button className="ptm-btn-primary" type="submit" disabled={submitting}>{submitting ? 'Submitting…' : 'Submit for warden approval'}</button>
        </form>
      </div>

      <div className="ptm-card">
        <div className="ptm-section-title">Your requests</div>
        {loading ? <ListRowSkeleton count={3} /> : outpasses.length === 0 ? <p className="ptm-list-sub">No outpass requests yet.</p> : (
          <div className="ptm-list">
            {outpasses.map((pass) => (
              <article className="ptm-card" key={pass.pass_id} style={{ borderLeft: pass.status === 'Approved' ? '4px solid #15803D' : undefined }}>
                <div className="ptm-list-main">
                  <div className="ptm-list-title">{pass.destination} · {pass.pass_type}</div>
                  {pass.status === 'Approved' ? (
                    <div style={{ margin: '10px 0' }}>
                      <div className="ptm-list-title">WARDEN-APPROVED GATE PERMISSION</div>
                      <div className="ptm-status-badge" style={{ background: '#DCFCE7', color: '#15803D' }}>APPROVED · TIME-BOUNDED</div>
                      <div className="ptm-list-sub"><strong>Valid from:</strong> {new Date(pass.departure_at).toLocaleString()}</div>
                      <div className="ptm-list-sub"><strong>Valid until:</strong> {new Date(pass.return_at).toLocaleString()}</div>
                      <div className="ptm-list-sub"><strong>Destination:</strong> {pass.destination}</div>
                      <div className="ptm-list-sub"><strong>Reason:</strong> {pass.purpose}</div>
                    </div>
                  ) : (
                    <div className="ptm-list-sub">{new Date(pass.departure_at).toLocaleString()} — {new Date(pass.return_at).toLocaleString()}</div>
                  )}
                  {pass.status !== 'Approved' && <div className="ptm-list-sub">{pass.purpose}</div>}
                  <div className="ptm-list-sub">Status: {pass.status}{pass.review_remark ? ` · Warden: ${pass.review_remark}` : ''}</div>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function currentEpochSeconds() {
  return Math.floor(Date.now() / 1000);
}

async function scanWingBeacon(expectedBeaconId, disclosureConfirmed = false) {
  if (!disclosureConfirmed && !window.confirm('Camera is used strictly for 1:1 liveness attendance. Bluetooth is used strictly to verify indoor hostel wing proximity. Continue?')) {
    throw new Error('Bluetooth disclosure was not accepted.');
  }
  await BleClient.initialize();
  return new Promise((resolve, reject) => {
    let settled = false;
    const packets = [];
    const finish = (error, beacon) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      BleClient.stopLEScan().catch((scanError) => {
        console.error('Could not stop the BLE scan cleanly:', scanError);
      });
      if (error) reject(error);
      else resolve(beacon);
    };
    const timeoutId = window.setTimeout(
      () => {
        if (packets.length < 3) finish(new Error('At least three live beacon advertisements are required.'));
        else finish(null, {
          wing_beacon_id: expectedBeaconId,
          rssi: packets[packets.length - 1].rssi,
          rssi_samples: packets.map((packet) => packet.rssi),
          raw_rotating_payload_hex: packets[packets.length - 1].payload,
          simulated: false
        });
      },
      1500
    );
    BleClient.requestLEScan(
      { name: expectedBeaconId, allowDuplicates: true, scanMode: ScanMode.SCAN_MODE_LOW_LATENCY },
      (result) => {
        const name = result.localName || result.device?.name || '';
        if (name !== expectedBeaconId) return;
        if (!Number.isInteger(result.rssi) || result.rssi > -40 || result.rssi < -90) return;
        const manufacturerData = result.manufacturerData || {};
        const payload = Object.values(manufacturerData)[0] || result.serviceData?.[expectedBeaconId] || '';
        const payloadHex = typeof payload === 'string'
          ? payload.replace(/^0x/, '')
          : Array.from(payload instanceof DataView ? new Uint8Array(payload.buffer) : payload || [])
            .map((byte) => byte.toString(16).padStart(2, '0')).join('');
        if (payloadHex && payloadHex.length < 8) return;
        packets.push({ rssi: result.rssi, payload: payloadHex });
      }
    ).catch((scanError) => finish(new Error(scanError?.message || 'BLE scanning is unavailable. Use the native app or Warden-enabled Test Mode.')));
  });
}

export function StudentBiometricAttendancePanel({
  apiUrl,
  user,
  hostels = [],
  initialLogs = [],
  onLogsChange,
  onUserUpdate
}) {
  const [logs, setLogs] = useState(initialLogs);
  const [biometricStatus, setBiometricStatus] = useState(user?.biometric_status || 'Unenrolled');
  const [enrollmentUntil, setEnrollmentUntil] = useState(Number(user?.enroll_window_until || 0));
  const [faceEnrolled, setFaceEnrolled] = useState(Boolean(user?.face_enrolled));
  const [faceConsent, setFaceConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [pendingAttendance, setPendingAttendance] = useState(null);
  const [pendingEnrollment, setPendingEnrollment] = useState(false);
  const [nowSeconds, setNowSeconds] = useState(currentEpochSeconds);
  const enrollmentOpen = biometricStatus === 'Enrollment Unlocked' && enrollmentUntil >= nowSeconds;
  const expectedBeacon = hostels.find((hostel) => hostel.name === user?.hostel_block)?.wing_beacons?.[user?.wing] || '';
  const [disclosureAction, setDisclosureAction] = useState(null);
  const [disclosureAccepted, setDisclosureAccepted] = useState(false);
  const [challenge, setChallenge] = useState(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNowSeconds(currentEpochSeconds()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Keep the mounted panel aligned with bootstrap updates from the portal.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect
    setLogs(initialLogs);
  }, [initialLogs]);

  // Student Onboarding Staff can unlock enrollment while the student portal remains open.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect
    setBiometricStatus(user?.biometric_status || 'Unenrolled');
    setEnrollmentUntil(Number(user?.enroll_window_until || 0));
    setFaceEnrolled(Boolean(user?.face_enrolled));
  }, [user?.biometric_status, user?.enroll_window_until, user?.face_enrolled]);

  useEffect(() => {
    let active = true;
    let inFlight = false;
    let activeController = null;
    const refreshStatus = async () => {
      if (inFlight || !active) return;
      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      try {
        const data = await responseData(
          await apiFetch(`${apiUrl}/api/attendance/biometric-status`, { signal: controller.signal }),
          'Could not refresh device enrollment status.'
        );
        if (!active || controller.signal.aborted) return;
        setBiometricStatus(data.biometric_status);
        setEnrollmentUntil(Number(data.enroll_window_until || 0));
        setFaceEnrolled(Boolean(data.face_enrolled));
        if (
          data.biometric_status !== user?.biometric_status
          || Number(data.enroll_window_until || 0) !== Number(user?.enroll_window_until || 0)
          || Boolean(data.face_enrolled) !== Boolean(user?.face_enrolled)
        ) {
          onUserUpdate?.(data);
        }
      } catch (statusError) {
        if (!active || controller.signal.aborted || statusError?.name === 'AbortError') return;
        setError((current) => current || errorText(statusError, 'Could not refresh device enrollment status.'));
      } finally {
        if (activeController === controller) activeController = null;
        inFlight = false;
      }
    };
    refreshStatus();
    const timer = window.setInterval(() => {
      if (!document.hidden) refreshStatus();
    }, 10000);
    return () => {
      active = false;
      window.clearInterval(timer);
      activeController?.abort();
    };
  }, [apiUrl, onUserUpdate, user?.biometric_status, user?.enroll_window_until, user?.face_enrolled]);

  const saveLogs = useCallback((next) => {
    setLogs(next);
    onLogsChange?.(next);
  }, [onLogsChange]);

  const registerAndLock = async (disclosureAlreadyAccepted = false) => {
    if (!enrollmentOpen) {
      setError('Ask Student Onboarding Staff to unlock the 2-minute enrollment window first.');
      return;
    }
    if (!faceConsent) {
      setError('Review and confirm face verification consent before enrolling.');
      return;
    }
    if (!disclosureAccepted && !disclosureAlreadyAccepted) {
      setDisclosureAction(() => registerAndLock);
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    setPendingEnrollment(true);
  };

  const completeEnrollmentFaceCheck = async (result) => {
    if (!result.success) {
      setError(result.error || 'Face enrollment was not completed.');
      setPendingEnrollment(false);
      setBusy(false);
      return;
    }
    let referenceImage = result.imageBase64 || '';
    let embeddingImage = result.embeddingImageBase64 || '';
    let requestBody = '';
    try {
      const deviceBindingToken = await getOrCreateDeviceBindingToken(user);
      const devicePublicKey = await getHardwarePublicKey();
      requestBody = JSON.stringify({
        device_binding_token: deviceBindingToken,
        reference_image_base64: referenceImage,
        embedding_image_base64: embeddingImage,
        consent_confirmed: true,
        device_public_key: devicePublicKey
      });
      const data = await responseData(
        await apiFetch(`${apiUrl}/api/biometric/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: requestBody
        }),
        'Could not enroll face verification on this device.'
      );
      setBiometricStatus(data.biometric_status);
      setEnrollmentUntil(Number(data.enroll_window_until || 0));
      setFaceEnrolled(Boolean(data.face_enrolled));
      setFaceConsent(false);
      onUserUpdate?.(data);
      setMessage('Face verification and hardware-backed device signing enrolled. Attendance frames are not uploaded.');
    } catch (enrollError) {
      setError(errorText(enrollError, 'Face verification enrollment failed.'));
    } finally {
      referenceImage = '';
      embeddingImage = '';
      requestBody = '';
      result.imageBase64 = '';
      result.embeddingImageBase64 = '';
      setPendingEnrollment(false);
      setBusy(false);
    }
  };

  const markWithBeacon = async (disclosureAlreadyAccepted = false) => {
    if (!disclosureAccepted && !disclosureAlreadyAccepted) {
      setDisclosureAction(() => markWithBeacon);
      return;
    }
    if (biometricStatus !== 'Locked' || !faceEnrolled) {
      setError('Complete face verification enrollment during a Student Onboarding-approved setup window first.');
      return;
    }
    if (!expectedBeacon) {
      setError(`The Beacon Manager has not configured the ${user?.wing || 'assigned wing'} beacon yet.`);
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const deviceBindingToken = await getDeviceBindingToken(user);
      if (!deviceBindingToken) {
        throw new Error('This device binding is missing. Ask Student Onboarding Staff to unlock device enrollment again.');
      }
      const detectedBeacon = await scanWingBeacon(expectedBeacon, true);
      const beacon = {
        wing_beacon_id: detectedBeacon.beacon_id || detectedBeacon.wing_beacon_id,
        rssi: detectedBeacon.rssi,
        rssi_samples: detectedBeacon.rssi_samples,
        raw_rotating_payload_hex: detectedBeacon.raw_rotating_payload_hex,
        simulated: false
      };
      const challengeResponse = await apiFetch(`${apiUrl}/api/attendance/challenge`);
      const attendanceChallenge = await responseData(challengeResponse, 'Could not create an attendance liveness challenge.');
      setChallenge(attendanceChallenge);
      setPendingAttendance({ beacon, deviceBindingToken, challenge: attendanceChallenge });
    } catch (markError) {
      setError(errorText(markError, 'Could not record attendance.'));
      setBusy(false);
    }
  };

  const completeAttendanceFaceCheck = useCallback(async (result) => {
    if (!pendingAttendance) return;
    if (!result.success) {
      setError(result.error || 'Face verification was not completed.');
      setPendingAttendance(null);
      setBusy(false);
      return;
    }
    let requestBody = '';
    const { beacon, deviceBindingToken, challenge: attendanceChallenge } = pendingAttendance;
    try {
      const signedTimestamp = Math.floor(Date.now() / 1000);
      const unsignedPayload = {
        student_id: user.user_id.toUpperCase(),
        timestamp: signedTimestamp,
        challenge_nonce: attendanceChallenge.challenge_nonce,
        beacon_payload: beacon.raw_rotating_payload_hex.toLowerCase(),
        embedding: result.embedding
      };
      const signature = await signAttendancePayload(JSON.stringify(unsignedPayload, Object.keys(unsignedPayload).sort()));
      requestBody = JSON.stringify({
        ...beacon,
        device_binding_token: deviceBindingToken,
        embedding: result.embedding,
        challenge_nonce: attendanceChallenge.challenge_nonce,
        blink_ear_curve: result.blink_ear_curve,
        yaw_delta: result.yaw_delta,
        head_gesture: result.head_gesture,
        rgb_reflection_delta: result.rgb_reflection_delta,
        rgb_reflection_samples: result.rgb_reflection_samples,
        signed_timestamp: signedTimestamp,
        signature
      });
      const data = await responseData(
        await apiFetch(`${apiUrl}/api/attendance/verify-identity`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: requestBody
        }),
        'Could not verify your identity or record attendance.'
      );
      saveLogs([data.attendance_log, ...logs].slice(0, 30));
      setMessage('Attendance recorded after local liveness, rotating BLE, and hardware signature verification.');
    } catch (markError) {
      setError(errorText(markError, 'Could not verify your identity or record attendance.'));
    } finally {
      requestBody = '';
      setPendingAttendance(null);
      setBusy(false);
      setChallenge(null);
    }
  }, [apiUrl, logs, pendingAttendance, saveLogs, user?.user_id]);

  return (
    <div>
      {disclosureAction && (
        <div className="ptm-modal-backdrop" role="dialog" aria-modal="true">
          <div className="ptm-card">
            <div className="ptm-section-title">Before camera and Bluetooth access</div>
            <p className="ptm-list-sub">Camera is used strictly for 1:1 liveness attendance verification. Bluetooth is used strictly to verify indoor hostel wing proximity. No background tracking is performed.</p>
            <button type="button" className="ptm-btn-primary" onClick={() => {
              const action = disclosureAction;
              setDisclosureAccepted(true);
              setDisclosureAction(null);
              action(true);
            }}>I understand and continue</button>
            <button type="button" className="ptm-btn-secondary" onClick={() => setDisclosureAction(null)}>Cancel</button>
          </div>
        </div>
      )}
      <div className="ptm-drill-header"><h1 className="ptm-page-title">Server-Verified Face & Device Binding</h1></div>
      {error && <div className="ptm-alert-error" role="alert">{error}</div>}
      {message && <div className="ptm-sync-note" role="status">{message}</div>}
      <div className="ptm-card">
        <div className="ptm-section-title">Student Onboarding-approved face enrollment</div>
        <p className="ptm-list-sub">Face verification is used for attendance and approved-leave return checks. With your confirmation, the enrollment image and derived 128D reference are stored encrypted. Live attendance frames stay on your device while only the embedding is sent for comparison; return frames are sent securely and not retained.</p>
        {biometricStatus === 'Locked' && faceEnrolled ? (
          <div className="ptm-sync-note" role="status">✅ Face reference enrolled · attendance requires a server-side 1:1 match and this device token.</div>
        ) : (
          <>
            <div className="ptm-list-sub">Status: {biometricStatus === 'Enrollment Unlocked' ? 'Enrollment window open' : 'Face enrollment required'}</div>
            {enrollmentOpen
              ? <p className="ptm-list-sub">Complete setup before {new Date(enrollmentUntil * 1000).toLocaleTimeString()} while standing with Student Onboarding Staff.</p>
              : <p className="ptm-list-sub">Ask Student Onboarding Staff to unlock a two-minute setup window while you are together.</p>}
            <label className="ptm-list-sub" style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginBottom: 12 }}>
              <input
                type="checkbox"
                checked={faceConsent}
                disabled={busy}
                onChange={(event) => setFaceConsent(event.target.checked)}
              />
              <span>
                I understand face verification is used for attendance and approved-leave returns and consent to storing an encrypted enrollment reference image and vector.
                <br /><small>Purpose limitation: attendance and approved-leave return checks. उद्देश्य सीमा: उपस्थिति और स्वीकृत अवकाश से वापसी की जांच। Fernet AES-128 encryption is used at rest. References are deleted at hostel checkout or when consent is withdrawn.</small>
              </span>
            </label>
            <button type="button" className="ptm-btn-primary" onClick={registerAndLock} disabled={busy || !enrollmentOpen || !faceConsent}>
              {busy ? 'Please wait…' : 'Enroll Face & Lock This Device'}
            </button>
          </>
        )}
      </div>
      {biometricStatus === 'Locked' && faceEnrolled && (
        <div className="ptm-card">
          <div className="ptm-section-title">Mark attendance at your wing</div>
          <p className="ptm-list-sub">Attendance requires an active Warden roll call, this device token, your assigned BLE beacon, and a server-side 1:1 face match.</p>
          {!expectedBeacon && <div className="ptm-alert-error" role="alert">Your Warden must configure the {user?.wing || 'assigned wing'} beacon before attendance is available.</div>}
          <button
            type="button"
            className="ptm-btn-primary"
            onClick={markWithBeacon}
            disabled={busy || !expectedBeacon}
          >
            {busy ? 'Scanning beacon…' : '📡 Scan Wing Beacon & Verify Face'}
          </button>
        </div>
      )}
      {biometricStatus === 'Locked' && faceEnrolled && (
        <div className="ptm-card">
          <div className="ptm-section-title">Withdraw biometric consent</div>
          <p className="ptm-list-sub">This permanently deletes your encrypted face reference and resets enrollment. यह आपकी एन्क्रिप्टेड फेस जानकारी को स्थायी रूप से हटाएगा।</p>
          <button type="button" className="ptm-btn-secondary" onClick={async () => {
            if (!window.confirm('Permanently delete your biometric reference and withdraw consent?')) return;
            try {
              const data = await responseData(await apiFetch(`${apiUrl}/api/biometric/revoke-and-delete`, { method: 'DELETE' }), 'Could not withdraw biometric consent.');
              setBiometricStatus(data.biometric_status);
              setFaceEnrolled(false);
              onUserUpdate?.(data);
              setMessage('Biometric consent withdrawn and encrypted reference deleted.');
            } catch (revokeError) {
              setError(errorText(revokeError, 'Could not withdraw biometric consent.'));
            }
          }}>Delete biometric data and withdraw consent</button>
        </div>
      )}
      <div className="ptm-card">
        <div className="ptm-section-title">Attendance history</div>
        {logs.length === 0 ? <p className="ptm-list-sub">No biometric attendance or approved-leave logs yet.</p> : (
          <div className="ptm-list">
            {logs.map((log) => (
              <div className="ptm-list-row" key={log.log_id}>
                <div className="ptm-list-main">
                  <div className="ptm-list-title">{log.date} · {log.hostel_block} · {log.wing}</div>
                  <div className="ptm-list-sub">{log.status}{log.time ? ` · ${log.time}` : ''}</div>
                  {log.wing_beacon_id && <div className="ptm-list-sub">Beacon: {log.wing_beacon_id}{log.rssi == null ? '' : ` · RSSI ${log.rssi} dBm`}</div>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      {pendingEnrollment && <LocalFaceCheckModal purpose="enrollment" onResult={completeEnrollmentFaceCheck} />}
      {pendingAttendance && <LocalFaceCheckModal challenge={challenge} onResult={completeAttendanceFaceCheck} />}
    </div>
  );
}
