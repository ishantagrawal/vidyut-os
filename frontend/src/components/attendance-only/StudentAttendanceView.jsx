import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft } from 'lucide-react';
import { getCached, setCached } from '../../cache';
import { extractErrorMessage } from '../../utils/errorParser.ts';
import {
  STATUS_POLL_TIMEOUT_MS,
  downloadPdf,
  localDateString,
  requestJson,
  useDismissSheet,
} from './attendanceApi';
import { AttendanceCheckIn } from './AttendanceCheckInModal';
import { DeviceEnrollment } from './DeviceEnrollmentModal';

export function formatUpdatedAgo(updatedAtMs, nowMs) {
  if (!updatedAtMs) return 'Updated just now';
  const diffMinutes = Math.max(0, Math.floor((nowMs - updatedAtMs) / 60000));
  if (diffMinutes < 1) return 'Updated just now';
  if (diffMinutes === 1) return 'Updated 1 minute ago';
  return `Updated ${diffMinutes} minutes ago`;
}

export function subjectAllowance(present, total) {
  const safeTotal = Number(total || 0);
  const safePresent = Number(present || 0);
  if (safeTotal <= 0) {
    return { safe: true, pct: 100, label: 'No classes yet' };
  }
  const pct = Math.round((safePresent / safeTotal) * 100);
  if (safePresent / safeTotal >= 0.75) {
    const canMiss = Math.max(0, Math.floor(safePresent / 0.75 - safeTotal));
    return { safe: true, pct, label: `Can miss ${canMiss}` };
  }
  const attendNext = Math.max(1, Math.ceil((0.75 * safeTotal - safePresent) / 0.25));
  return { safe: false, pct, label: `Attend next ${attendNext}` };
}

export function AttendanceRows({ rows }) {
  if (!rows.length) return <p className="av-empty">No attendance records yet.</p>;
  return (
    <div className="av-history-list">
      {rows.map((row) => (
        <div className="av-history-row" key={row.session_id || row.date}>
          <span className="av-tabular">{new Date(row.date).toLocaleString()}</span>
          <span className={`av-status ${row.status === 'PRESENT' ? 'is-good' : 'is-absent'}`}>{row.status}</span>
          <small>{row.marked_at ? `Checked in ${new Date(row.marked_at).toLocaleTimeString()}` : row.method || 'No check-in'}</small>
        </div>
      ))}
    </div>
  );
}

export function AttendanceHistorySheet({ course, onClose }) {
  const dismissProps = useDismissSheet(onClose);
  return (
    <div className="av-overlay" onClick={onClose}>
      <section className="av-sheet av-history-sheet" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()} {...dismissProps}>
        <button className="av-close" onClick={onClose} aria-label="Close history">×</button>
        <p className="av-kicker">{course.course_code} · {course.faculty_name}</p>
        <h2>{course.course_title}</h2>
        <AttendanceRows rows={course.sessions || []} />
      </section>
    </div>
  );
}

