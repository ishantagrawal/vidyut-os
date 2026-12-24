import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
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
import {
  getLiveSessionSnapshot,
  initializeLiveSessionStore,
  publishAttendanceSnapshot,
  subscribeToLiveSession,
} from '../../utils/liveSessionStore';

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
  const [reenrollingFace, setReenrollingFace] = useState(false);
  const [enrolling, setEnrolling] = useState(enrollmentRequested);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [offlineCached, setOfflineCached] = useState(false);
  const [reportDate, setReportDate] = useState(localDateString);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const activeSessions = openSessions.filter((session) => session.scope === (tab === 'class' ? 'CLASS' : 'HOSTEL'));
  const liveSnapshot = useSyncExternalStore(
    subscribeToLiveSession,
    getLiveSessionSnapshot,
    getLiveSessionSnapshot,
  );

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
    const refreshNow = () => poll(true);
    window.addEventListener('vidyut-live-session-refresh', refreshNow);
    return () => {
      active = false;
      activeController?.abort();
      window.removeEventListener('vidyut-live-session-refresh', refreshNow);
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
  useEffect(() => {
    void import('../../utils/faceBiometrics')
      .then((mod) => mod.prewarmFaceLandmarker?.())
      .catch(() => {});
  }, []);
  const downloadPersonalReport = async (event) => {
    event.preventDefault();
    if (downloadingPdf) return;
    setError('');
    setMessage('');
    setDownloadingPdf(true);
    try {
      const outcome = await downloadPdf(
        apiUrl,
        `/student/daily-report.pdf?date=${encodeURIComponent(reportDate)}`,
        `${reportDate}-personal-attendance.pdf`
      );
      setMessage(
        outcome?.mode === 'native'
          ? `PDF saved to Downloads (${reportDate}-personal-attendance.pdf).`
          : `Downloaded ${reportDate}-personal-attendance.pdf.`
      );
    } catch (downloadError) {
      setError(extractErrorMessage(downloadError, 'Could not download the daily attendance PDF.'));
    } finally {
      setDownloadingPdf(false);
    }
  };

  const sharedSummary = liveSnapshot.isInitialized ? liveSnapshot.subjects : summary;
  const totalPresent = sharedSummary.reduce((sum, item) => sum + Number(item.present_count || 0), 0);
  const totalHeld = sharedSummary.reduce((sum, item) => sum + Number(item.total_sessions || 0), 0);
  const overallPct = liveSnapshot.overallPercentage ?? (totalHeld ? Math.round((totalPresent / totalHeld) * 100) : 0);
  const clampedOverallPct = Math.max(0, Math.min(100, overallPct));
  const belowTarget = totalHeld > 0 && overallPct < 75;
  const liveClassSession = liveSnapshot.isInitialized
    ? liveSnapshot.activeSession
    : activeSessions.find((session) => session.scope === 'CLASS') || null;
  const renderLiveSessionCard = (session) => (
    <section className="av-st-live-card" aria-label="Live attendance session">
      <div className="av-st-live-copy">
        <span className="av-st-live-label"><i /> Live {session.scope === 'HOSTEL' ? 'roll call' : 'class'}</span>
        <strong>
          {session.course_code && session.course_title
            ? `${session.course_code} · ${session.course_title}`
            : session.course_code || session.course_title || session.wing_name || 'Attendance session'}
        </strong>
        <small>{[
          session.class_group,
          session.beacon?.name || session.room_code,
          session.faculty_name,
        ].filter(Boolean).join(' · ')}</small>
      </div>
      {checkIn?.id === session.id ? (
        <AttendanceCheckIn
          apiUrl={apiUrl}
          session={checkIn}
          user={user}
          autoStart
          onClose={() => setCheckIn(null)}
          onDone={(result) => {
            setCheckIn(null);
            if (result?.reenrolled) {
              setMessage('Face profile updated for this device. Tap Check In Now to mark attendance.');
            } else {
              setMessage(result?.iosBleAdvertised
                ? 'iPhone BLE proof broadcast for 5 seconds; attendance is recorded when the ESP32 uploads its batch.'
                : 'Android BLE proof broadcast for 5 seconds; attendance is recorded when the ESP32 uploads its batch.');
            }
            void refresh();
          }}
        />
      ) : (
        <button
          type="button"
          className="av-st-check-in"
          onClick={() => {
            setReenrollingFace(false);
            setCheckIn(session);
          }}
        >
          Check In Now
        </button>
      )}
    </section>
  );

  useEffect(() => {
    initializeLiveSessionStore();
    const present = summary.reduce((sum, item) => sum + Number(item.present_count || 0), 0);
    const held = summary.reduce((sum, item) => sum + Number(item.total_sessions || 0), 0);
    publishAttendanceSnapshot({
      subjects: summary,
      overallPercentage: held ? Math.round((present / held) * 100) : null,
      activeSession: openSessions.find((session) => session.scope === 'CLASS') || null,
    });
  }, [openSessions, summary]);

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
      {deviceStatus?.device_locked && deviceStatus?.face_reenrollment_required && !checkIn && (
        <div className="av-enrollment-banner" role="region" aria-label="Face profile update required">
          {reenrollingFace ? (
            <AttendanceCheckIn
              apiUrl={apiUrl}
              session={null}
              user={user}
              mode="reenroll"
              autoStart
              onClose={() => setReenrollingFace(false)}
              onDone={() => {
                setReenrollingFace(false);
                setMessage('Face profile updated for this device.');
                void refresh();
              }}
            />
          ) : (
            <>
              <div className="av-enrollment-banner-copy">
                <strong>Face check upgrade required</strong>
                <small>Look at the camera and blink or turn your head slightly to upgrade your face profile on this device.</small>
              </div>
              <div className="av-enrollment-banner-actions">
                <button type="button" className="av-primary" onClick={() => setReenrollingFace(true)}>
                  Update Face Profile
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {tab === 'class' ? (
        <>
          {liveClassSession && renderLiveSessionCard(liveClassSession)}

          {/* Overall Attendance Summary Card */}
          <section className="av-st-summary-card" aria-label="Overall class attendance">
            <div className="av-st-summary-top">
              <div>
                <h2 className="av-st-summary-label">Overall Attendance</h2>
                <div className="av-st-summary-pct-row">
                  <strong className="av-st-summary-pct av-tabular">
                    {totalHeld ? `${overallPct}%` : '—'}
                  </strong>
                  <span className="av-st-summary-ratio av-tabular">
                    {totalPresent} / {totalHeld} attended
                  </span>
                </div>
              </div>
              <span className={`av-st-target-pill ${belowTarget ? 'is-warn' : 'is-ok'}`}>
                {belowTarget && <AlertTriangle size={13} strokeWidth={1.75} />}
                {belowTarget ? 'Below 75% Target' : 'On Track'}
              </span>
            </div>
            <div
              className="av-st-progress-track"
              role="progressbar"
              aria-valuenow={clampedOverallPct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Overall attendance percentage"
            >
              <div
                className={`av-st-progress-fill ${belowTarget ? 'is-warn' : 'is-ok'}`}
                style={{ width: `${totalHeld ? clampedOverallPct : 0}%` }}
              />
              <span className="av-st-threshold-tick" title="75% minimum target" aria-hidden="true" />
            </div>
            <div className="av-st-summary-meta">
              <span>{formatUpdatedAgo(lastUpdatedAt, now)}</span>
              <span>75% target</span>
            </div>
          </section>

          {/* By subject list */}
          <div className="av-st-section-head">
            <h2>By subject</h2>
            <span>Classes attended / held</span>
          </div>

          <div className="av-st-subject-list">
            {sharedSummary.map((course) => {
              const info = subjectAllowance(course.present_count, course.total_sessions);
              const clampedSubjPct = Math.max(0, Math.min(100, info.pct));
              return (
                <button
                  type="button"
                  className={`av-st-subject-card${info.safe ? '' : ' is-alert'}`}
                  key={course.summary_id || course.course_id}
                  onClick={() => setSelected(course)}
                >
                  <div className="av-st-subject-top">
                    <div className="av-st-subject-copy">
                      <strong>{course.course_title || course.course_code}</strong>
                      <small className="av-tabular">
                        {course.present_count} / {course.total_sessions} ({info.pct}%)
                      </small>
                    </div>
                    <span className={`av-st-allowance-pill${info.safe ? ' is-safe' : ' is-warn'}`}>
                      {info.label}
                    </span>
                  </div>
                  <div className="av-st-progress-track is-thin" aria-hidden="true">
                    <div
                      className={`av-st-progress-fill ${info.safe ? 'is-ok' : 'is-warn'}`}
                      style={{ width: `${Number(course.total_sessions || 0) > 0 ? clampedSubjPct : 0}%` }}
                    />
                    <span className="av-st-threshold-tick" />
                  </div>
                </button>
              );
            })}
            {!sharedSummary.length && (
              <p className="av-empty">Your profile-based class attendance will appear here once your division has an attendance session.</p>
            )}
          </div>
        </>
      ) : (
        <>
          {activeSessions[0] && renderLiveSessionCard(activeSessions[0])}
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
            <button type="submit" className="av-secondary" disabled={downloadingPdf}>
              {downloadingPdf ? 'Downloading…' : 'Download PDF'}
            </button>
          </form>
        </div>
      </section>

      {selected && (
        <AttendanceHistorySheet course={selected} onClose={() => setSelected(null)} />
      )}
      {enrolling && <DeviceEnrollment apiUrl={apiUrl} onClose={() => setEnrolling(false)} onComplete={() => { setEnrolling(false); setMessage('This device is now approved.'); void refresh(); }} />}
    </div>
  );
}
