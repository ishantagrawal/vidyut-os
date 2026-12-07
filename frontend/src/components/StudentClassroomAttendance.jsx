import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { apiFetch } from '../api';
import { readSwrCache, writeSwrCache } from '../utils/swrCache';
import { mergeRetainedBeacons, scanClassroomBeacons, submitStudentCheckIn } from '../utils/classroomBle';
import { Button, Card, StatusPill } from './ui/DesignSystem';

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

export default function StudentClassroomAttendance({ user, apiUrl }) {
  const iosWebUnsupported = useMemo(() => isIosWebBrowser(), []);
  const [beacons, setBeacons] = useState([]);
  const beaconsRef = useRef([]);
  const [selectedBeacon, setSelectedBeacon] = useState(null);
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

  const loadHistory = useCallback(async () => {
    const cached = readSwrCache('classroom_ble_student_history_v1', { maxAgeMs: 60000 });
    try {
      const response = await apiFetch(`${apiUrl}/api/student/classroom-attendance`, {
        method: 'GET',
        suppressNetworkErrorBanner: Boolean(cached?.data?.records),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.detail || `Attendance history failed (${response.status}).`);
      writeSwrCache('classroom_ble_student_history_v1', data);
      setHistory(data.records || []);
      setHistoryCachedOffline(false);
    } catch (requestError) {
      if (cached?.data?.records) {
        setHistoryCachedOffline(true);
      } else {
        setError(`Synced attendance history could not be loaded: ${requestError.message}`);
      }
    }
  }, [apiUrl]);

  const scan = useCallback(async () => {
    if (iosWebUnsupported) {
      setError('');
      setNotice('');
      setBeacons([]);
      setSelectedBeacon(null);
      return;
    }
    setError('');
    setNotice('');
    setLoading('scan');
    try {
      const result = await scanClassroomBeacons({ durationMs: 2500 });
      const merged = mergeRetainedBeacons(beaconsRef.current, result.beacons || [], Date.now());
      const active = merged.filter((beacon) => beacon.state === 'ACTIVE' && beacon.rssi >= -80);
      beaconsRef.current = merged;
      setBeacons(active);
      setSelectedBeacon((current) => active.find((beacon) => beacon.deviceAddress === current?.deviceAddress) || active[0] || null);
      if (active.length > 0) {
        setNotice((current) => (current === 'No active classroom beacon is in range (required signal: at least -80 dBm).' ? '' : current));
        setError((current) => (/No active classroom beacon|-127\s*dBm|Beacon signal is too weak/i.test(current) ? '' : current));
      } else {
        setNotice('No active classroom beacon is in range (required signal: at least -80 dBm).');
      }
    } catch (scanError) {
      setError(scanError.message || 'Classroom beacon scan failed.');
    } finally {
      setLoading('');
    }
  }, [iosWebUnsupported]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadHistory();
      if (!iosWebUnsupported) {
        void scan();
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [iosWebUnsupported, loadHistory, scan]);

  const markAttendance = async () => {
    if (!selectedBeacon || selectedBeacon.rssi < -80) return;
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
      <p className="ptm-list-sub">Scan an active classroom beacon and save its signed check-in receipt locally.</p>
      {iosWebUnsupported ? (
        <p className="ptm-info-note" role="note">Use the Vidyut OS Android app for Bluetooth classroom check-in</p>
      ) : (
        <>
          {error && <div className="ptm-alert-error" role="alert">{error}</div>}
          {notice && <div className="ptm-alert-success" role="status">{notice}</div>}
          <Button type="button" variant="secondary" onClick={scan} disabled={loading !== ''}>
            {loading === 'scan' ? 'Scanning…' : 'Refresh nearby beacons'}
          </Button>
          {beacons.length > 0 && (
            <div className="ptm-list" style={{ marginTop: 12 }}>
              {beacons.map((beacon) => (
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
                    <div className="ptm-list-sub">{beacon.rssi} dBm · {beacon.checkedInCount} students checked in</div>
                  </div>
                  <StatusPill tone={beacon.rssi >= -80 ? 'success' : 'warning'}>
                    {beacon.rssi >= -80 ? 'In range' : 'Move closer'}
                  </StatusPill>
                </button>
              ))}
              <Button type="button" onClick={markAttendance} disabled={!selectedBeacon || loading !== ''}>
                {loading === 'checkin' ? 'Saving attendance…' : 'Mark classroom attendance'}
              </Button>
            </div>
          )}
        </>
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
