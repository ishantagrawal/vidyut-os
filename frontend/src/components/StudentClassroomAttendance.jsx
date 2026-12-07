import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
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
import { Button, Card, StatusPill } from './ui/DesignSystem';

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

export default function StudentClassroomAttendance({ user, apiUrl, initialOpenSessions = [], focusedSession = null }) {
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
  const [activeCheckInSession, setActiveCheckInSession] = useState(null);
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

  const loadHistoryAndSessions = useCallback(async () => {
    const cachedHistory = readSwrCache('classroom_ble_student_history_v1', { maxAgeMs: 60000 });
    const cachedSessions = readSwrCache(OPEN_SESSIONS_CACHE_KEY, { maxAgeMs: 30000 });
    const controller = new AbortController();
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
      setHistory(data.records || []);
      setHistoryCachedOffline(false);
      if (sessionsResponse?.ok) {
        const sessionList = await sessionsResponse.json().catch(() => []);
        if (Array.isArray(sessionList)) {
          writeSwrCache(OPEN_SESSIONS_CACHE_KEY, sessionList);
          openSessionsRef.current = sessionList;
          setOpenSessions(sessionList);
        }
      }
    } catch (requestError) {
      if (cachedSessions?.data && Array.isArray(cachedSessions.data)) {
        setOpenSessions(cachedSessions.data);
      }
      if (cachedHistory?.data?.records) {
        setHistoryCachedOffline(true);
      } else if (requestError?.name !== 'AbortError') {
        setError(`Synced attendance history could not be loaded: ${requestError.message}`);
      }
    } finally {
      window.clearTimeout(timer);
    }
  }, [apiUrl]);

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
      setNotice(`Attendance receipt saved on this device for ${selectedBeacon.room_id}.`);
    } catch (checkInError) {
      setError(checkInError.message || 'The classroom beacon could not record attendance.');
    } finally {
      setLoading('');
    }
  };

  return (
    <Card className="ptm-card">
      <div className="ptm-row-between" style={{ alignItems: 'center', gap: 8 }}>
        <div className="ptm-section-title" style={{ marginBottom: 0 }}>Classroom Attendance (BLE Beacon)</div>
        {historyCachedOffline && <span className="ptm-cache-badge">Offline / cached</span>}
      </div>
      <p className="ptm-list-sub">Check in to a live online class verified by the nearby beacon, or save a signed offline beacon receipt.</p>
      {iosWebUnsupported ? (
        <p className="ptm-info-note" role="note">Use the Vidyut OS Android app for Bluetooth classroom check-in</p>
      ) : (
        <>
          {error && <div className="ptm-alert-error" role="alert">{error}</div>}
          {notice && <div className="ptm-alert-success" role="status">{notice}</div>}

          {onlineLiveSessions.length > 0 && (
            <div className="ptm-list" style={{ marginBottom: 12 }}>
              <div className="ptm-section-title" style={{ marginBottom: 6 }}>Live Online Class Sessions</div>
              {onlineLiveSessions.map(({ session, matchedBeacon }) => (
                <div className="ptm-list-row" key={session.id}>
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">
                      {session.course_title || session.course_code}
                      {session.course_code && session.course_title ? ` (${session.course_code})` : ''}
                      {session.class_group ? ` · ${session.class_group}` : ''}
                    </div>
                    <div className="ptm-list-sub">
                      {session.beacon?.name ? `Room ${session.beacon.name}` : 'Classroom'}
                      {session.faculty_name ? ` · ${session.faculty_name}` : ''}
                      {matchedBeacon
                        ? ` · Beacon verified (${matchedBeacon.connectedVerified ? 'Bluetooth connected' : formatBeaconRssi(matchedBeacon.rssi)})`
                        : " · Tap 'Verify Beacon via Bluetooth' below"}
                    </div>
                  </div>
                  <Button
                    type="button"
                    onClick={() => setActiveCheckInSession(session)}
                    disabled={loading !== '' || !matchedBeacon}
                  >
                    Check In Online
                  </Button>
                </div>
              ))}
            </div>
          )}

          {!liveScanSupported && allNearbyBeacons.length === 0 && hasBluetoothPairSupport() && (
            <p className="ptm-info-note" role="note">
              Tap &apos;Verify Beacon via Bluetooth&apos; below to select your classroom beacon.
            </p>
          )}

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {hasBluetoothPairSupport() && (
              <Button
                type="button"
                variant={!liveScanSupported && allNearbyBeacons.length === 0 ? 'primary' : 'secondary'}
                onClick={pairBeacon}
                disabled={loading !== ''}
              >
                Verify Beacon via Bluetooth
              </Button>
            )}
            <Button type="button" variant="secondary" onClick={() => { void loadHistoryAndSessions(); void scan(); }} disabled={loading !== ''}>
              {loading === 'scan' ? 'Scanning…' : 'Refresh nearby beacons'}
            </Button>
          </div>

          {beacons.length > 0 && (
            <div className="ptm-list" style={{ marginTop: 12 }}>
              <div className="ptm-section-title" style={{ marginBottom: 6 }}>Offline Beacon Sessions</div>
              {beacons.map((beacon) => {
                const rssiKnown = isRealRssi(beacon.rssi);
                const inRange = !rssiKnown || beacon.rssi >= -80;
                return (
                  <button
                    type="button"
                    className="ptm-list-row"
                    key={beacon.deviceAddress}
                    onClick={() => setSelectedBeacon(beacon)}
                    aria-pressed={selectedBeacon?.deviceAddress === beacon.deviceAddress}
                    style={{ textAlign: 'left', width: '100%', border: 0 }}
                  >
                    <div className="ptm-list-main">
                      <div className="ptm-list-title">{beacon.room_id}</div>
                      <div className="ptm-list-sub">{formatBeaconRssi(beacon.rssi)} · {beacon.checkedInCount} students checked in</div>
                    </div>
                    <StatusPill tone={inRange ? 'success' : 'warning'}>
                      {inRange ? (rssiKnown ? 'In range' : 'Connected') : 'Move closer'}
                    </StatusPill>
                  </button>
                );
              })}
              <Button type="button" onClick={markAttendance} disabled={!selectedBeacon || loading !== ''}>
                {loading === 'checkin' ? 'Saving attendance…' : 'Save Offline BLE Receipt'}
              </Button>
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
            setActiveCheckInSession(null);
            setNotice(`Online check-in submitted for ${activeCheckInSession.course_code || activeCheckInSession.class_group}.`);
            void loadHistoryAndSessions();
          }}
        />
      )}
      <div className="ptm-section-title" style={{ marginTop: 20 }}>On-device receipts</div>
      {receipts.length
        ? receipts.map((receipt) => (
          <div className="ptm-list-row" key={receipt.session_id}>
            <div className="ptm-list-main">
              <div className="ptm-list-title">{receipt.room_id} · {receipt.recorded_at ? new Date(receipt.recorded_at).toLocaleString() : ''}</div>
              <div className="ptm-list-sub">Receipt: {receipt.receipt?.slice(0, 20)}…{receipt.simulated ? ' · simulator' : ''}</div>
            </div>
          </div>
        ))
        : <p className="ptm-list-sub">No local BLE receipts yet.</p>}
      <div className="ptm-section-title" style={{ marginTop: 20 }}>Synced classroom history</div>
      {history.length
        ? history.map((record) => (
          <div className="ptm-list-row" key={`${record.session_id}-${record.roll_no}`}>
            <div className="ptm-list-main">
              <div className="ptm-list-title">{record.course_code} · {record.room_id}</div>
              <div className="ptm-list-sub">{record.recorded_at} · {record.faculty_name || 'Faculty'}</div>
            </div>
            <StatusPill tone="success">Verified</StatusPill>
          </div>
        ))
        : <p className="ptm-list-sub">Synced records appear here when the device is online.</p>}
    </Card>
  );
}
