import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getCached, setCached } from '../../cache';
import { extractErrorMessage } from '../../utils/errorParser.ts';
import { probeServerHealth } from '../../utils/networkHealth';
import { readSwrCache } from '../../utils/swrCache';
import {
  enqueueOfflineMutation,
  getOfflineQueueCount,
  replayOfflineQueue,
} from '../../utils/offlineQueue';
import {
  endAndDumpClassroomSession,
  formatBeaconRssi,
  isRealRssi,
  scanClassroomBeacons,
  startClassroomSession,
  syncBeaconClock,
} from '../../utils/classroomBle';
import { Button, Icon, StatusPill } from '../ui/DesignSystem';
import { ListRowSkeleton } from '../SkeletonLoader';
import { AttendanceShell, applyOptimisticOverride, applyOptimisticSessionClose } from './AttendanceShell';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  FACULTY_TICKET_CACHE_KEY,
  STATUS_POLL_TIMEOUT_MS,
  downloadPdf,
  isTransientRequestError,
  localDateString,
  requestJson,
} from './attendanceApi';
import { DailyReportsPanel } from './DailyReportsPanel';
import { OverrideReasonDrawer } from './OverrideReasonDrawer';
import { SessionCards } from './SessionCards';

export function classGroupKey(group) {
  return JSON.stringify([group.department, group.year, group.division]);
}

export function classGroupLabel(group) {
  return `${group.department} · Year ${group.year} · Division ${group.division}`;
}

