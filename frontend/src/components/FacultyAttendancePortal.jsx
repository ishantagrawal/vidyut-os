import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { swrApiGet } from '../api';
import { enqueueOfflineMutation, getOfflineQueueCount, replayOfflineQueue } from '../utils/offlineQueue';
import { readSwrCache } from '../utils/swrCache';
import { probeServerHealth } from '../utils/networkHealth';
import {
  endAndDumpClassroomSession,
  formatBeaconRssi,
  hasBluetoothPairSupport,
  hasLiveBleScanSupport,
  isRealRssi,
  mergeRetainedBeacons,
  pairClassroomBeacon,
  scanClassroomBeacons,
  startClassroomSession,
  syncBeaconClock,
} from '../utils/classroomBle';
import { Button, Card, ProgressBar, StatusPill } from './ui/DesignSystem';
import { Input, ShimmerSkeleton } from './ui/primitives';

const TICKET_CACHE_KEY = 'classroom_ble_faculty_ticket_v1';
const HISTORY_CACHE_KEY = 'classroom_ble_faculty_sessions_v1';
const DEFAULT_SECTIONS = ['A', 'B', 'C', 'D'];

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
  suggestedCourses = [],
  suggestedSections = [],
  liveSessions = [],
  externalActiveSession = null,
  onExternalSessionEnd = null,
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
  const [scanAttempted, setScanAttempted] = useState(false);
  const [isOnline, setIsOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
  const [forceOffline, setForceOffline] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const minRssi = -68;

  const effectiveActiveSession = activeSession || externalActiveSession;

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

  const activeLiveCourse = useMemo(
    () => String(liveSessions?.[0]?.course_code || '').trim(),
    [liveSessions],
  );
  const activeLiveSection = useMemo(
    () => String(liveSessions?.[0]?.division || '').replace(/^division\s+/i, '').trim(),
    [liveSessions],
  );

  useEffect(() => {
    const next = String(suggestedCourseCode || activeLiveCourse || '').trim();
    const prev = prevSuggestedCourseRef.current;
    prevSuggestedCourseRef.current = next;
    if (!next || next === prev) return;
    if (!prev && courseCodeEditedRef.current) return;
    courseCodeEditedRef.current = false;
    setCourseCode(next);
  }, [activeLiveCourse, suggestedCourseCode]);

  useEffect(() => {
    const next = String(suggestedSection || activeLiveSection || ticket?.assigned_sections?.[0] || '').trim();
    const prev = prevSuggestedSectionRef.current;
    prevSuggestedSectionRef.current = next;
    if (!next || next === prev) return;
    if (!prev && sectionEditedRef.current) return;
    sectionEditedRef.current = false;
    setSection(next);
  }, [activeLiveSection, suggestedSection, ticket?.assigned_sections]);

  const facultyId = String(user?.user_id || ticket?.faculty_id || '').toUpperCase();
  const courseOptions = useMemo(() => {
    const seen = new Set();
    const items = [];
    const add = (code, title = '') => {
      const normalized = String(code || '').trim();
      if (!normalized) return;
      const key = normalized.toUpperCase();
      if (seen.has(key)) return;
      seen.add(key);
      items.push({ code: normalized, title: String(title || '').trim() });
    };
    for (const course of (Array.isArray(ticket?.assigned_courses) ? ticket.assigned_courses : [])) {
      add(course.course_code || course.code, course.title || course.name);
    }
    for (const course of (Array.isArray(suggestedCourses) ? suggestedCourses : [])) {
      add(course.course_code || course.code, course.title || course.name);
    }
    if (suggestedCourseCode) add(suggestedCourseCode);
    if (activeLiveCourse) add(activeLiveCourse);
    if (ticket?.department) add(ticket.department, 'Department fallback');
    return items;
  }, [activeLiveCourse, suggestedCourseCode, suggestedCourses, ticket?.assigned_courses, ticket?.department]);

  const sectionOptions = useMemo(() => {
    const seen = new Set();
    const items = [];
    const add = (val) => {
      const cleaned = String(val || '').replace(/^division\s+/i, '').trim();
      if (!cleaned) return;
      const key = cleaned.toUpperCase();
      if (seen.has(key)) return;
      seen.add(key);
      items.push(cleaned);
    };
    if (suggestedSection) add(suggestedSection);
    if (activeLiveSection) add(activeLiveSection);
    for (const item of (Array.isArray(ticket?.assigned_sections) ? ticket.assigned_sections : [])) add(item);
    for (const item of (Array.isArray(suggestedSections) ? suggestedSections : [])) add(item);
    for (const item of DEFAULT_SECTIONS) add(item);
    return items;
  }, [activeLiveSection, suggestedSection, suggestedSections, ticket?.assigned_sections]);

  const loadTicket = useCallback(async () => {
    const cached = readSwrCache(TICKET_CACHE_KEY, { maxAgeMs: 86400000 });
    try {
      await swrApiGet(`${apiUrl}/api/faculty/beacon-ticket`, {
        cacheKey: TICKET_CACHE_KEY,
        maxAgeMs: 86400000,
        suppressNetworkErrorBanner: true,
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
        suppressNetworkErrorBanner: true,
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
    if (!effectiveActiveSession) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [effectiveActiveSession]);

  useEffect(() => {
    loadingRef.current = loading;
  }, [loading]);

  const syncUnsyncedBeacons = useCallback((beaconList) => {
    const unsynced = (beaconList || []).filter((beacon) => beacon && beacon.timeSynced === false && !beacon.simulated);
    if (!unsynced.length) return;
    const epochSec = Math.floor(Date.now() / 1000);
    for (const beacon of unsynced) {
      void syncBeaconClock({ deviceAddress: beacon.deviceAddress, epochSec }).catch(() => {});
    }
  }, []);

  const refreshBeacons = useCallback(async (silent = false) => {
    if (scanInFlightRef.current) return;
    scanInFlightRef.current = true;
    if (!silent) {
      setError('');
      setNotice('');
      setLoading('scan');
      setScanAttempted(true);
    }
    try {
      const result = await scanClassroomBeacons({ durationMs: 2500 });
      const pinned = effectiveActiveSession?.deviceAddress ? [effectiveActiveSession.deviceAddress] : [];
      const mergedBeacons = mergeRetainedBeacons(beaconsRef.current, result.beacons || [], Date.now(), undefined, pinned);
      beaconsRef.current = mergedBeacons;
      setBeacons(mergedBeacons);
      setSelectedBeacon((current) => mergedBeacons.find((beacon) => beacon.deviceAddress === current?.deviceAddress) || mergedBeacons[0] || null);
      syncUnsyncedBeacons(result.beacons || []);
      if (mergedBeacons.length > 0) {
        setNotice((current) => (current === 'No classroom beacons found nearby.' ? '' : current));
        if (mergedBeacons.some((beacon) => !isRealRssi(beacon.rssi) || beacon.rssi >= minRssi)) {
          setError((current) => (/No classroom beacons found|Beacon signal is too weak/i.test(current) ? '' : current));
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
  }, [effectiveActiveSession?.deviceAddress, minRssi, syncUnsyncedBeacons]);

  const connectViaBluetoothPicker = async () => {
    setError('');
    setNotice('');
    setLoading('scan');
    try {
      const result = await pairClassroomBeacon();
      const pinned = effectiveActiveSession?.deviceAddress ? [effectiveActiveSession.deviceAddress] : [];
      const mergedBeacons = mergeRetainedBeacons(beaconsRef.current, result.beacons || [], Date.now(), undefined, pinned);
      beaconsRef.current = mergedBeacons;
      setBeacons(mergedBeacons);
      if (result.beacons?.[0]) setSelectedBeacon(result.beacons[0]);
      setNotice(`Connected to ${result.beacons?.[0]?.room_id || 'classroom beacon'} via Bluetooth.`);
    } catch (pairError) {
      setError(pairError.message || 'Bluetooth beacon pairing failed.');
    } finally {
      setLoading('');
    }
  };

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden && !loadingRef.current) void refreshBeacons(true);
    }, 15000);
    return () => window.clearInterval(timer);
  }, [refreshBeacons]);

  const beginSession = async () => {
    const targetBeacon = selectedBeacon || beacons[0] || null;
    if (!targetBeacon) return;
    if (isRealRssi(targetBeacon.rssi) && targetBeacon.rssi < minRssi) {
      setError(`Beacon signal is too weak (${targetBeacon.rssi} dBm). Move closer (≥ ${minRssi} dBm).`);
      return;
    }
    if (!ticket?.faculty_hmac_ticket || Number(ticket.expires_at) <= Math.floor(Date.now() / 1000)) {
      setError('A current cached faculty ticket is required to start attendance.');
      return;
    }
    const resolvedCourse = courseCode.trim() || courseOptions[0]?.code || '';
    if (!resolvedCourse) {
      setError('Enter the course code before starting attendance.');
      return;
    }
    if (!courseCode.trim()) setCourseCode(resolvedCourse);
    setLoading('start');
    setError('');
    try {
      const sessionId = makeSessionId();
      await startClassroomSession({
        deviceAddress: targetBeacon.deviceAddress,
        sessionId,
        facultyId,
        courseCode: resolvedCourse,
        expiresAt: Number(ticket.expires_at),
        facultyTicket: ticket.faculty_hmac_ticket,
        minRssi,
      });
      const updatedBeacons = beaconsRef.current.map((beacon) => (
        beacon.deviceAddress === targetBeacon.deviceAddress
          ? { ...beacon, state: 'ACTIVE', sessionId, checkedInCount: 0, lastSeenAt: Date.now() }
          : beacon
      ));
      beaconsRef.current = updatedBeacons;
      setBeacons(updatedBeacons);
      setSelectedBeacon((current) => (
        current?.deviceAddress === targetBeacon.deviceAddress
          ? { ...current, state: 'ACTIVE', sessionId, checkedInCount: 0 }
          : current
      ));
      setActiveSession({
        sessionId,
        roomId: targetBeacon.room_id,
        courseCode: resolvedCourse,
        section: section.trim(),
        startedAt: Date.now(),
        deviceAddress: targetBeacon.deviceAddress,
        simulated: Boolean(targetBeacon.simulated),
      });
      setNotice(`Attendance started in ${targetBeacon.room_id}.`);
    } catch (startError) {
      setError(startError.message || 'The beacon did not start attendance.');
    } finally {
      setLoading('');
    }
  };

  const endSession = async () => {
    if (!effectiveActiveSession) return;
    const matchedBeacon = beaconsRef.current.find((b) => b.deviceAddress === effectiveActiveSession.deviceAddress) || selectedBeacon;
    if (matchedBeacon && isRealRssi(matchedBeacon.rssi) && matchedBeacon.rssi < minRssi) {
      setError(`Reconnect to the classroom beacon with a signal of at least ${minRssi} dBm to offload.`);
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
        deviceAddress: effectiveActiveSession.deviceAddress,
        sessionId: effectiveActiveSession.sessionId,
        facultyId,
        expiresAt: Number(ticket.expires_at),
        facultyTicket: ticket.faculty_hmac_ticket,
        minRssi,
      });
      const batch = {
        session_id: effectiveActiveSession.sessionId,
        room_id: effectiveActiveSession.roomId,
        course_code: effectiveActiveSession.courseCode,
        section: effectiveActiveSession.section,
        started_at: new Date(effectiveActiveSession.startedAt).toISOString(),
        ended_at: new Date().toISOString(),
        records: dump.records || [],
        raw_payload: dump.rawPayload || '',
        simulated: Boolean(dump.simulated),
      };
      if (dump.simulated) {
        localStorage.setItem(
          `classroom_ble_simulator_dump_${effectiveActiveSession.sessionId}`,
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
      const updatedBeacons = beaconsRef.current.map((beacon) => (
        beacon.deviceAddress === effectiveActiveSession.deviceAddress
          ? { ...beacon, state: 'IDLE', sessionId: '0000000000000000', checkedInCount: 0 }
          : beacon
      ));
      beaconsRef.current = updatedBeacons;
      setBeacons(updatedBeacons);
      setActiveSession(null);
      onExternalSessionEnd?.();
      await loadHistory();
      await refreshBeacons(true);
    } catch (dumpError) {
      setError(dumpError.message || 'The beacon dump could not be safely saved.');
    } finally {
      setLoading('');
    }
  };

  const nearestBeacon = selectedBeacon || beacons[0] || null;
  const [renderTs] = useState(() => Math.floor(Date.now() / 1000));
  const ticketValid = Boolean(ticket?.faculty_hmac_ticket && Number(ticket.expires_at) > renderTs);
  const weakBeacon = Boolean(nearestBeacon && isRealRssi(nearestBeacon.rssi) && nearestBeacon.rssi < minRssi);
  const effectiveOnline = isOnline && !forceOffline;

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18 }}
      className="mx-auto grid w-full max-w-2xl gap-4 px-4 pb-28"
    >
      <Card className="ptm-card rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="ptm-row-between" style={{ alignItems: 'center', marginBottom: 8 }}>
          <div className="ptm-section-title" style={{ marginBottom: 0 }}>
            {adminView ? 'Academics / Classroom BLE' : 'Classroom BLE Attendance'}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <StatusPill tone={effectiveOnline ? 'success' : 'warning'}>
              {effectiveOnline
                ? 'Online Mode'
                : (ticketValid ? 'Offline BLE Mode · Cached Ticket Ready' : 'Offline BLE Mode · Ticket Unavailable')}
            </StatusPill>
          </div>
        </div>
        <div className="ptm-row-between" style={{ alignItems: 'center', marginBottom: 10 }}>
          <p className="ptm-list-sub" style={{ margin: 0 }}>
            Start sessions and offload beacon records seamlessly online or over Bluetooth.
          </p>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={forceOffline}
              onChange={(event) => setForceOffline(event.target.checked)}
            />
            Force Offline BLE Mode
          </label>
        </div>
        <div className="ptm-list-row">
          <div className="ptm-list-main">
            <div className="ptm-list-title">Offline faculty ticket</div>
            <div className="ptm-list-sub tabular-nums">
              {ticketValid
                ? `Valid until ${new Date(Number(ticket.expires_at) * 1000).toLocaleString()}`
                : 'No unexpired ticket cached'}
            </div>
          </div>
          <Button type="button" variant="secondary" onClick={loadTicket} disabled={loading !== ''}>Refresh ticket</Button>
        </div>
        {error && <div className="ptm-alert-error" role="alert">{error}</div>}
        {notice && <div className="ptm-alert-success" role="status">{notice}</div>}

        <div className="my-4 grid gap-3">
          <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
              <span>Course code</span>
              <Input
                list="classroom-courses"
                value={courseCode}
                onChange={(event) => {
                  courseCodeEditedRef.current = true;
                  setCourseCode(event.target.value);
                }}
                placeholder="Select or enter course"
              />
              <datalist id="classroom-courses">
                {courseOptions.map((course) => (
                  <option key={course.code} value={course.code}>
                    {course.title || course.code}
                  </option>
                ))}
              </datalist>
            </label>
            <label className="grid gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
              <span>Section</span>
              <Input
                list="classroom-sections"
                value={section}
                onChange={(event) => {
                  sectionEditedRef.current = true;
                  setSection(event.target.value);
                }}
                placeholder="A"
              />
              <datalist id="classroom-sections">
                {sectionOptions.map((item) => (
                  <option key={item} value={item}>{item}</option>
                ))}
              </datalist>
            </label>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Button type="button" variant="secondary" className="w-full" onClick={() => refreshBeacons()} disabled={loading !== ''}>
              {loading === 'scan' ? 'Scanning…' : 'Scan classroom beacons'}
            </Button>
            {((scanAttempted && beacons.length === 0) || !hasLiveBleScanSupport()) && hasBluetoothPairSupport() && (
              <Button type="button" variant="secondary" className="w-full" onClick={connectViaBluetoothPicker} disabled={loading !== ''}>
                Pair beacon via Bluetooth
              </Button>
            )}
          </div>
        </div>

        {loading === 'scan' && beacons.length === 0 && (
          <div className="my-3 grid gap-2">
            <ShimmerSkeleton className="h-14 w-full" />
          </div>
        )}

        {beacons.length > 0 && (
          <div className="ptm-list">
            {beacons.map((beacon) => {
              const isSelected = selectedBeacon?.deviceAddress === beacon.deviceAddress;
              const rssiKnown = isRealRssi(beacon.rssi);
              const inRange = !rssiKnown || beacon.rssi >= minRssi;
              const proximity = rssiKnown ? Math.max(0, Math.min(100, Math.round(((beacon.rssi + 100) / 40) * 100))) : 75;
              return (
                <button
                  type="button"
                  className="ptm-list-row"
                  key={beacon.deviceAddress}
                  onClick={() => setSelectedBeacon(beacon)}
                  aria-pressed={isSelected}
                  style={{ textAlign: 'left', width: '100%', border: 0, background: isSelected ? 'var(--accent-soft)' : 'transparent' }}
                >
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">{beacon.room_id} · {beacon.state}</div>
                    <div className="ptm-list-sub tabular-nums">
                      {beacon.checkedInCount} checked in · {formatBeaconRssi(beacon.rssi)}
                      {beacon.beacon_code ? ` · Code ${beacon.beacon_code}` : ''}
                      {beacon.simulated ? ' · browser simulator' : ''}
                    </div>
                    <ProgressBar value={proximity} label={`${beacon.room_id} BLE signal strength`} />
                  </div>
                  <StatusPill tone={inRange ? 'success' : 'warning'}>
                    {inRange ? (rssiKnown ? 'In range' : 'Connected') : `Move closer (≥ ${minRssi} dBm)`}
                  </StatusPill>
                </button>
              );
            })}
          </div>
        )}

        {effectiveActiveSession ? (
          <motion.div
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            className="ptm-card mt-4 rounded-2xl border border-[var(--border-subtle)]"
          >
            <div className="ptm-section-title">Attendance active · {effectiveActiveSession.roomId}</div>
            <div className="ptm-list-sub tabular-nums">{effectiveActiveSession.courseCode} · {formatElapsed(effectiveActiveSession.startedAt, now)} · {selectedBeacon?.checkedInCount || 0} checked in</div>
            <Button type="button" variant="danger" className="mt-3 w-full" onClick={endSession} disabled={loading !== ''}>
              {loading === 'dump' ? 'Offloading from beacon…' : 'End & Offload from Beacon'}
            </Button>
          </motion.div>
        ) : (
          <Button type="button" className="w-full" onClick={beginSession} disabled={!ticketValid || !nearestBeacon || weakBeacon || loading !== ''}>
            {loading === 'start' ? 'Starting…' : 'Start Attendance'}
          </Button>
        )}
      </Card>

      <Card className="ptm-card rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="ptm-section-title">Synced classroom sessions</div>
        {sessions.length === 0
          ? <p className="ptm-list-sub">No synced BLE sessions yet.</p>
          : <div className="ptm-list">{sessions.map((session) => (
            <div className="ptm-list-row" key={session.session_id}>
              <div className="ptm-list-main">
                <div className="ptm-list-title">{session.course_code} · {session.room_id}</div>
                <div className="ptm-list-sub tabular-nums">{session.started_at} · {session.verified_count}/{session.total_packets} verified · {session.flagged_count} flagged</div>
              </div>
            </div>
          ))}</div>}
      </Card>
    </motion.div>
  );
}
