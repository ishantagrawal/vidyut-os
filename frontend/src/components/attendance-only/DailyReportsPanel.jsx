import React, { useCallback, useEffect, useState } from 'react';
import { extractErrorMessage } from '../../utils/errorParser.ts';
import { ListRowSkeleton } from '../SkeletonLoader';
import { StatusPill } from '../ui/DesignSystem';
import { downloadPdf, localDateString, requestJson } from './attendanceApi';

export function ReportEmailSettings({ apiUrl }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const loadReportEmail = useCallback(async () => {
    setError('');
    try {
      const result = await requestJson(apiUrl, '/report-email');
      setEmail(result.email || '');
      setVerified(result.verified);
    } catch (loadError) {
      setError(extractErrorMessage(loadError));
    }
  }, [apiUrl]);

  useEffect(() => {
    void loadReportEmail();
  }, [loadReportEmail]);

  const sendCode = async (event) => {
    event.preventDefault();
    setBusy(true); setError(''); setMessage('');
    try {
      const result = await requestJson(apiUrl, '/report-email/verification', { method: 'POST', body: JSON.stringify({ email }) });
      setCodeSent(true);
      setVerified(false);
      if (result.development_notice && result.verification_code) {
        setCode(result.verification_code);
        setMessage(`${result.development_notice} Code: ${result.verification_code}`);
      } else {
        setMessage('Verification code sent. Check your inbox.');
      }
    } catch (sendError) { setError(extractErrorMessage(sendError)); }
    finally { setBusy(false); }
  };

  const verifyCode = async (event) => {
    event.preventDefault();
    setBusy(true); setError(''); setMessage('');
    try {
      await requestJson(apiUrl, '/report-email/verify', { method: 'POST', body: JSON.stringify({ email, code }) });
      setVerified(true);
      setCodeSent(false);
      setCode('');
      setMessage('Report email verified. Closed-session PDFs will be sent here.');
    } catch (verifyError) { setError(extractErrorMessage(verifyError)); }
    finally { setBusy(false); }
  };

  return (
    <section className="av-panel">
      <h2>Attendance report email</h2>
      <p className="av-subtitle">{verified ? `Verified: ${email}` : 'Verify an email address to receive closed-session PDF reports.'}</p>
      {error && (
        <div className="av-error av-inline-error" role="alert">
          <span>{error}</span>
          <button type="button" className="av-secondary" onClick={() => void loadReportEmail()}>Retry</button>
        </div>
      )}
      {message && <p className="av-success">{message}</p>}
      {!codeSent ? (
        <form className="av-inline-form" onSubmit={sendCode}>
          <label>Email for PDF reports<input type="email" required maxLength="254" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
          <button className="av-secondary" disabled={busy}>{busy ? 'Sending...' : verified ? 'Change email' : 'Send verification code'}</button>
        </form>
      ) : (
        <form className="av-inline-form" onSubmit={verifyCode}>
          <label>Six-digit email code<input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength="6" required value={code} onChange={(event) => setCode(event.target.value)} /></label>
          <button className="av-primary" disabled={busy}>{busy ? 'Verifying...' : 'Verify email'}</button>
        </form>
      )}
    </section>
  );
}