export function makeOfflineSessionHex() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function FacultyAttendance({ apiUrl, user, onSelectionChange }) {
  const queryClient = useQueryClient();
  const facultyBootstrapQueryKey = useMemo(
    () => ['faculty', 'attendance-bootstrap', user?.user_id || 'faculty', apiUrl],
    [apiUrl, user?.user_id],
  );
  const cachedBootstrap = queryClient.getQueryData(facultyBootstrapQueryKey);
  const [tab, setTab] = useState('session');
  const [courses, setCourses] = useState(() => cachedBootstrap?.courses || getCached('att_v2_fac_courses') || []);
  const [beacons, setBeacons] = useState(() => cachedBootstrap?.beacons || getCached('att_v2_fac_beacons') || []);
  const [classGroups, setClassGroups] = useState(() => cachedBootstrap?.classGroups || getCached('att_v2_fac_groups') || []);
  const [sessions, setSessions] = useState(() => cachedBootstrap?.sessions || getCached('att_v2_fac_sessions') || []);
  const [courseForm, setCourseForm] = useState({ code: '', title: '' });
  const [activeCourse, setActiveCourse] = useState('');
  const [activeGroup, setActiveGroup] = useState('');
  const [classSearch, setClassSearch] = useState('');
  const [selectedBeaconIds, setSelectedBeaconIds] = useState([]);
  const [duration, setDuration] = useState('manual');
  const [starting, setStarting] = useState(false);
  const [isOnline, setIsOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
  const [forceOffline, setForceOffline] = useState(false);
  const [offlineBleSession, setOfflineBleSession] = useState(null);
  const [offloadingBle, setOffloadingBle] = useState(false);
  const [cachedTicket, setCachedTicket] = useState(() => readSwrCache(FACULTY_TICKET_CACHE_KEY, { maxAgeMs: 86400000 })?.data || null);
  const [loading, setLoading] = useState(() => !cachedBootstrap);
  const [overrideTarget, setOverrideTarget] = useState(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const checkHealth = useCallback(async () => {
    const result = await probeServerHealth(apiUrl, 2500);
    setIsOnline(result.online);
    return result.online;
  }, [apiUrl]);

  useEffect(() => {
    void checkHealth();
    const timer = window.setInterval(() => {
      if (!document.hidden) void checkHealth();
    }, 15000);
    const onOnline = () => void checkHealth();
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [checkHealth]);

  const reloadInFlightRef = useRef(false);
  const reload = useCallback(async ({ signal, skipIfInFlight = false } = {}) => {
    if (skipIfInFlight && reloadInFlightRef.current) return;
    reloadInFlightRef.current = true;
    if (!skipIfInFlight && mountedRef.current) {
      setLoading(true);
    }
    try {
      const reqOpts = {
        signal,
        timeoutMs: STATUS_POLL_TIMEOUT_MS,
        retryOnTransient: true,
        suppressNetworkErrorBanner: true,
      };
      const endpoints = [
        { key: 'courses', label: 'courses', path: '/courses' },
        { key: 'beacons', label: 'classrooms', path: '/beacons?scope=CLASS' },
        { key: 'sessions', label: 'active sessions', path: '/sessions?scope=CLASS' },
        { key: 'classGroups', label: 'class sections', path: '/directory/class-groups' },
      ];
      const settled = await Promise.allSettled(
        endpoints.map((endpoint) => requestJson(apiUrl, endpoint.path, reqOpts)),
      );
      if (signal?.aborted || !mountedRef.current) return;
      let succeededCount = 0;
      const endpointFailures = [];
      const nextData = {};
      settled.forEach((outcome, index) => {
        const endpoint = endpoints[index];
        if (outcome.status === 'fulfilled') {
          succeededCount += 1;
          nextData[endpoint.key] = Array.isArray(outcome.value) ? outcome.value : [];
        } else {
          const reason = outcome.reason;
          if (reason?.name === 'AbortError' && signal?.aborted) {
            throw reason;
          }
          endpointFailures.push(`${endpoint.label}: ${extractErrorMessage(reason, 'Request failed.')}`);
        }
      });

      if ('courses' in nextData) {
        const courseList = nextData.courses;
        setCourses(courseList);
        setCached('att_v2_fac_courses', courseList);
        setActiveCourse((current) => current && courseList.some((course) => course.id === current) ? current : '');
      }
      if ('beacons' in nextData) {
        const beaconList = nextData.beacons;
        setBeacons(beaconList);
        setCached('att_v2_fac_beacons', beaconList);
        setSelectedBeaconIds((current) => {
          const activeIds = beaconList.filter((beacon) => beacon.is_active && beacon.is_provisioned).map((beacon) => beacon.id);
          const retained = current.filter((id) => activeIds.includes(id));
          return retained.length ? retained : activeIds.slice(0, 1);
        });
      }
      if ('sessions' in nextData) {
        const liveSessions = nextData.sessions;
        setSessions(liveSessions);
        setCached('att_v2_fac_sessions', liveSessions);
      }
      if ('classGroups' in nextData) {
        const groupList = nextData.classGroups;
        setClassGroups(groupList);
        setCached('att_v2_fac_groups', groupList);
        setActiveGroup((current) => current && groupList.some((group) => classGroupKey(group) === current)
          ? current
          : groupList[0] ? classGroupKey(groupList[0]) : '');
      }
      if (succeededCount > 0) {
        const existingCache = queryClient.getQueryData(facultyBootstrapQueryKey) || {};
        queryClient.setQueryData(facultyBootstrapQueryKey, {
          ...existingCache,
          ...nextData,
        });
      }
      if (endpointFailures.length > 0) {
        setError(`Could not load ${endpointFailures.join(' · ')}`);
      } else {
        setError('');
      }
    } finally {
      reloadInFlightRef.current = false;
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [apiUrl, facultyBootstrapQueryKey, queryClient]);
  useEffect(() => {
    let active = true;
    let activeController = null;
    const poll = (skipIfInFlight) => {
      if (!active || (skipIfInFlight && reloadInFlightRef.current)) return;
      const controller = new AbortController();
      activeController = controller;
      void reload({ signal: controller.signal, skipIfInFlight })
        .catch((loadError) => {
          if (!active || controller.signal.aborted || loadError?.name === 'AbortError') return;
          setError(extractErrorMessage(loadError));
        })
        .finally(() => {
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
  }, [reload]);

  const syncNearbyBeaconClockBestEffort = useCallback(async (roomNames = []) => {
    try {
      const scanResult = await scanClassroomBeacons({ durationMs: 1800 });
      const candidates = scanResult?.beacons || [];
      const epochSec = Math.floor(Date.now() / 1000);
      const targets = candidates.filter((beacon) => {
        if (!beacon || beacon.simulated) return false;
        if (!roomNames.length) return beacon.timeSynced === false;
        return beacon.timeSynced === false || roomNames.some((name) => name && beacon.room_id?.toLowerCase() === name.toLowerCase());
      });
      await Promise.allSettled(
        targets.map((beacon) => syncBeaconClock({ deviceAddress: beacon.deviceAddress, epochSec })),
      );
    } catch {
      // Background clock sync is best-effort during online start
    }
  }, []);

  const executeOfflineBleStart = useCallback(async (selectedRoomName, resolvedCourseCode, resolvedSection) => {
    const ticket = cachedTicket || readSwrCache(FACULTY_TICKET_CACHE_KEY, { maxAgeMs: 86400000 })?.data;
    if (!ticket?.faculty_hmac_ticket || Number(ticket.expires_at) <= Math.floor(Date.now() / 1000)) {
      throw new Error('Offline BLE mode requires an unexpired cached faculty ticket. Connect once to refresh your ticket.');
    }
    setCachedTicket(ticket);
    const scanResult = await scanClassroomBeacons({ durationMs: 2500 });
    const nearby = scanResult?.beacons || [];
    const targetBeacon = nearby.find((beacon) => (
      selectedRoomName && beacon.room_id?.toLowerCase() === selectedRoomName.toLowerCase()
    )) || nearby[0];
    if (!targetBeacon) {
      throw new Error('No nearby ESP32 classroom beacon was detected over Bluetooth.');
    }
    if (isRealRssi(targetBeacon.rssi) && targetBeacon.rssi < -68) {
      throw new Error(`Beacon signal is too weak (${targetBeacon.rssi} dBm). Move closer to ${targetBeacon.room_id}.`);
    }
    const facultyId = String(user?.user_id || ticket.faculty_id || '').toUpperCase();
    const sessionId = makeOfflineSessionHex();
    await startClassroomSession({
      deviceAddress: targetBeacon.deviceAddress,
      sessionId,
      facultyId,
      courseCode: resolvedCourseCode,
      expiresAt: Number(ticket.expires_at),
      facultyTicket: ticket.faculty_hmac_ticket,
      minRssi: -68,
    });
    const nextBleSession = {
      sessionId,
      roomId: targetBeacon.room_id || selectedRoomName || 'Classroom',
      courseCode: resolvedCourseCode,
      section: resolvedSection,
      startedAt: Date.now(),
      deviceAddress: targetBeacon.deviceAddress,
      simulated: Boolean(targetBeacon.simulated),
      state: 'ACTIVE',
      rssi: targetBeacon.rssi,
    };
    setOfflineBleSession(nextBleSession);
    setMessage(`Offline BLE attendance started on ${nextBleSession.roomId} (ACTIVE).`);
    return nextBleSession;
  }, [cachedTicket, user?.user_id]);

  const offloadOfflineBleSession = async () => {
    if (!offlineBleSession || offloadingBle) return;
    const ticket = cachedTicket || readSwrCache(FACULTY_TICKET_CACHE_KEY, { maxAgeMs: 86400000 })?.data;
    if (!ticket?.faculty_hmac_ticket) {
      setError('The cached faculty ticket is missing; the beacon dump has not been acknowledged.');
      return;
    }
    setOffloadingBle(true);
    setError('');
    try {
      const facultyId = String(user?.user_id || ticket.faculty_id || '').toUpperCase();
      const dump = await endAndDumpClassroomSession({
        deviceAddress: offlineBleSession.deviceAddress,
        sessionId: offlineBleSession.sessionId,
        facultyId,
        expiresAt: Number(ticket.expires_at),
        facultyTicket: ticket.faculty_hmac_ticket,
        minRssi: -68,
      });
      const batch = {
        session_id: offlineBleSession.sessionId,
        room_id: offlineBleSession.roomId,
        course_code: offlineBleSession.courseCode,
        section: offlineBleSession.section,
        started_at: new Date(offlineBleSession.startedAt).toISOString(),
        ended_at: new Date().toISOString(),
        records: dump.records || [],
        raw_payload: dump.rawPayload || '',
        simulated: Boolean(dump.simulated),
      };
      if (dump.simulated) {
        localStorage.setItem(
          `classroom_ble_simulator_dump_${offlineBleSession.sessionId}`,
          JSON.stringify(batch),
        );
        setMessage(`Browser simulator offloaded ${dump.count} sample records locally.`);
      } else {
        await enqueueOfflineMutation({
          url: `${apiUrl}/api/classroom-attendance/sync-batch`,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(batch),
        });
        if (navigator.onLine !== false) await replayOfflineQueue();
        const remaining = await getOfflineQueueCount();
        setMessage(remaining
          ? `Offloaded ${dump.count} records. Saved for automatic sync (${remaining} queued).`
          : `Offloaded ${dump.count} records and synchronized them.`);
      }
      setOfflineBleSession(null);
    } catch (dumpError) {
      setError(extractErrorMessage(dumpError, 'Could not offload attendance from the classroom beacon.'));
    } finally {
      setOffloadingBle(false);
    }
  };

  const run = async (action, success) => {
    setError('');
    try {
      const result = await action();
      setMessage(typeof success === 'function' ? success(result) : success);
      await reload();
    }
    catch (actionError) { setError(extractErrorMessage(actionError)); }
  };
  const createCourse = (event) => {
    event.preventDefault();
    return run(() => requestJson(apiUrl, '/courses', { method: 'POST', body: JSON.stringify(courseForm) }), 'Course created.');
  };
  const start = async (event) => {
    event.preventDefault();
    if (starting) return;
    setStarting(true);
    setError('');
    setMessage('');
    const selectedGroup = classGroups.find((group) => classGroupKey(group) === activeGroup);
    const selectedCourseObj = courses.find((course) => course.id === activeCourse);
    const resolvedCourseCode = String(selectedCourseObj?.code || selectedGroup?.department || 'CLASS').trim();
    const resolvedSection = String(selectedGroup?.division || '').replace(/^division\s+/i, '').trim();
    const selectedBeaconNames = beacons
      .filter((beacon) => selectedBeaconIds.includes(beacon.id))
      .map((beacon) => beacon.name);
    const primaryRoomName = selectedBeaconNames[0] || '';

    try {
      const reachable = forceOffline ? false : await checkHealth();
      if (reachable && !forceOffline) {
        try {
          await requestJson(apiUrl, '/sessions', {
            method: 'POST',
            retryOnTransient: true,
            timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
            body: JSON.stringify({
              scope: 'CLASS',
              course_id: activeCourse || null,
              department: selectedGroup?.department,
              year: selectedGroup?.year,
              division: selectedGroup?.division,
              beacon_id: selectedBeaconIds[0],
              beacon_ids: selectedBeaconIds,
              duration_minutes: duration === 'manual' ? null : Number(duration)
            })
          });
          setMessage('Class session started for the selected division.');
          void syncNearbyBeaconClockBestEffort(selectedBeaconNames);
          await reload();
          return;
        } catch (onlineError) {
          if (!isTransientRequestError(onlineError) && onlineError?.code !== 'NETWORK_BLOCKED' && onlineError?.code !== 'TIMEOUT') {
            throw onlineError;
          }
          setIsOnline(false);
        }
      }
      await executeOfflineBleStart(primaryRoomName, resolvedCourseCode, resolvedSection);
    } catch (startError) {
      setError(extractErrorMessage(startError, 'Could not start attendance session.'));
    } finally {
      setStarting(false);
    }
  };
  const close = async (session) => {
    setError('');
    const prevSessions = sessions;
    setSessions((current) => applyOptimisticSessionClose(current, session.id));
    queryClient.setQueryData(facultyBootstrapQueryKey, (old) => (
      old ? { ...old, sessions: applyOptimisticSessionClose(old.sessions, session.id) } : old
    ));
    try {
      const result = await requestJson(apiUrl, `/sessions/${encodeURIComponent(session.id)}/close`, { method: 'POST' });
      setMessage(result.report_queued
        ? 'Session closed. Downloading the attendance report; an email copy is also queued.'
        : 'Session closed. Downloading the attendance report.');
      try {
        await downloadPdf(
          apiUrl,
          `/reports/session/${encodeURIComponent(session.id)}.pdf`,
          `${localDateString()}-${(session.class_group || session.course_code || 'class').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-attendance.pdf`
        );
      } catch (downloadError) {
        setError(`Session closed, but its PDF could not be downloaded: ${extractErrorMessage(downloadError)}`);
      }
      await reload().catch((loadError) => setError(`Session closed, but the live roster could not refresh: ${extractErrorMessage(loadError)}`));
    } catch (closeError) {
      setSessions(prevSessions);
      queryClient.setQueryData(facultyBootstrapQueryKey, (old) => (old ? { ...old, sessions: prevSessions } : old));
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
    queryClient.setQueryData(facultyBootstrapQueryKey, (old) => (
      old ? { ...old, sessions: applyOptimisticOverride(old.sessions, session.id, item.student_id, nextStatus) } : old
    ));
    setError('');
    try {
      await requestJson(apiUrl, `/sessions/${encodeURIComponent(session.id)}/override`, {
        method: 'POST',
        body: JSON.stringify({ student_id: item.student_id, status: nextStatus, reason }),
      });
      setMessage('Attendance override recorded.');
      void reload().catch(() => {});
    } catch (overrideError) {
      setSessions(prevSessions);
      queryClient.setQueryData(facultyBootstrapQueryKey, (old) => (old ? { ...old, sessions: prevSessions } : old));
      setError(extractErrorMessage(overrideError));
    }
  };
  const activeBeacons = beacons.filter((beacon) => beacon.is_active && beacon.is_provisioned);
  const matchingClassGroups = classGroups.filter((group) => (
    classGroupLabel(group).toLowerCase().includes(classSearch.trim().toLowerCase())
  ));
  const selectedCourse = courses.find((course) => course.id === activeCourse);
  const selectedClassGroup = classGroups.find((group) => classGroupKey(group) === activeGroup);
  const derivedCourseCode = String(selectedCourse?.code || selectedClassGroup?.department || '').trim();
  const derivedSection = String(selectedClassGroup?.division || '').replace(/^division\s+/i, '').trim();
  useEffect(() => {
    onSelectionChange?.({
      courseCode: derivedCourseCode,
      section: derivedSection,
      courses,
      sections: classGroups.map((group) => group.division),
      liveSessions: sessions,
    });
  }, [classGroups, courses, derivedCourseCode, derivedSection, onSelectionChange, sessions]);
  const selectedClassIsHidden = selectedClassGroup
    && !matchingClassGroups.some((group) => classGroupKey(group) === activeGroup);
  const effectiveOnline = isOnline && !forceOffline;
  const [ticketCheckTs] = useState(() => Math.floor(Date.now() / 1000));
  const ticketReady = Boolean(cachedTicket?.faculty_hmac_ticket && Number(cachedTicket.expires_at) > ticketCheckTs);
  return (
    <AttendanceShell title="Faculty attendance" tabs={[
      { id: 'session', label: 'Class Sessions' },
      { id: 'courses', label: 'Subject Labels' },
      { id: 'reports', label: 'Reports' }
    ]} tab={tab} setTab={setTab} error={error} message={message} setMessage={setMessage} onRetry={() => {
      setError('');
      return reload().catch((loadError) => setError(extractErrorMessage(loadError)));
    }}>
      {tab === 'courses' && <section className="av-panel">
        <h2>Subject labels</h2>
        <p className="av-subtitle">Optional labels are shared within your college. Class rosters come from student profile divisions.</p>
        <form className="av-form-grid" onSubmit={createCourse}>
          <label>Course code<input required value={courseForm.code} onChange={(event) => setCourseForm({ ...courseForm, code: event.target.value })} /></label>
          <label>Course title<input required value={courseForm.title} onChange={(event) => setCourseForm({ ...courseForm, title: event.target.value })} /></label>
          <button className="av-primary">Create course</button>
        </form>
        <div className="av-list">
          {courses.map((course) => <div className="av-list-row" key={course.id}><strong>{course.code}</strong><span>{course.title}</span></div>)}
          {loading && !courses.length && <ListRowSkeleton count={3} />}
          {!loading && !courses.length && (
            <p className="av-empty">No courses assigned to your faculty account yet. Ask Dean/Admin to assign a course and room.</p>
          )}
        </div>
      </section>}
      {tab === 'session' && (
        loading && !sessions.length && !courses.length && !beacons.length && !classGroups.length ? (
          <section className="av-panel"><ListRowSkeleton count={3} /></section>
        ) : sessions.length ? (
          <section className="av-live-container">
            <div className="av-live-session-stage">
              <p className="av-sr-live-hint">Attendance is live</p>
              <SessionCards apiUrl={apiUrl} sessions={sessions} onClose={close} onOverride={override} />
            </div>
          </section>
        ) : offlineBleSession ? (
          <section className="av-panel">
            <div className="av-row-between">
              <div>
                <h2>Offline BLE Session · {offlineBleSession.roomId}</h2>
                <p className="av-subtitle">{offlineBleSession.courseCode}{offlineBleSession.section ? ` · Section ${offlineBleSession.section}` : ''} · {formatBeaconRssi(offlineBleSession.rssi)}</p>
              </div>
              <StatusPill tone="success">ACTIVE</StatusPill>
            </div>
            <p className="av-subtitle">Students can check in directly over Bluetooth without campus internet. Tap below at class end to offload and sync records.</p>
            <Button type="button" variant="danger" onClick={offloadOfflineBleSession} disabled={offloadingBle}>
              {offloadingBle ? 'Offloading from beacon…' : 'End & Offload from Beacon'}
            </Button>
          </section>
        ) : (
          <form className="av-start-form" onSubmit={start} noValidate>
            <div className="av-row-between" style={{ marginBottom: 12 }}>
              <StatusPill tone={effectiveOnline ? 'success' : 'warning'}>
                {effectiveOnline
                  ? 'Online Mode'
                  : (ticketReady ? 'Offline BLE Mode · Cached Ticket Ready' : 'Offline BLE Mode · Ticket Unavailable')}
              </StatusPill>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={forceOffline}
                  onChange={(event) => setForceOffline(event.target.checked)}
                />
                Force Offline BLE Mode
              </label>
            </div>
            {/* ── Step 1 · Where is the class? ── */}
            <div className="av-setup-step">
              <span className="av-step-num">1</span>
              <span className="av-step-label">Where is the class?</span>
            </div>
            {activeBeacons.length ? (
              <div className="av-room-list" role="group" aria-label="Choose one or more classroom beacons">
                {activeBeacons.map((beacon) => {
                  const sel = selectedBeaconIds.includes(beacon.id);
                  return (
                    <button
                      type="button"
                      key={beacon.id}
                      className={`av-room-card${sel ? ' is-selected' : ''}`}
                      aria-pressed={sel}
                      onClick={() => setSelectedBeaconIds((current) => current.includes(beacon.id)
                        ? current.filter((id) => id !== beacon.id)
                        : [...current, beacon.id])}
                    >
                      <span className="av-room-radio" aria-hidden="true">
                        <span className="av-room-radio-icon"><Icon name="attendance" size={15} /></span>
                      </span>
                      <span className="av-room-info">
                        <strong>{beacon.name}</strong>
                        <small>Classroom beacon · provisioned</small>
                      </span>
                      {sel && (
                        <span className="av-room-check" aria-hidden="true">
                          <Icon name="check" size={14} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="av-empty av-room-empty">
                {beacons.length
                  ? 'Beacons are registered but none are active and provisioned yet.'
                  : 'No classroom beacons registered. A Dean or Beacon Manager needs to add one.'}
              </p>
            )}

            {/* ── Step 2 · Which students? ── */}
            <div className="av-setup-step">
              <span className="av-step-num">2</span>
              <span className="av-step-label">Which students?</span>
            </div>

            {/* search input */}
            <div className="av-division-search-wrap">
              <Icon name="search" size={16} className="av-division-search-icon" />
              <input
                className="av-division-search"
                type="search"
                value={classSearch}
                onChange={(event) => setClassSearch(event.target.value)}
                placeholder="Search department, year, or division…"
                aria-label="Search classes by department, year, or division"
              />
            </div>

            {/* chip grid */}
            {matchingClassGroups.length > 0 ? (
              <div className="av-division-chips" role="group" aria-label="Quick division selector">
                {selectedClassIsHidden && (
                  <span
                    className="av-division-chip is-active inline-flex items-center"
                    aria-label={`Selected class ${classGroupLabel(selectedClassGroup)}`}
                  >
                    {classGroupLabel(selectedClassGroup)}
                  </span>
                )}
                {matchingClassGroups.map((group) => {
                  const key = classGroupKey(group);
                  const active = activeGroup === key;
                  return (
                    <button
                      type="button"
                      key={key}
                      aria-pressed={active}
                      className={`av-division-chip${active ? ' is-active' : ''}`}
                      onClick={() => setActiveGroup(key)}
                    >
                      {group.department}-{group.division}
                    </button>
                  );
                })}
              </div>
            ) : classSearch ? (
              <p className="av-empty" style={{ marginTop: 8 }}>No classes match &ldquo;{classSearch}&rdquo;.</p>
            ) : null}

            {/* visible styled native select preserved for accessibility & Playwright */}
            <label className="av-meta-label av-division-select-wrap">
              <span>Class or division</span>
              <select
                required
                aria-label="Class or division"
                value={activeGroup}
                onChange={(event) => setActiveGroup(event.target.value)}
                className="av-division-select"
              >
                <option value="">Choose a class or division</option>
                {selectedClassIsHidden && (
                  <option value={activeGroup}>Selected: {classGroupLabel(selectedClassGroup)}</option>
                )}
                {matchingClassGroups.map((group) => {
                  const key = classGroupKey(group);
                  return <option key={key} value={key}>{classGroupLabel(group)}</option>;
                })}
              </select>
            </label>

            {/* roster summary pill */}
            {selectedClassGroup && (
              <div className="av-roster-summary">
                <span className="av-roster-count av-tabular">{selectedClassGroup.student_count}</span>
                <span>
                  students in <strong>{selectedClassGroup.department}-{selectedClassGroup.division}</strong>
                  {selectedBeaconIds.length > 0 && (
                    <> · <span className="av-roster-ready">Room ready</span></>
                  )}
                </span>
              </div>
            )}

            {!classGroups.length && (
              <p className="av-empty" style={{ marginTop: 8 }}>
                Assign department, year, and division to student profiles in Student Onboarding before starting attendance.
              </p>
            )}

            {!loading && !courses.length && (
              <p className="av-empty" style={{ marginTop: 8 }}>
                No courses assigned to your faculty account yet. Ask Dean/Admin to assign a course and room.
              </p>
            )}

            {/* subject & window in a compact row */}
            <div className="av-start-meta-row">
              <label className="av-meta-label">
                <span>Subject</span>
                <select value={activeCourse} onChange={(event) => setActiveCourse(event.target.value)}>
                  <option value="">None</option>
                  {courses.map((course) => <option key={course.id} value={course.id}>{course.code} · {course.title}</option>)}
                </select>
              </label>
              <label className="av-meta-label">
                <span>Window</span>
                <select value={duration} onChange={(event) => setDuration(event.target.value)}>
                  <option value="2">2 min</option>
                  <option value="3">3 min</option>
                  <option value="5">5 min</option>
                  <option value="manual">Manual stop</option>
                </select>
              </label>
            </div>

            {/* ── Bottom action dock ── */}
            <div className="av-start-dock">
              <Button
                className="av-start-button"
                type="submit"
                disabled={starting || !activeGroup || (!selectedBeaconIds.length && effectiveOnline)}
              >
                <Icon name="attendance" size={18} /> {starting ? 'Starting…' : 'Start attendance'}
              </Button>
              <p className="av-start-hint">Students nearby will be able to mark themselves present.</p>
            </div>
          </form>
        )
      )}
      {tab === 'reports' && <DailyReportsPanel apiUrl={apiUrl} scope="CLASS" />}
      <OverrideReasonDrawer
        target={overrideTarget}
        onClose={() => setOverrideTarget(null)}
        onSubmit={submitOverride}
      />
    </AttendanceShell>
  );
}
