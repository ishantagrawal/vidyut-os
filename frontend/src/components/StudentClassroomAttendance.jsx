import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import {
  Bluetooth,
  BluetoothConnected,
  CloudUpload,
  DoorOpen,
  FileDown,
  Radio,
  RefreshCw,
  ShieldCheck,
  WifiOff,
} from 'lucide-react';
import { apiFetch } from '../api';
import { readSwrCache, writeSwrCache } from '../utils/swrCache';
import {
  formatBeaconRssi,
  hasBluetoothPairSupport,
  hasLiveBleScanSupport,
  isRealRssi,
  mergeRetainedBeacons,
  pairClassroomBeacon,
  scanClassroomBeacons,
  submitStudentCheckIn,
  syncBeaconClock,
} from '../utils/classroomBle';
import { AttendanceCheckIn } from './AttendanceOnlyPortals';
import { Button, StatusPill } from './ui/DesignSystem';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  ShimmerSkeleton,
} from './ui/primitives';

const OPEN_SESSIONS_CACHE_KEY = 'classroom_ble_student_open_sessions_v1';

function receiptKey(userId) {
  return `classroom_ble_receipts_${String(userId || 'student').toUpperCase()}`;
}

function isIosWebBrowser() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (Capacitor.isNativePlatform?.()) return false;
  if (navigator.bluetooth) return false;
  const ua = navigator.userAgent || '';
  return /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function normalizeToken(value) {
  return String(value || '').trim().toUpperCase();
}

function sessionMatchesBeacon(session, beacon) {
  if (!session || !beacon) return false;
  const beaconCode = normalizeToken(beacon.beacon_code);
  const ibeaconPrefix = normalizeToken(String(beacon.ibeaconUuid || '').replace(/-/g, '').slice(0, 8));
  const beaconRoom = normalizeToken(beacon.room_id);
  const candidates = [
    ...(session.beacon ? [session.beacon] : []),
    ...(Array.isArray(session.beacons) ? session.beacons : []),
  ];
  return candidates.some((candidate) => {
    const candidateCode = normalizeToken(candidate.beacon_code);
    const candidateName = normalizeToken(candidate.name);
    if (candidateCode && (candidateCode === beaconCode || candidateCode === ibeaconPrefix)) {
      return true;
    }
    if (candidateName && beaconRoom && candidateName === beaconRoom) {
      return true;
    }
    return false;
  });
}