export function DailyReportsPanel({ apiUrl, scope, showEmailSettings = true }) {
  const [date, setDate] = useState(localDateString);
  const [reports, setReports] = useState([]);
  const [auditSession, setAuditSession] = useState('');
  const [auditRows, setAuditRows] = useState([]);
  const [rosterSession, setRosterSession] = useState('');
  const [rosterStudents, setRosterStudents] = useState([]);
  const [rosterFilter, setRosterFilter] = useState('ALL');
  const [rosterLoading, setRosterLoading] = useState(false);
  const [downloadingId, setDownloadingId] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (selectedDate) => {
    setBusy(true); setError('');
    try {
      const result = await requestJson(apiUrl, `/reports/sessions?scope=${scope}&date=${encodeURIComponent(selectedDate)}`);
      setReports(result);
    } catch (loadError) { setError(extractErrorMessage(loadError)); }
    finally { setBusy(false); }
  }, [apiUrl, scope]);

  useEffect(() => { void load(localDateString()); }, [load]);

  const submit = (event) => {
    event.preventDefault();
    void load(date);
  };

  const download = async (report) => {
    setError(''); setMessage('');
    setDownloadingId(report.session_id);
    try {
      const outcome = await downloadPdf(
        apiUrl,
        `/reports/session/${encodeURIComponent(report.session_id)}.pdf`,
        `${date}-${report.scope.toLowerCase()}-attendance.pdf`
      );
      setMessage(outcome?.mode === 'native' ? 'PDF saved to Downloads.' : 'Attendance report downloaded.');
    } catch (downloadError) {
      setError(extractErrorMessage(downloadError, 'Could not download the attendance PDF.'));
    } finally {
      setDownloadingId('');
    }
  };
  const viewRoster = async (report) => {
    if (rosterSession === report.session_id) {
      setRosterSession('');
      setRosterStudents([]);
      return;
    }
    setError('');
    setRosterLoading(true);
    setRosterFilter('ALL');
    try {
      const detail = await requestJson(apiUrl, `/sessions/${encodeURIComponent(report.session_id)}`);
      setRosterStudents(Array.isArray(detail?.students) ? detail.students : []);
      setRosterSession(report.session_id);
    } catch (rosterError) {
      setError(extractErrorMessage(rosterError, 'Could not load the session roster.'));
    } finally {
      setRosterLoading(false);
    }
  };
  const viewAudit = async (report) => {
    if (auditSession === report.session_id) {
      setAuditSession('');
      setAuditRows([]);
      return;
    }
    setError('');
    try {
      const rows = await requestJson(apiUrl, `/sessions/${encodeURIComponent(report.session_id)}/audit`);
      setAuditRows(rows);
      setAuditSession(report.session_id);
    } catch (auditError) {
      setError(extractErrorMessage(auditError));
    }
  };

  return (
    <>
      {showEmailSettings && <ReportEmailSettings apiUrl={apiUrl} />}
      <section className="av-panel">
        <div className="av-row-between">
          <div><h2>Daily attendance PDFs</h2><p className="av-subtitle">Download reports for your authorized sessions.</p></div>
          <form className="av-inline-form" onSubmit={submit}>
            <label>Date<input type="date" required value={date} onChange={(event) => setDate(event.target.value)} /></label>
            <button className="av-secondary" disabled={busy}>{busy ? 'Refreshing…' : 'View reports'}</button>
          </form>
        </div>
        {error && (
        <div className="av-error av-inline-error" role="alert">
          <span>{error}</span>
          <button type="button" className="av-secondary" onClick={() => void load(date)}>Retry</button>
        </div>
      )}
        {message && <p className="av-success" role="status">{message}</p>}
        <div className="av-list">
          {busy && !reports.length && <ListRowSkeleton count={3} />}
          {reports.map((report) => (
            <div key={report.session_id}>
              <div className="av-list-row">
                <div><strong>{report.title}</strong><small className="tabular-nums">{report.date} · {report.status} · {report.present}/{report.total} present · {report.absent} absent</small></div>
                <button
                  type="button"
                  className="av-secondary"
                  disabled={downloadingId === report.session_id}
                  onClick={() => void download(report)}
                >
                  {downloadingId === report.session_id ? 'Downloading…' : 'Download PDF'}
                </button>
                <button type="button" className="av-secondary" onClick={() => void viewRoster(report)}>
                  {rosterSession === report.session_id ? 'Hide roster' : 'Roster'}
                </button>
                {report.audit_entries > 0 && <button type="button" className="av-secondary" onClick={() => void viewAudit(report)}>{auditSession === report.session_id ? 'Hide audit' : `Audit (${report.audit_entries})`}</button>}
              </div>
              {rosterSession === report.session_id && (
                <div className="av-history-list">
                  <div className="flex flex-wrap items-center gap-1.5 pb-2">
                    {['ALL', 'PRESENT', 'ABSENT'].map((filterKey) => (
                      <button
                        type="button"
                        key={filterKey}
                        onClick={() => setRosterFilter(filterKey)}
                        className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
                          rosterFilter === filterKey
                            ? 'bg-[var(--av-ink)] text-[var(--av-surface)]'
                            : 'border border-[var(--av-line)] bg-[var(--av-surface)] text-[var(--av-muted)]'
                        }`}
                      >
                        {filterKey}
                      </button>
                    ))}
                  </div>
                  {rosterLoading ? (
                    <ListRowSkeleton count={3} />
                  ) : (
                    <>
                      {rosterStudents
                        .filter((student) => rosterFilter === 'ALL' || String(student.status || '').toUpperCase() === rosterFilter)
                        .map((student) => (
                          <div className="av-history-row" key={`${report.session_id}-${student.roll_no}`}>
                            <span className="tabular-nums"><strong>{student.roll_no}</strong> · {student.student_name || student.student_id || 'Student'}</span>
                            <StatusPill tone={student.status === 'PRESENT' ? 'success' : 'warning'}>
                              {student.status || 'ABSENT'}
                            </StatusPill>
                          </div>
                        ))}
                      {!rosterStudents.length && <p className="av-empty">No roster entries found for this session.</p>}
                    </>
                  )}
                </div>
              )}
              {auditSession === report.session_id && (
                <div className="av-history-list">
                  {auditRows.map((entry) => (
                    <div className="av-history-row" key={entry.id}>
                      <span><strong>{entry.roll_no || entry.student_id}</strong> · {entry.previous_status || 'Unmarked'} → {entry.new_status}</span>
                      <span>{entry.actor_name || entry.actor_id}</span>
                      <small>{entry.reason} · {new Date(entry.created_at).toLocaleString()}</small>
                    </div>
                  ))}
                  {!auditRows.length && <p className="av-empty">No manual attendance changes have been recorded.</p>}
                </div>
              )}
            </div>
          ))}
          {!reports.length && !busy && <p className="av-empty">No attendance sessions for this date.</p>}
        </div>
      </section>
    </>
  );
}

export function FacultyAttendanceReports({ apiUrl, showEmailSettings = true }) {
  return (
    <div className="av-root w-full min-w-0">
      <DailyReportsPanel apiUrl={apiUrl} scope="CLASS" showEmailSettings={showEmailSettings} />
    </div>
  );
}

export function DeanAttendanceOverview({ apiUrl, modules = {} }) {
  const classEnabled = Boolean(modules.class_attendance);
  const hostelEnabled = Boolean(modules.hostel_attendance);
  const tabs = [
    ...(classEnabled ? [{ id: 'CLASS', label: 'Class attendance' }] : []),
    ...(hostelEnabled ? [{ id: 'HOSTEL', label: 'Hostel attendance' }] : [])
  ];
  const [scope, setScope] = useState(classEnabled ? 'CLASS' : 'HOSTEL');

  useEffect(() => {
    if (scope === 'CLASS' && !classEnabled) setScope('HOSTEL');
    else if (scope === 'HOSTEL' && !hostelEnabled) setScope('CLASS');
  }, [scope, classEnabled, hostelEnabled]);

  if (!tabs.length) return null;
  return (
    <div className="av-root">
      <header className="av-heading"><span className="av-brand-mark">VO</span><div><p className="av-kicker">VIDYUT OS</p><h1>Attendance reports</h1></div></header>
      {tabs.length > 1 && <nav className="av-tabs" aria-label="Attendance report scopes">{tabs.map((item) => <button key={item.id} className={scope === item.id ? 'is-active' : ''} onClick={() => setScope(item.id)}>{item.label}</button>)}</nav>}
      <DailyReportsPanel apiUrl={apiUrl} scope={scope} showEmailSettings={false} />
    </div>
  );
}