export function StudentAttendance({
  apiUrl,
  modules,
  user,
  onHome,
  showHeader = true,
  enrollmentRequested = false,
  onEnrollmentRequestHandled
}) {
  const uid = user?.user_id || 'me';
  const summaryKey = `att_v2_summary_${uid}`;
  const hostelKey = `att_v2_hostel_${uid}`;
  const sessionsKey = `att_v2_open_sessions_${uid}`;
  const deviceKey = `att_v2_device_status_${uid}`;
  const [tab, setTab] = useState(modules?.class_attendance ? 'class' : 'hostel');
  const [summary, setSummary] = useState(() => getCached(summaryKey) || []);
  const [hostel, setHostel] = useState(() => getCached(hostelKey) || null);
  const [openSessions, setOpenSessions] = useState(() => getCached(sessionsKey) || []);
  const [deviceStatus, setDeviceStatus] = useState(() => getCached(deviceKey) || null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [selected, setSelected] = useState(null);
  const [checkIn, setCheckIn] = useState(null);
  const [enrolling, setEnrolling] = useState(enrollmentRequested);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [offlineCached, setOfflineCached] = useState(false);
  const [reportDate, setReportDate] = useState(localDateString);

  const refreshInFlightRef = useRef(false);
  const refresh = useCallback(async ({ signal, skipIfInFlight = false, manualRetry = false } = {}) => {
    if (skipIfInFlight && refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    const hasCached = Boolean(
      getCached(summaryKey)
      || getCached(hostelKey)
      || getCached(sessionsKey)
      || getCached(deviceKey)
    );
    try {
      const reqOpts = {
        signal,
        timeoutMs: STATUS_POLL_TIMEOUT_MS,
        retryOnTransient: true,
        suppressNetworkErrorBanner: !manualRetry || hasCached,
      };
      const requests = [];
      if (modules?.class_attendance) {
        requests.push(requestJson(apiUrl, '/student/class-summary', reqOpts).then((data) => {
          setSummary(data);
          setCached(summaryKey, data);
        }));
      }
      if (modules?.hostel_attendance) {
        requests.push(requestJson(apiUrl, '/student/hostel-history', reqOpts).then((data) => {
          setHostel(data);
          setCached(hostelKey, data);
        }));
      }
      if (modules?.class_attendance || modules?.hostel_attendance) {
        requests.push(requestJson(apiUrl, '/device/status', reqOpts).then((data) => {
          setDeviceStatus(data);
          setCached(deviceKey, data);
        }));
      }
      if (modules?.class_attendance || modules?.hostel_attendance) {
        requests.push(requestJson(apiUrl, '/student/open-sessions', reqOpts).then((data) => {
          setOpenSessions(data);
          setCached(sessionsKey, data);
        }));
      }
      await Promise.all(requests);
      if (signal?.aborted) return;
      setLastUpdatedAt(Date.now());
      setOfflineCached(false);
      setError('');
    } catch (loadError) {
      if (loadError?.name === 'AbortError' || signal?.aborted) return;
      if (hasCached) {
        setOfflineCached(true);
        setError('');
      } else {
        setError(extractErrorMessage(loadError, 'Could not load attendance.'));
      }
    } finally {
      refreshInFlightRef.current = false;
    }
  }, [apiUrl, deviceKey, hostelKey, modules?.class_attendance, modules?.hostel_attendance, sessionsKey, summaryKey]);

  useEffect(() => {
    let active = true;
    let activeController = null;
    const poll = (skipIfInFlight) => {
      if (!active || (skipIfInFlight && refreshInFlightRef.current)) return;
      const controller = new AbortController();
      activeController = controller;
      void refresh({ signal: controller.signal, skipIfInFlight }).finally(() => {
        if (activeController === controller) activeController = null;
      });
    };
    poll(false);
    const timer = window.setInterval(() => {
      if (!document.hidden) poll(true);
    }, 15000);
    return () => {
      active = false;
      window.clearInterval(timer);
      activeController?.abort();
    };
  }, [refresh]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (enrollmentRequested) onEnrollmentRequestHandled?.();
  }, [enrollmentRequested, onEnrollmentRequestHandled]);

  const availableTabs = [
    ...(modules?.class_attendance ? [{ id: 'class', label: 'Class Attendance' }] : []),
    ...(modules?.hostel_attendance ? [{ id: 'hostel', label: 'Hostel Attendance' }] : [])
  ];
  const enrollmentSeconds = deviceStatus?.enrollment_window_expires_at
    ? Math.max(0, Math.ceil((new Date(deviceStatus.enrollment_window_expires_at).getTime() - now) / 1000))
    : 0;
  const activeSessions = openSessions.filter((session) => session.scope === (tab === 'class' ? 'CLASS' : 'HOSTEL'));
  const downloadPersonalReport = async (event) => {
    event.preventDefault();
    setError('');
    try {
      await downloadPdf(
        apiUrl,
        `/student/daily-report.pdf?date=${encodeURIComponent(reportDate)}`,
        `${reportDate}-personal-attendance.pdf`
      );
    } catch (downloadError) {
      setError(extractErrorMessage(downloadError));
    }
  };

  const totalPresent = summary.reduce((sum, item) => sum + Number(item.present_count || 0), 0);
  const totalHeld = summary.reduce((sum, item) => sum + Number(item.total_sessions || 0), 0);
  const overallPct = totalHeld ? Math.round((totalPresent / totalHeld) * 100) : 0;
  const subjectsWithSessions = summary.filter((item) => Number(item.total_sessions || 0) > 0);
  const safeSubjectsCount = summary.filter((item) => subjectAllowance(item.present_count, item.total_sessions).safe).length;
  const attentionCount = subjectsWithSessions.filter((item) => !subjectAllowance(item.present_count, item.total_sessions).safe).length;

  const heroR = 46;
  const heroC = 2 * Math.PI * heroR;
  const heroDashOffset = heroC * (1 - Math.max(0, Math.min(100, overallPct)) / 100);

  return (
    <div className="av-root av-student-overview">
      {showHeader && (
        <header className="av-st-header">
          <div className="av-st-header-left">
            {onHome && (
              <button type="button" className="av-st-back-btn" onClick={onHome} aria-label="Go back">
                <ArrowLeft size={20} strokeWidth={1.75} />
              </button>
            )}
            <div>
              <p className="av-st-kicker">
                {user?.year ? `Year ${user.year}` : 'Semester'}
                {user?.department ? ` · ${user.department}` : ''}
              </p>
              <h1 aria-label="Your attendance">Attendance</h1>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            {offlineCached && <span className="ptm-cache-badge">Offline / cached</span>}
            <span className="av-min-pill">College minimum 75%</span>
          </div>
        </header>
      )}

      {availableTabs.length > 1 && (
        <nav className="av-tabs av-st-tabs" aria-label="Attendance sections">
          {availableTabs.map((item) => (
            <button key={item.id} className={tab === item.id ? 'is-active' : ''} onClick={() => setTab(item.id)}>
              {item.label}
            </button>
          ))}
        </nav>
      )}
      {error && (
        <div className="av-error av-inline-error" role="alert">
          <span>{error}</span>
          <button type="button" className="av-secondary" onClick={() => void refresh()}>Retry</button>
        </div>
      )}
      {message && <button className="av-message" onClick={() => setMessage('')}>{message} ×</button>}

      {tab === 'class' ? (
        <>
          {activeSessions.map((session) => (
            <div className="av-live-banner" key={session.id}>
              <span><i /> Live class · {session.course_code}{session.class_group ? ` · ${session.class_group}` : ''}{session.faculty_name ? ` · ${session.faculty_name}` : ''}</span>
              <button onClick={() => setCheckIn(session)}>Mark Present</button>
            </div>
          ))}

          {/* Dark Navy Hero Ring Card */}
          <section className="av-st-hero-card" aria-label="Overall class attendance">
            <div className="av-st-ring-box">
              <svg className="av-st-ring-svg" viewBox="0 0 120 120" aria-hidden="true">
                <circle
                  cx="60" cy="60" r={heroR}
                  fill="none"
                  stroke="#1E293B"
                  strokeWidth="9"
                />
                <circle
                  cx="60" cy="60" r={heroR}
                  fill="none"
                  stroke={overallPct >= 75 || !totalHeld ? '#34D399' : '#F59E0B'}
                  strokeWidth="9"
                  strokeLinecap="round"
                  strokeDasharray={heroC}
                  strokeDashoffset={heroDashOffset}
                  transform="rotate(-90 60 60)"
                />
                {/* 75% threshold tick marker at 9 o'clock (270deg from top) */}
                <line
                  x1="6" y1="60" x2="22" y2="60"
                  stroke="#FB923C"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                />
              </svg>
              <div className="av-st-ring-center">
                <strong className="av-tabular">{totalHeld ? `${overallPct}%` : '—'}</strong>
                <span>overall</span>
              </div>
            </div>
            <div className="av-st-hero-copy">
              <h2>
                {summary.length
                  ? `Safe in ${safeSubjectsCount} of ${summary.length} subject${summary.length === 1 ? '' : 's'}`
                  : activeSessions.length > 0
                    ? 'Live class in progress'
                    : 'No attendance sessions yet'}
              </h2>
              {attentionCount > 0 && (
                <span className="av-st-warn-pill">
                  <><AlertTriangle size={13} strokeWidth={1.75} /> {attentionCount} needs attention</>
                </span>
              )}
              <p>{formatUpdatedAgo(lastUpdatedAt, now)}</p>
            </div>
          </section>

          {/* By subject list */}
          <div className="av-st-section-head">
            <h2>By subject</h2>
            <span>Classes attended / held</span>
          </div>

          <div className="av-st-subject-list">
            {summary.map((course) => {
              const info = subjectAllowance(course.present_count, course.total_sessions);
              const miniR = 16;
              const miniC = 2 * Math.PI * miniR;
              const miniOffset = miniC * (1 - Math.max(0, Math.min(100, info.pct)) / 100);
              return (
                <button
                  type="button"
                  className={`av-st-subject-card${info.safe ? '' : ' is-alert'}`}
                  key={course.summary_id || course.course_id}
                  onClick={() => setSelected(course)}
                >
                  <svg className="av-st-mini-ring" viewBox="0 0 42 42" aria-hidden="true">
                    <circle cx="21" cy="21" r={miniR} fill="none" stroke="#E2E8F0" strokeWidth="4" />
                    <circle
                      cx="21" cy="21" r={miniR}
                      fill="none"
                      stroke={info.safe ? '#047857' : '#B45309'}
                      strokeWidth="4"
                      strokeLinecap="round"
                      strokeDasharray={miniC}
                      strokeDashoffset={miniOffset}
                      transform="rotate(-90 21 21)"
                    />
                  </svg>
                  <div className="av-st-subject-copy">
                    <strong>{course.course_title || course.course_code}</strong>
                    <small className="av-tabular">
                      {course.present_count} / {course.total_sessions}
                    </small>
                  </div>
                  <span className={`av-st-allowance-pill${info.safe ? ' is-safe' : ' is-warn'}`}>
                    {info.label}
                  </span>
                </button>
              );
            })}
            {!summary.length && (
              <p className="av-empty">Your profile-based class attendance will appear here once your division has an attendance session.</p>
            )}
          </div>
        </>
      ) : (
        <>
          {activeSessions.map((session) => (
            <div className="av-live-banner" key={session.id}>
              <span><i /> Live wing check-in · {session.wing_name}</span>
              <button onClick={() => setCheckIn(session)}>Mark Present</button>
            </div>
          ))}
          <div className="av-panel av-hostel-summary">
            <div><span className="av-kicker">ASSIGNED WING</span><strong>{hostel?.wing_name || 'Not assigned'}</strong></div>
            <div><span className="av-kicker">ROOM</span><strong className="av-tabular">{hostel?.room_no || '--'}</strong></div>
            <div><span className="av-kicker">THIS MONTH</span><strong className="av-tabular">{hostel?.monthly_percentage || 0}%</strong></div>
            {deviceStatus?.device_locked
              ? <span className="av-device-state is-good">Device approved</span>
              : <span className="av-device-state">Device not enrolled</span>}
          </div>
          {!deviceStatus?.device_locked && enrollmentSeconds > 0 && (
            <button className="av-primary av-enroll-button" onClick={() => setEnrolling(true)}>Complete approved device enrollment</button>
          )}
          <section className="av-panel">
            <h2>Nightly roll call</h2>
            <AttendanceRows rows={hostel?.records || []} />
          </section>
        </>
      )}

      <section className="av-panel av-st-report-panel">
        <div className="av-row-between">
          <div><h2>Daily personal report</h2><p className="av-subtitle">Download only your own attendance for a selected day.</p></div>
          <form className="av-inline-form" onSubmit={downloadPersonalReport}>
            <label>Date<input type="date" required value={reportDate} onChange={(event) => setReportDate(event.target.value)} /></label>
            <button className="av-secondary">Download PDF</button>
          </form>
        </div>
      </section>

      {selected && (
        <AttendanceHistorySheet course={selected} onClose={() => setSelected(null)} />
      )}
      {checkIn && <AttendanceCheckIn apiUrl={apiUrl} session={checkIn} user={user} onClose={() => setCheckIn(null)} onDone={(result) => {
        setCheckIn(null);
        setMessage(result?.iosBleAdvertised
          ? 'iPhone BLE proof broadcast for 5 seconds; attendance is recorded when the ESP32 uploads its batch.'
          : 'Android BLE proof broadcast for 5 seconds; attendance is recorded when the ESP32 uploads its batch.');
        void refresh();
      }} />}
      {enrolling && <DeviceEnrollment apiUrl={apiUrl} onClose={() => setEnrolling(false)} onComplete={() => { setEnrolling(false); setMessage('This device is now approved.'); void refresh(); }} />}
    </div>
  );
}
