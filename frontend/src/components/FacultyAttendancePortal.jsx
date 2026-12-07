import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { swrApiGet } from '../api';
import { enqueueOfflineMutation, getOfflineQueueCount, replayOfflineQueue } from '../utils/offlineQueue';
import { readSwrCache } from '../utils/swrCache';
import {
  endAndDumpClassroomSession,
  mergeRetainedBeacons,
  scanClassroomBeacons,
  startClassroomSession,
} from '../utils/classroomBle';
import { Button, Card, ProgressBar, StatusPill } from './ui/DesignSystem';

const TICKET_CACHE_KEY = 'classroom_ble_faculty_ticket_v1';
const HISTORY_CACHE_KEY = 'classroom_ble_faculty_sessions_v1';

function makeSessionId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function formatElapsed(startedAt, now) {
  if (!startedAt) return '00:00';
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export default function FacultyAttendancePortal({
  user,
  apiUrl,
  adminView = false,
  suggestedCourseCode = '',
  suggestedSection = '',
}) {
  const [beacons, setBeacons] = useState([]);
  const beaconsRef = useRef([]);
  const [ticket, setTicket] = useState(() => readSwrCache(TICKET_CACHE_KEY, { maxAgeMs: 86400000 })?.data || null);
  const [sessions, setSessions] = useState(() => readSwrCache(HISTORY_CACHE_KEY)?.data?.sessions || []);
  const [selectedBeacon, setSelectedBeacon] = useState(null);
  const [courseCode, setCourseCode] = useState('');
  const [section, setSection] = useState('');
  const courseCodeEditedRef = useRef(false);
  const sectionEditedRef = useRef(false);
  const prevSuggestedCourseRef = useRef('');
  const prevSuggestedSectionRef = useRef('');
  const [activeSession, setActiveSession] = useState(null);
  const [loading, setLoading] = useState('');
  const loadingRef = useRef('');
  const scanInFlightRef = useRef(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(Date.now());
  const minRssi = -68;

  useEffect(() => {
    const next = String(suggestedCourseCode || '').trim();
    const prev = prevSuggestedCourseRef.current;
    prevSuggestedCourseRef.current = next;
    if (!next || next === prev) return;
    if (!prev && courseCodeEditedRef.current) return;
    courseCodeEditedRef.current = false;
    setCourseCode(next);
  }, [suggestedCourseCode]);

  useEffect(() => {
    const next = String(suggestedSection || '').trim();
    const prev = prevSuggestedSectionRef.current;
    prevSuggestedSectionRef.current = next;
    if (!next || next === prev) return;
    if (!prev && sectionEditedRef.current) return;
    sectionEditedRef.current = false;
    setSection(next);
  }, [suggestedSection]);

  const facultyId = String(user?.user_id || ticket?.faculty_id || '').toUpperCase();
  const assignedCourses = useMemo(
    () => Array.isArray(ticket?.assigned_courses) ? ticket.assigned_courses : [],
    [ticket],
  );

  const loadTicket = useCallback(async () => {
    const cached = readSwrCache(TICKET_CACHE_KEY, { maxAgeMs: 86400000 });
    try {
      await swrApiGet(`${apiUrl}/api/faculty/beacon-ticket`, {
        cacheKey: TICKET_CACHE_KEY,
        maxAgeMs: 86400000,
        onData: (data) => setTicket(data),
      });
    } catch (requestError) {
      if (!cached?.data) setError(`Faculty ticket is not available yet: ${requestError.message}`);
      else setNotice('Using the cached faculty ticket. Refresh it before it expires.');
    }
  }, [apiUrl]);

  const loadHistory = useCallback(async () => {
    const cached = readSwrCache(HISTORY_CACHE_KEY, { maxAgeMs: 60000 });
    try {
      await swrApiGet(`${apiUrl}/api/faculty/classroom-sessions`, {
        cacheKey: HISTORY_CACHE_KEY,
        maxAgeMs: 60000,
        onData: (data) => setSessions(data.sessions || []),
      });
    } catch (requestError) {
      if (!cached?.data) setError((current) => current || `Session history could not be refreshed: ${requestError.message}`);
    }
  }, [apiUrl]);

  useEffect(() => {
    void loadTicket();
    void loadHistory();
  }, [loadHistory, loadTicket]);

  useEffect(() => {
    if (!activeSession) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeSession]);

  useEffect(() => {
    loadingRef.current = loading;
  }, [loading]);

  const refreshBeacons = useCallback(async (silent = false) => {
    if (scanInFlightRef.current) return;
    scanInFlightRef.current = true;
    if (!silent) {
      setError('');
      setNotice('');
      setLoading('scan');
    }
    try {
      const result = await scanClassroomBeacons({ durationMs: 2500 });
      const mergedBeacons = mergeRetainedBeacons(beaconsRef.current, result.beacons || [], Date.now());
      beaconsRef.current = mergedBeacons;
      setBeacons(mergedBeacons);
      setSelectedBeacon((current) => mergedBeacons.find((beacon) => beacon.deviceAddress === current?.deviceAddress) || mergedBeacons[0] || null);
      if (mergedBeacons.length > 0) {
        setNotice((current) => (current === 'No classroom beacons found nearby.' ? '' : current));
        if (mergedBeacons.some((beacon) => beacon.rssi >= minRssi)) {
          setError((current) => (/No classroom beacons found|-127\s*dBm|Beacon signal is too weak/i.test(current) ? '' : current));
        }
      } else if (!silent) {
        setNotice('No classroom beacons found nearby.');
      }
    } catch (scanError) {
      if (!silent) setError(scanError.message || 'Classroom beacon scan failed.');
    } finally {
      scanInFlightRef.current = false;
      if (!silent) setLoading('');
    }
  }, [minRssi]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!loadingRef.current) void refreshBeacons(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [refreshBeacons]);

  const beginSession = async () => {
    if (!selectedBeacon || selectedBeacon.rssi < minRssi) return;
    if (!ticket?.faculty_hmac_ticket || Number(ticket.expires_at) <= Math.floor(Date.now() / 1000)) {
      setError('A current cached faculty ticket is required to start attendance.');
      return;
    }
    if (!courseCode.trim()) {
      setError('Enter the course code before starting attendance.');
      return;
    }
    setLoading('start');
    setError('');
    try {
      const sessionId = makeSessionId();
      await startClassroomSession({
        deviceAddress: selectedBeacon.deviceAddress,
        sessionId,
        facultyId,
        courseCode: courseCode.trim(),
        expiresAt: Number(ticket.expires_at),
        facultyTicket: ticket.faculty_hmac_ticket,
        minRssi,
      });
      setActiveSession({
        sessionId,
        roomId: selectedBeacon.room_id,
        courseCode: courseCode.trim(),
        section: section.trim(),
        startedAt: Date.now(),
        deviceAddress: selectedBeacon.deviceAddress,
        simulated: Boolean(selectedBeacon.simulated),
      });
      setNotice(`Attendance started in ${selectedBeacon.room_id}.`);
    } catch (startError) {
      setError(startError.message || 'The beacon did not start attendance.');
    } finally {
      setLoading('');
    }
  };

  const endSession = async () => {
    if (!activeSession || !selectedBeacon || selectedBeacon.rssi < minRssi) {
      setError('Reconnect to the classroom beacon with a signal of at least -68 dBm to offload.');
      return;
    }
    if (!ticket?.faculty_hmac_ticket) {
      setError('The cached faculty ticket is missing; the beacon dump has not been acknowledged.');
      return;
    }
    setLoading('dump');
    setError('');
    setNotice('');
    try {
      const dump = await endAndDumpClassroomSession({
        deviceAddress: activeSession.deviceAddress,
        sessionId: activeSession.sessionId,
        facultyId,
        expiresAt: Number(ticket.expires_at),
        facultyTicket: ticket.faculty_hmac_ticket,
        minRssi,
      });
      const batch = {
          session_id: activeSession.sessionId,
          room_id: activeSession.roomId,
          course_code: activeSession.courseCode,
          section: activeSession.section,
          started_at: new Date(activeSession.startedAt).toISOString(),
          ended_at: new Date().toISOString(),
          records: dump.records || [],
          raw_payload: dump.rawPayload || '',
          simulated: Boolean(dump.simulated),
        };
      if (dump.simulated) {
        localStorage.setItem(
          `classroom_ble_simulator_dump_${activeSession.sessionId}`,
          JSON.stringify(batch),
        );
        setNotice(`Browser simulator offloaded ${dump.count} sample records locally. Simulated records are not sent as verified attendance.`);
      } else {
        await enqueueOfflineMutation({
          url: `${apiUrl}/api/classroom-attendance/sync-batch`,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(batch),
        });
        if (navigator.onLine !== false) await replayOfflineQueue();
        const remaining = await getOfflineQueueCount();
        setNotice(remaining
          ? `Offloaded ${dump.count} records. Saved for automatic sync (${remaining} queued).`
          : `Offloaded ${dump.count} records and synchronized them.`);
      }
      setActiveSession(null);
      setSelectedBeacon(null);
      await loadHistory();
      await refreshBeacons(true);
    } catch (dumpError) {
      setError(dumpError.message || 'The beacon dump could not be safely saved.');
    } finally {
      setLoading('');
    }
  };

  const nearestBeacon = selectedBeacon || beacons[0] || null;
  const ticketValid = ticket?.faculty_hmac_ticket && Number(ticket.expires_at) > Math.floor(Date.now() / 1000);

  return (
    <div className="ptm-page-wrap pb-28">
      <Card className="ptm-card">
        <div className="ptm-section-title">{adminView ? 'Academics / Classroom BLE' : 'Classroom BLE Attendance'}</div>
        <p className="ptm-list-sub">Start sessions and offload beacon records without classroom Internet access.</p>
        <div className="ptm-list-row">
          <div className="ptm-list-main">
            <div className="ptm-list-title">Offline faculty ticket</div>
            <div className="ptm-list-sub">
              {ticketValid
                ? `Valid until ${new Date(Number(ticket.expires_at) * 1000).toLocaleString()}`
                : 'No unexpired ticket cached'}
            </div>
          </div>
          <Button type="button" variant="secondary" onClick={loadTicket} disabled={loading !== ''}>Refresh ticket</Button>
        </div>
        {error && <div className="ptm-alert-error" role="alert">{error}</div>}
        {notice && <div className="ptm-alert-success" role="status">{notice}</div>}

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'end', margin: '18px 0' }}>
          <label className="v-field">
            <span className="v-field__label">Course code</span>
            <input
              className="v-input"
              list="classroom-courses"
              value={courseCode}
              onChange={(event) => {
                courseCodeEditedRef.current = true;
                setCourseCode(event.target.value);
              }}
            />
            <datalist id="classroom-courses">
              {assignedCourses.map((course) => <option key={course.course_code || course.code} value={course.course_code || course.code}>{course.title || course.name}</option>)}
            </datalist>
          </label>
          <label className="v-field">
            <span className="v-field__label">Section</span>
            <input
              className="v-input"
              value={section}
              onChange={(event) => {
                sectionEditedRef.current = true;
                setSection(event.target.value);
              }}
            />
          </label>
          <Button type="button" variant="secondary" onClick={() => refreshBeacons()} disabled={loading !== ''}>
            {loading === 'scan' ? 'Scanning…' : 'Scan classroom beacons'}
          </Button>
        </div>

        {beacons.length > 0 && (
          <div className="ptm-list">
            {beacons.map((beacon) => {
              const isSelected = selectedBeacon?.deviceAddress === beacon.deviceAddress;
              const proximity = Math.max(0, Math.min(100, Math.round(((beacon.rssi + 100) / 40) * 100)));
              return (
                <button
                  type="button"
                  className="ptm-list-row"
                  key={beacon.deviceAddress}
                  onClick={() => setSelectedBeacon(beacon)}
                  aria-pressed={isSelected}
                  style={{ textAlign: 'left', width: '100%', border: 0, background: isSelected ? '#eef4ff' : 'transparent' }}
                >
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">{beacon.room_id} · {beacon.state}</div>
                    <div className="ptm-list-sub">{beacon.checkedInCount} checked in · {beacon.rssi} dBm {beacon.simulated ? '· browser simulator' : ''}</div>
                    <ProgressBar value={proximity} label={`${beacon.room_id} BLE signal strength`} />
                  </div>
                  <StatusPill tone={beacon.rssi >= minRssi ? 'success' : 'warning'}>
                    {beacon.rssi >= minRssi ? 'In range' : `Move closer (≥ ${minRssi} dBm)`}
                  </StatusPill>
                </button>
              );
            })}
          </div>
        )}

        {activeSession ? (
          <div className="ptm-card" style={{ marginTop: 16 }}>
            <div className="ptm-section-title">Attendance active · {activeSession.roomId}</div>
            <div className="ptm-list-sub">{activeSession.courseCode} · {formatElapsed(activeSession.startedAt, now)} · {selectedBeacon?.checkedInCount || 0} checked in</div>
            <Button type="button" variant="danger" onClick={endSession} disabled={loading !== ''}>
              {loading === 'dump' ? 'Offloading from beacon…' : 'End & Offload from Beacon'}
            </Button>
          </div>
        ) : (
          <Button type="button" onClick={beginSession} disabled={!ticketValid || !nearestBeacon || nearestBeacon.rssi < minRssi || loading !== ''}>
            {loading === 'start' ? 'Starting…' : 'Start Attendance'}
          </Button>
        )}
      </Card>

      <Card className="ptm-card" style={{ marginTop: 16 }}>
        <div className="ptm-section-title">Synced classroom sessions</div>
        {sessions.length === 0
          ? <p className="ptm-list-sub">No synced BLE sessions yet.</p>
          : <div className="ptm-list">{sessions.map((session) => (
            <div className="ptm-list-row" key={session.session_id}>
              <div className="ptm-list-main">
                <div className="ptm-list-title">{session.course_code} · {session.room_id}</div>
                <div className="ptm-list-sub">{session.started_at} · {session.verified_count}/{session.total_packets} verified · {session.flagged_count} flagged</div>
              </div>
            </div>
          ))}</div>}
      </Card>
    </div>
  );
}