export default function StudentClassroomAttendance({
  user,
  apiUrl,
  initialOpenSessions = [],
  focusedSession = null,
  classSummary = [],
  onOpenDailyReport = null,
}) {
  const iosWebUnsupported = useMemo(() => isIosWebBrowser(), []);
  const liveScanSupported = useMemo(() => hasLiveBleScanSupport(), []);
  const [beacons, setBeacons] = useState([]);
  const [allNearbyBeacons, setAllNearbyBeacons] = useState([]);
  const beaconsRef = useRef([]);
  const [selectedBeacon, setSelectedBeacon] = useState(null);
  const [openSessions, setOpenSessions] = useState(() => (
    initialOpenSessions?.length
      ? initialOpenSessions
      : (readSwrCache(OPEN_SESSIONS_CACHE_KEY)?.data || [])
  ));
  const openSessionsRef = useRef(openSessions);
  useEffect(() => {
    openSessionsRef.current = openSessions;
  }, [openSessions]);
  useEffect(() => {
    if (Array.isArray(initialOpenSessions) && initialOpenSessions.length > 0) {
      openSessionsRef.current = initialOpenSessions;
      setOpenSessions(initialOpenSessions);
    }
  }, [initialOpenSessions]);
  const queryClient = useQueryClient();
  const bleQueryKey = useMemo(
    () => ['student', 'classroom-ble', user?.user_id || 'anon', apiUrl],
    [apiUrl, user?.user_id],
  );
  const [drawerReceipt, setDrawerReceipt] = useState(null);
  const [activeCheckInSession, setActiveCheckInSession] = useState(null);
  const [lastConfirmed, setLastConfirmed] = useState(null);
  const [receipts, setReceipts] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(receiptKey(user?.user_id)) || '[]');
    } catch {
      return [];
    }
  });
  const [history, setHistory] = useState(() => readSwrCache('classroom_ble_student_history_v1')?.data?.records || []);
  const [historyCachedOffline, setHistoryCachedOffline] = useState(false);
  const [loading, setLoading] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const { refetch: refetchBleData, isFetching: fetchingBleData } = useQuery({
    queryKey: bleQueryKey,
    enabled: Boolean(apiUrl),
    initialData: () => {
      const cachedHist = readSwrCache('classroom_ble_student_history_v1', { maxAgeMs: 86400000 })?.data;
      const cachedSess = readSwrCache(OPEN_SESSIONS_CACHE_KEY, { maxAgeMs: 86400000 })?.data;
      if (!cachedHist && !cachedSess) return undefined;
      return {
        records: cachedHist?.records || [],
        sessions: Array.isArray(cachedSess) ? cachedSess : [],
      };
    },
    queryFn: async ({ signal }) => {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = window.setTimeout(() => controller.abort(), 15000);
      try {
        const [historyResponse, sessionsResponse] = await Promise.all([
          apiFetch(`${apiUrl}/api/student/classroom-attendance`, {
            method: 'GET',
            signal: controller.signal,
            suppressNetworkErrorBanner: true,
          }),
          apiFetch(`${apiUrl}/api/attendance-v2/student/open-sessions`, {
            method: 'GET',
            signal: controller.signal,
            suppressNetworkErrorBanner: true,
          }).catch(() => null),
        ]);
        const data = await historyResponse.json().catch(() => ({}));
        if (!historyResponse.ok) throw new Error(data.detail || `Attendance history failed (${historyResponse.status}).`);
        writeSwrCache('classroom_ble_student_history_v1', data);
        let sessionList = openSessionsRef.current;
        if (sessionsResponse?.ok) {
          const parsedSessions = await sessionsResponse.json().catch(() => null);
          if (Array.isArray(parsedSessions)) {
            writeSwrCache(OPEN_SESSIONS_CACHE_KEY, parsedSessions);
            sessionList = parsedSessions;
          }
        }
        return {
          records: data.records || [],
          sessions: sessionList,
        };
      } finally {
        window.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    },
  });

  const loadHistoryAndSessions = useCallback(async () => {
    const cachedHistory = readSwrCache('classroom_ble_student_history_v1', { maxAgeMs: 60000 });
    const cachedSessions = readSwrCache(OPEN_SESSIONS_CACHE_KEY, { maxAgeMs: 30000 });
    const res = await refetchBleData();
    if (res.data) {
      setHistory(res.data.records || []);
      setHistoryCachedOffline(false);
      if (Array.isArray(res.data.sessions)) {
        openSessionsRef.current = res.data.sessions;
        setOpenSessions(res.data.sessions);
      }
      return;
    }
    if (res.error) {
      if (cachedSessions?.data && Array.isArray(cachedSessions.data)) {
        setOpenSessions(cachedSessions.data);
      }
      if (cachedHistory?.data?.records) {
        setHistoryCachedOffline(true);
      } else if (res.error?.name !== 'AbortError') {
        setError(`Synced attendance history could not be loaded: ${res.error.message}`);
      }
    }
  }, [refetchBleData]);

  const syncNearbyUnsyncedClocks = useCallback((scanned) => {
    const unsynced = (scanned || []).filter((beacon) => beacon && beacon.timeSynced === false && !beacon.simulated);
    if (!unsynced.length) return;
    const epochSec = Math.floor(Date.now() / 1000);
    for (const beacon of unsynced) {
      void syncBeaconClock({ deviceAddress: beacon.deviceAddress, epochSec }).catch(() => {});
    }
  }, []);

  const applyScannedBeacons = useCallback((scannedList, liveSessionList) => {
    const merged = mergeRetainedBeacons(beaconsRef.current, scannedList || [], Date.now());
    beaconsRef.current = merged;
    const inRange = merged.filter((beacon) => !isRealRssi(beacon.rssi) || beacon.rssi >= -80);
    const activeOffline = inRange.filter((beacon) => beacon.state === 'ACTIVE');
    setAllNearbyBeacons(inRange);
    setBeacons(activeOffline);
    setSelectedBeacon((current) => activeOffline.find((beacon) => beacon.deviceAddress === current?.deviceAddress) || activeOffline[0] || null);
    const hasMatchedOnline = (liveSessionList || []).some(
      (session) => session.scope === 'CLASS' && inRange.some((beacon) => sessionMatchesBeacon(session, beacon)),
    );
    if (activeOffline.length > 0 || hasMatchedOnline || (liveSessionList || []).some((s) => s.scope === 'CLASS')) {
      setNotice((current) => (/No active classroom beacon|Tap 'Verify Beacon via Bluetooth'/.test(current) ? '' : current));
      setError((current) => (/No active classroom beacon|Beacon signal is too weak/i.test(current) ? '' : current));
    } else if (!liveScanSupported && hasBluetoothPairSupport()) {
      setNotice("Tap 'Verify Beacon via Bluetooth' below to select your classroom beacon.");
    } else {
      setNotice('No active classroom beacon or live session is in range (required signal: at least -80 dBm).');
    }
  }, [liveScanSupported]);

  const scan = useCallback(async () => {
    if (iosWebUnsupported) {
      setError('');
      setNotice('');
      setBeacons([]);
      setAllNearbyBeacons([]);
      setSelectedBeacon(null);
      return;
    }
    setError('');
    setNotice('');
    setLoading('scan');
    try {
      let hasSimulator = false;
      try {
        hasSimulator = Boolean(localStorage.getItem('vidyut_classroom_ble_simulator_v1'));
      } catch {
        hasSimulator = false;
      }
      const result = await scanClassroomBeacons({ durationMs: 2500, allowSimulator: hasSimulator });
      syncNearbyUnsyncedClocks(result.beacons || []);
      applyScannedBeacons(result.beacons || [], openSessionsRef.current);
    } catch (scanError) {
      if (!liveScanSupported && hasBluetoothPairSupport()) {
        setNotice("Tap 'Verify Beacon via Bluetooth' below to select your classroom beacon.");
      } else {
        setError(scanError.message || 'Classroom beacon scan failed.');
      }
    } finally {
      setLoading('');
    }
  }, [applyScannedBeacons, iosWebUnsupported, liveScanSupported, syncNearbyUnsyncedClocks]);

  const pairBeacon = async () => {
    setError('');
    setNotice('');
    setLoading('scan');
    try {
      const result = await pairClassroomBeacon();
      const pairedList = result.beacons || [];
      syncNearbyUnsyncedClocks(pairedList);
      applyScannedBeacons(pairedList, openSessionsRef.current);
      const paired = pairedList[0];
      setNotice(`Verified ${paired?.room_id || 'classroom beacon'} via Bluetooth.`);
    } catch (pairError) {
      setError(pairError.message || 'Bluetooth beacon verification failed.');
    } finally {
      setLoading('');
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadHistoryAndSessions();
      if (!iosWebUnsupported) {
        void scan();
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [iosWebUnsupported, loadHistoryAndSessions, scan]);

  const onlineLiveSessions = useMemo(() => {
    const list = (openSessions || [])
      .filter((session) => session.scope === 'CLASS')
      .map((session) => {
        const matchedBeacon = allNearbyBeacons.find((beacon) => sessionMatchesBeacon(session, beacon))
          || (allNearbyBeacons.length === 1 && session.beacon ? allNearbyBeacons[0] : null);
        return { session, matchedBeacon };
      });
    if (focusedSession?.id) {
      list.sort((a, b) => (a.session.id === focusedSession.id ? -1 : b.session.id === focusedSession.id ? 1 : 0));
    }
    return list;
  }, [allNearbyBeacons, focusedSession, openSessions]);

  const markAttendance = async () => {
    if (!selectedBeacon) return;
    if (isRealRssi(selectedBeacon.rssi) && selectedBeacon.rssi < -80) {
      setError(`Move closer to the beacon (${selectedBeacon.rssi} dBm; requires ≥ -80 dBm).`);
      return;
    }
    setLoading('checkin');
    setError('');
    setNotice('');
    try {
      const result = await submitStudentCheckIn({
        deviceAddress: selectedBeacon.deviceAddress,
        rollNo: user?.user_id,
        sessionId: selectedBeacon.sessionId,
        rollingNonce: selectedBeacon.rollingNonce,
        minRssi: -80,
      });
      const entry = {
        session_id: selectedBeacon.sessionId,
        room_id: selectedBeacon.room_id,
        roll_no: user?.user_id,
        receipt: result.receipt,
        rssi: result.rssi,
        recorded_at: new Date().toISOString(),
        simulated: Boolean(result.simulated),
      };
      const next = [entry, ...receipts.filter((item) => item.session_id !== entry.session_id)];
      localStorage.setItem(receiptKey(user?.user_id), JSON.stringify(next));
      writeSwrCache(`classroom_ble_receipts_${String(user?.user_id || 'student').toUpperCase()}`, next);
      setReceipts(next);
      setLastConfirmed({
        course: selectedBeacon.room_id || 'Offline Classroom',
        room: selectedBeacon.room_id || 'Classroom',
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        hash: `${String(result.receipt || '').slice(0, 8)}…${String(result.receipt || '').slice(-4)}`,
        mode: 'Offline BLE Receipt',
      });
      setNotice(`Attendance receipt saved on this device for ${selectedBeacon.room_id}.`);
    } catch (checkInError) {
      setError(checkInError.message || 'The classroom beacon could not record attendance.');
    } finally {
      setLoading('');
    }
  };

  const primaryOnlineEntry = onlineLiveSessions[0] || null;
  const activeBeaconDisplay = primaryOnlineEntry?.matchedBeacon || selectedBeacon || allNearbyBeacons[0] || null;
  const activeRssiKnown = activeBeaconDisplay && isRealRssi(activeBeaconDisplay.rssi);
  const activeSignalWeak = activeRssiKnown && Number(activeBeaconDisplay.rssi) < -80;
  const activeSignalGood = Boolean(activeBeaconDisplay?.connectedVerified || (activeRssiKnown && Number(activeBeaconDisplay.rssi) >= -80));
  const radarRoomLabel =
    primaryOnlineEntry?.session?.beacon?.name ||
    primaryOnlineEntry?.session?.room_id ||
    selectedBeacon?.room_id ||
    activeBeaconDisplay?.room_id ||
    'Classroom Node';

  const subjectStats = useMemo(() => {
    return (Array.isArray(classSummary) ? classSummary : []).map((course) => {
      const attended = Number(course.present_count || 0);
      const total = Number(course.total_sessions || 0);
      const pct = total > 0 ? (attended / total) * 100 : 100;
      const needed = total > 0 && pct < 75 ? Math.max(1, Math.ceil((0.75 * total - attended) / 0.25)) : 0;
      const buffer = total > 0 && pct >= 75 ? Math.max(0, Math.floor((attended - 0.75 * total) / 0.75)) : 0;
      const status = pct < 75 ? 'rose' : pct < 80 ? 'amber' : 'safe';
      return {
        code: course.course_code || 'COURSE',
        name: course.course_title || course.class_group || 'Class Session',
        attended,
        total,
        pct,
        status,
        note: needed > 0 ? `${needed} class${needed === 1 ? '' : 'es'} short` : `+${buffer} buffer`,
      };
    });
  }, [classSummary]);

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18 }}
      className="flex flex-col gap-4"
    >
      {/* Header Row */}
      <div className="flex items-center justify-between gap-3 pt-1">
        <div>
          <h2 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
            Classroom Attendance (BLE Beacon)
          </h2>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Hardware-verified ESP32-S3 proximity · Online &amp; Offline mode
          </p>
        </div>
        {historyCachedOffline && (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-semibold text-amber-700 dark:text-amber-400">
            Offline / cached
          </span>
        )}
      </div>

      {iosWebUnsupported ? (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <p className="ptm-info-note" role="note">Use the Vidyut OS Android app for Bluetooth classroom check-in</p>
        </div>
      ) : (
        <>
          {error && <div className="ptm-alert-error mb-0" role="alert">{error}</div>}
          {notice && <div className="ptm-alert-success my-0" role="status">{notice}</div>}

          {/* Celebratory Animated Checkmark Card after successful check-in */}
          {lastConfirmed && (
            <div className="rounded-2xl border border-emerald-500/35 bg-[var(--bg-surface)] p-4 relative overflow-hidden">
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center shrink-0">
                  <svg className="w-5 h-5 text-emerald-600 dark:text-emerald-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
                    <path className="check-path" d="M20 6L9 17l-5-5" />
                  </svg>
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                      Attendance Verified · {lastConfirmed.mode}
                    </span>
                    <span className="text-[11px] font-mono text-[var(--text-secondary)] tabular-nums">
                      {lastConfirmed.time}
                    </span>
                  </div>
                  <h3 className="mt-0.5 text-sm font-semibold text-[var(--text-primary)] truncate">
                    {lastConfirmed.course}
                  </h3>
                  {lastConfirmed.hash && (
                    <div className="mt-2 flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-subtle)]">
                      <span className="text-[10px] text-[var(--text-secondary)]">Verification Proof</span>
                      <span className="text-[11px] font-mono font-medium text-[var(--text-primary)] tabular-nums">{lastConfirmed.hash}</span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Hero BLE Radar Proximity & Live Check-In Card */}
          <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col items-center text-center relative overflow-hidden">
            <div className="w-full flex items-center justify-between gap-2 z-10">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-primary)]">
                <DoorOpen className="w-3.5 h-3.5 text-emerald-500" />
                <span>{radarRoomLabel}</span>
              </span>

              {activeSignalWeak ? (
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-rose-500/10 border border-rose-500/25 text-rose-600 dark:text-rose-400 text-[11px] font-mono font-medium tabular-nums">
                  <span>{formatBeaconRssi(activeBeaconDisplay.rssi)} · Signal Weak</span>
                </div>
              ) : activeSignalGood ? (
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/25 text-emerald-700 dark:text-emerald-400 text-[11px] font-mono font-medium tabular-nums">
                  <span className="flex items-end gap-[2px] h-2.5">
                    <span className="w-[2.5px] h-1 bg-emerald-500 rounded-xs" />
                    <span className="w-[2.5px] h-1.5 bg-emerald-500 rounded-xs" />
                    <span className="w-[2.5px] h-2 bg-emerald-500 rounded-xs" />
                    <span className="w-[2.5px] h-2.5 bg-emerald-500 rounded-xs" />
                  </span>
                  <span>
                    {activeBeaconDisplay?.connectedVerified
                      ? 'Bluetooth Connected'
                      : `${formatBeaconRssi(activeBeaconDisplay?.rssi)} · Strong`}
                  </span>
                </div>
              ) : (
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-secondary)] text-[11px] font-mono font-medium">
                  <span>Tap Verify Bluetooth</span>
                </div>
              )}
            </div>

            {/* Concentric Radar Pulse Animation */}
            <div className="relative w-32 h-32 my-3.5 flex items-center justify-center">
              {activeSignalWeak ? (
                <>
                  <div className="absolute w-24 h-24 rounded-full border border-dashed border-rose-400/50 animate-spin" style={{ animationDuration: '9s' }} />
                  <div className="relative z-10 w-14 h-14 rounded-2xl bg-rose-500/10 border border-rose-500/25 text-rose-600 dark:text-rose-400 flex items-center justify-center">
                    <Radio className="w-6 h-6" />
                  </div>
                </>
              ) : (
                <>
                  <div className={`absolute w-20 h-20 rounded-full border ${beacons.length > 0 && onlineLiveSessions.length === 0 ? 'border-amber-500/40' : 'border-emerald-500/40'} radar-ring-1`} />
                  <div className={`absolute w-20 h-20 rounded-full border ${beacons.length > 0 && onlineLiveSessions.length === 0 ? 'border-amber-500/30' : 'border-emerald-500/30'} radar-ring-2`} />
                  <div className={`absolute w-20 h-20 rounded-full border ${beacons.length > 0 && onlineLiveSessions.length === 0 ? 'border-amber-500/20' : 'border-emerald-500/20'} radar-ring-3`} />
                  <div className={`relative z-10 w-16 h-16 rounded-2xl ${beacons.length > 0 && onlineLiveSessions.length === 0 ? 'bg-amber-500/15 border-amber-500/30 text-amber-600 dark:text-amber-400' : 'bg-emerald-500/15 border-emerald-500/30 text-emerald-600 dark:text-emerald-400'} border flex flex-col items-center justify-center shadow-xs`}>
                    <Bluetooth className="w-6 h-6" />
                    <span className="text-[9px] font-mono font-semibold mt-0.5">ESP32</span>
                  </div>
                </>
              )}
            </div>

            <p className="text-[11px] font-mono text-[var(--text-secondary)] tabular-nums">
              {activeSignalWeak
                ? 'Move inside the classroom — min -80 dBm required'
                : 'Min required: -80 dBm · Proximity Verified via BLE'}
            </p>

            {/* Live Online Class Sessions */}
            {onlineLiveSessions.length > 0 ? (
              <div className="w-full mt-3.5 flex flex-col gap-2.5 text-left">
                {onlineLiveSessions.map(({ session, matchedBeacon }) => (
                  <div
                    key={session.id}
                    className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                        {session.course_code || 'LIVE'}
                        {session.class_group ? ` · ${session.class_group}` : ''}
                      </span>
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 text-[10px] font-mono font-semibold tabular-nums">
                        {session.beacon?.name ? `Room ${session.beacon.name}` : 'Classroom'}
                      </span>
                    </div>
                    <div>
                      <h3 className="text-sm font-semibold text-[var(--text-primary)] leading-snug">
                        {session.course_title || session.course_code}
                        {session.course_code && session.course_title ? ` (${session.course_code})` : ''}
                      </h3>
                      <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                        {session.beacon?.name ? `Room ${session.beacon.name}` : 'Classroom'}
                        {session.faculty_name ? ` · ${session.faculty_name}` : ''}
                        {matchedBeacon
                          ? ` · ${matchedBeacon.connectedVerified ? 'Bluetooth connected' : formatBeaconRssi(matchedBeacon.rssi)}`
                          : " · Tap 'Verify Beacon via Bluetooth' below"}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setActiveCheckInSession(session)}
                      disabled={loading !== '' || !matchedBeacon}
                      className="w-full min-h-[44px] rounded-xl bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 font-semibold text-xs flex items-center justify-center gap-2 shadow-xs hover:opacity-95 active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed transition-all"
                    >
                      <BluetoothConnected className="w-4 h-4" />
                      <span>Check In Online</span>
                    </button>
                  </div>
                ))}
              </div>
            ) : beacons.length === 0 ? (
              <div className="w-full mt-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3.5 text-left">
                <p className="text-xs font-semibold text-[var(--text-primary)]">No active online session right now</p>
                <p className="mt-0.5 text-[11px] text-[var(--text-secondary)] leading-relaxed">
                  {!liveScanSupported && hasBluetoothPairSupport()
                    ? "Tap 'Verify Beacon via Bluetooth' below to select your classroom beacon for online or offline BLE check-in."
                    : 'Pair with your room ESP32-S3 beacon or refresh nearby beacons when faculty starts class.'}
                </p>
              </div>
            ) : null}

            {/* Primary Bluetooth Pairing & Scan Buttons */}
            <div className="w-full mt-3.5 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {hasBluetoothPairSupport() && (
                <button
                  type="button"
                  onClick={pairBeacon}
                  disabled={loading !== ''}
                  className={`min-h-[44px] px-3 rounded-xl font-semibold text-xs flex items-center justify-center gap-2 active:scale-[0.98] disabled:opacity-55 transition-all ${
                    !liveScanSupported && allNearbyBeacons.length === 0
                      ? 'bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 shadow-xs'
                      : 'bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-primary)]'
                  }`}
                >
                  <BluetoothConnected className="w-4 h-4 shrink-0" />
                  <span>Verify Beacon via Bluetooth</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => { void loadHistoryAndSessions(); void scan(); }}
                disabled={loading !== ''}
                className="min-h-[44px] px-3 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-primary)] font-semibold text-xs flex items-center justify-center gap-2 active:scale-[0.98] disabled:opacity-55 transition-all"
              >
                <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${loading === 'scan' ? 'animate-spin' : ''}`} />
                <span>{loading === 'scan' ? 'Scanning…' : 'Refresh nearby beacons'}</span>
              </button>
            </div>
          </div>

          {/* Offline BLE Session Beacons Card */}
          {beacons.length > 0 && (
            <div className="flex flex-col gap-3">
              <div className="rounded-2xl bg-amber-500/10 border border-amber-500/30 p-3.5 flex items-start gap-3">
                <div className="w-8 h-8 rounded-xl bg-amber-500/20 text-amber-700 dark:text-amber-400 flex items-center justify-center shrink-0 mt-0.5">
                  <WifiOff className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-xs font-semibold text-amber-800 dark:text-amber-300">Offline Classroom Session</h3>
                  <p className="text-[11px] text-amber-700/90 dark:text-amber-400/90 mt-0.5 leading-relaxed">
                    Zero mobile data or Wi-Fi required. Saves a signed cryptographic receipt locally on your device.
                  </p>
                </div>
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col gap-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    Offline Beacon Sessions
                  </span>
                  <span className="text-[11px] font-mono text-[var(--text-secondary)] tabular-nums">
                    {beacons.length} detected
                  </span>
                </div>
                <div className="flex flex-col gap-2">
                  {beacons.map((beacon) => {
                    const rssiKnown = isRealRssi(beacon.rssi);
                    const inRange = !rssiKnown || beacon.rssi >= -80;
                    const isSelected = selectedBeacon?.deviceAddress === beacon.deviceAddress;
                    return (
                      <button
                        type="button"
                        key={beacon.deviceAddress}
                        onClick={() => setSelectedBeacon(beacon)}
                        aria-pressed={isSelected}
                        className={`w-full p-3 rounded-xl border text-left flex items-center justify-between gap-2 transition-all ${
                          isSelected
                            ? 'bg-[var(--accent-soft)] border-[var(--accent-primary)]'
                            : 'bg-[var(--bg-canvas)] border-[var(--border-subtle)]'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-[var(--text-primary)]">{beacon.room_id}</div>
                          <div className="text-[11px] text-[var(--text-secondary)] tabular-nums mt-0.5">
                            {formatBeaconRssi(beacon.rssi)} · {beacon.checkedInCount} students checked in
                          </div>
                        </div>
                        <StatusPill tone={inRange ? 'success' : 'warning'}>
                          {inRange ? (rssiKnown ? 'In range' : 'Connected') : 'Move closer'}
                        </StatusPill>
                      </button>
                    );
                  })}
                </div>
                <button
                  type="button"
                  onClick={markAttendance}
                  disabled={!selectedBeacon || loading !== ''}
                  className="w-full min-h-[48px] rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold text-xs flex items-center justify-center gap-2 shadow-xs active:scale-[0.98] disabled:opacity-55 transition-all"
                >
                  <ShieldCheck className="w-4 h-4" />
                  <span>{loading === 'checkin' ? 'Saving attendance…' : 'Save Offline BLE Receipt'}</span>
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {activeCheckInSession && (
        <AttendanceCheckIn
          apiUrl={apiUrl}
          session={activeCheckInSession}
          user={user}
          onClose={() => setActiveCheckInSession(null)}
          onDone={() => {
            const doneSession = activeCheckInSession;
            setActiveCheckInSession(null);
            setLastConfirmed({
              course: `${doneSession.course_code || doneSession.class_group}${doneSession.beacon?.name ? ` (${doneSession.beacon.name})` : ''}`,
              room: doneSession.beacon?.name || doneSession.room_id || 'Classroom',
              time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
              hash: 'ONLINE-VERIFIED',
              mode: 'Online Check-In',
            });
            setNotice(`Online check-in submitted for ${doneSession.course_code || doneSession.class_group}.`);
            void queryClient.invalidateQueries({ queryKey: bleQueryKey });
            void loadHistoryAndSessions();
          }}
        />
      )}

      {/* On-Device Receipts Queue */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">On-device receipts</h3>
            <p className="text-[11px] text-[var(--text-secondary)] mt-0.5">Signed local BLE attendance proofs</p>
          </div>
          <button
            type="button"
            onClick={() => { void loadHistoryAndSessions(); }}
            disabled={loading !== ''}
            className="px-2.5 py-1.5 rounded-lg bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 text-[11px] font-semibold flex items-center gap-1.5 active:scale-95 transition-all"
          >
            <CloudUpload className="w-3.5 h-3.5" />
            <span>Sync Pending</span>
          </button>
        </div>

        {receipts.length > 0 ? (
          <div className="flex flex-col gap-2">
            {receipts.map((receipt) => {
              const syncedMatch = history.some((record) => record.session_id === receipt.session_id);
              return (
                <button
                  type="button"
                  key={receipt.session_id}
                  onClick={() => setDrawerReceipt(receipt)}
                  className="w-full p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] flex items-center justify-between gap-2 text-left hover:border-slate-300 dark:hover:border-slate-700 transition-colors"
                >
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-[var(--text-primary)] truncate">
                      {receipt.room_id} · {receipt.recorded_at ? new Date(receipt.recorded_at).toLocaleString() : ''}
                    </p>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[10px] font-mono text-[var(--text-secondary)] tabular-nums truncate">
                      <span>{receipt.receipt?.slice(0, 14)}…</span>
                      {receipt.simulated && <span>· simulator</span>}
                    </div>
                  </div>
                  <span className={`shrink-0 px-2 py-0.5 rounded-full border text-[10px] font-semibold ${
                    syncedMatch
                      ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20'
                      : 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/25'
                  }`}>
                    {syncedMatch ? 'Synced' : 'Pending Sync'}
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <p className="text-xs text-[var(--text-secondary)]">No local BLE receipts yet.</p>
        )}
      </div>

      {/* Subject-Wise 75% Attendance Tracker */}
      {subjectStats.length > 0 && (
        <div id="subject-tracker-card" className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col gap-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">Subject Attendance</h3>
              <p className="text-[11px] text-[var(--text-secondary)] mt-0.5">Marker indicates 75% minimum requirement</p>
            </div>
            <span className="px-2 py-0.5 rounded-md bg-[var(--bg-elevated)] text-[10px] font-mono font-semibold text-[var(--text-primary)] tabular-nums">
              MIN 75%
            </span>
          </div>
          <div className="flex flex-col gap-3.5">
            {subjectStats.map((sub) => {
              const barColor = sub.status === 'safe' ? 'bg-emerald-500' : sub.status === 'amber' ? 'bg-amber-500' : 'bg-rose-500';
              const pctColor = sub.status === 'safe'
                ? 'text-[var(--text-primary)]'
                : sub.status === 'amber'
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-rose-600 dark:text-rose-400';
              const noteColor = sub.status === 'safe'
                ? 'text-emerald-700 dark:text-emerald-400'
                : sub.status === 'amber'
                ? 'text-amber-700 dark:text-amber-400'
                : 'text-rose-600 dark:text-rose-400';

              return (
                <div key={sub.code} className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 truncate">
                      <span className="text-xs font-mono font-semibold text-[var(--text-primary)]">{sub.code}</span>
                      <span className="text-xs text-[var(--text-secondary)] ml-1.5">{sub.name}</span>
                    </div>
                    <span className={`text-xs font-bold tabular-nums shrink-0 ${pctColor}`}>{sub.pct.toFixed(1)}%</span>
                  </div>
                  <div className="relative w-full h-2 rounded-full bg-[var(--bg-elevated)] overflow-visible">
                    <div
                      className={`h-full rounded-full ${barColor} transition-all duration-500`}
                      style={{ width: `${Math.min(100, Math.max(0, sub.pct))}%` }}
                    />
                    <div
                      title="75% Institute Requirement"
                      className="absolute -top-1 -bottom-1 left-[75%] w-[1.5px] bg-slate-900/60 dark:bg-white/75"
                    />
                  </div>
                  <div className="flex items-center justify-between text-[11px] tabular-nums">
                    <span className="text-[var(--text-secondary)]">{sub.attended}/{sub.total} classes</span>
                    <span className={`font-semibold ${noteColor}`}>{sub.note}</span>
                  </div>
                </div>
              );
            })}
          </div>
          {onOpenDailyReport && (
            <button
              type="button"
              onClick={onOpenDailyReport}
              className="mt-1 w-full min-h-[40px] rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-primary)] flex items-center justify-center gap-2 hover:opacity-90 transition-all"
            >
              <FileDown className="w-3.5 h-3.5" />
              <span>Daily personal report</span>
            </button>
          )}
        </div>
      )}

      {/* Synced Classroom History */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col gap-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          Synced classroom history
        </h3>
        {fetchingBleData && history.length === 0 ? (
          <div className="grid gap-2">
            <ShimmerSkeleton className="h-12 w-full" />
            <ShimmerSkeleton className="h-12 w-full" />
          </div>
        ) : history.length > 0 ? (
          <div className="flex flex-col gap-2">
            {history.map((record) => (
              <div
                key={`${record.session_id}-${record.roll_no}`}
                className="p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[var(--text-primary)] truncate">
                    {record.course_code} · {record.room_id}
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)] tabular-nums truncate">
                    {record.recorded_at} · {record.faculty_name || 'Faculty'}
                  </div>
                </div>
                <StatusPill tone="success">Verified</StatusPill>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-[var(--text-secondary)]">Synced records appear here when the device is online.</p>
        )}
      </div>

      <Drawer open={Boolean(drawerReceipt)} onOpenChange={(open) => { if (!open) setDrawerReceipt(null); }}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>BLE Receipt Details</DrawerTitle>
            <DrawerDescription>Cryptographic attendance proof saved on this device.</DrawerDescription>
          </DrawerHeader>
          {drawerReceipt && (
            <div className="grid gap-3 text-sm tabular-nums">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                <div className="text-xs text-[var(--text-secondary)]">Room / Session</div>
                <div className="font-semibold text-[var(--text-primary)]">{drawerReceipt.room_id} · {drawerReceipt.session_id}</div>
              </div>
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                <div className="text-xs text-[var(--text-secondary)]">HMAC Receipt</div>
                <div className="break-all font-mono text-xs text-[var(--text-primary)]">{drawerReceipt.receipt}</div>
              </div>
              <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                <span className="text-[var(--text-secondary)]">Signal</span>
                <span className="font-semibold text-[var(--text-primary)]">{formatBeaconRssi(drawerReceipt.rssi)}</span>
              </div>
              <DrawerClose asChild>
                <Button type="button" variant="secondary">Close</Button>
              </DrawerClose>
            </div>
          )}
        </DrawerContent>
      </Drawer>
    </motion.div>
  );
}
