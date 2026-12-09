import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import { CloudUpload, RefreshCw, WifiOff } from 'lucide-react';
import { apiFetch } from '../api';
import { enqueueOfflineMutation, getOfflineQueueCount, replayOfflineQueue } from '../utils/offlineQueue';
import {
  acknowledgeReverseBeaconBatch,
  scanClassroomBeacons,
  writeReverseBeaconActivation,
  readReverseBeaconBatch,
} from '../utils/classroomBle';
import { Button, Card, StatusPill } from './ui/DesignSystem';
import { FacultyAttendanceReports } from './AttendanceOnlyPortals';

const FACULTY_QUERY_INTERVAL_MS = 4000;
const SYNC_BATCH_PATH = '/api/attendance-v2/faculty/sync-esp-batch';

function buildRoomActivationPayload(source) {
  if (!source || typeof source !== 'object') return null;
  const sessionId = source.session_id || source.id || source.sessionId;
  const roomCode = source.room_code || source.roomId;
  return {
    session_id: sessionId,
    ...(source.beacon_id ? { beacon_id: source.beacon_id } : {}),
    room_code: roomCode,
    session_nonce: source.session_nonce,
    ble_nonce: source.ble_nonce,
    started_at: source.started_at,
    expires_at: source.expires_at,
    room_sig: source.room_sig,
  };
}
const FACULTY_BOOTSTRAP_ENDPOINTS = [
  { key: 'courses', label: 'courses', path: '/api/attendance-v2/courses' },
  { key: 'beacons', label: 'classrooms', path: '/api/attendance-v2/beacons?scope=CLASS' },
  { key: 'groups', label: 'class sections', path: '/api/attendance-v2/directory/class-groups' },
  { key: 'sessions', label: 'active sessions', path: '/api/attendance-v2/faculty/active-sessions' },
];

async function getJson(apiUrl, path, { signal } = {}) {
  const response = await apiFetch(`${apiUrl}${path}`, {
    method: 'GET',
    signal,
    suppressNetworkErrorBanner: true,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.detail || `Request failed (${response.status}).`);
  }
  return data;
}

async function fetchFacultySetup({ apiUrl, signal }) {
  const settled = await Promise.allSettled(
    FACULTY_BOOTSTRAP_ENDPOINTS.map((endpoint) => getJson(apiUrl, endpoint.path, { signal })),
  );
  if (signal?.aborted) {
    throw signal.reason || new DOMException('Request aborted.', 'AbortError');
  }
  const result = {
    courses: [],
    beacons: [],
    groups: [],
    sessions: [],
    endpointErrors: {},
  };
  let succeededCount = 0;
  let firstError = null;
  settled.forEach((outcome, index) => {
    const endpoint = FACULTY_BOOTSTRAP_ENDPOINTS[index];
    if (outcome.status === 'fulfilled') {
      succeededCount += 1;
      result[endpoint.key] = Array.isArray(outcome.value) ? outcome.value : [];
    } else {
      const reason = outcome.reason;
      if (reason?.name === 'AbortError' && signal?.aborted) {
        throw reason;
      }
      if (!firstError) firstError = reason;
      result.endpointErrors[endpoint.key] = `${endpoint.label}: ${reason?.message || 'Request failed.'}`;
    }
  });
  if (succeededCount === 0 && firstError) {
    throw firstError;
  }
  return result;
}

function normalizeRoomName(value) {
  return String(value || '').trim().replace(/^vidyut-/i, '').toLowerCase();
}

export default function FacultyAttendancePortal({
  user,
  apiUrl,
  adminView = false,
  suggestedCourseCode = '',
  suggestedSection = '',
  externalActiveSession = null,
}) {
  const queryClient = useQueryClient();
  const facultyId = String(user?.user_id || '').toUpperCase();
  const [activeTab, setActiveTab] = useState('sessions');
  const [courseId, setCourseId] = useState('');
  const [groupKey, setGroupKey] = useState('');
  const [beaconId, setBeaconId] = useState('');
  const [discoveredNodes, setDiscoveredNodes] = useState([]);
  const [activeSession, setActiveSession] = useState(null);
  const [loading, setLoading] = useState('');
  const [retryingSetup, setRetryingSetup] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [offlineQueueCount, setOfflineQueueCount] = useState(0);

  const queryKey = useMemo(
    () => ['faculty', 'attendance-v2', facultyId, apiUrl],
    [apiUrl, facultyId],
  );
  const {
    data: portalData,
    isPending,
    isFetching,
    refetch,
    error: queryError,
  } = useQuery({
    queryKey,
    enabled: Boolean(apiUrl && facultyId),
    refetchInterval: FACULTY_QUERY_INTERVAL_MS,
    queryFn: ({ signal }) => fetchFacultySetup({ apiUrl, signal }),
  });

  const retrySetup = useCallback(async () => {
    setRetryingSetup(true);
    try {
      await refetch();
    } finally {
      setRetryingSetup(false);
    }
  }, [refetch]);

  const initialLoading = Boolean(apiUrl && facultyId) && isPending && isFetching && !portalData && !queryError;
  const setupDone = !initialLoading && !queryError && Boolean(portalData);
  const partialErrorSummary = useMemo(() => {
    const messages = Object.values(portalData?.endpointErrors || {}).filter(Boolean);
    return messages.join(' · ');
  }, [portalData?.endpointErrors]);
  const setupErrorMessage = (!portalData && queryError?.message) || partialErrorSummary;

  const courses = Array.isArray(portalData?.courses) ? portalData.courses : [];
  const beacons = Array.isArray(portalData?.beacons) ? portalData.beacons : [];
  const groups = Array.isArray(portalData?.groups) ? portalData.groups : [];
  const sessions = Array.isArray(portalData?.sessions) ? portalData.sessions : [];
  const effectiveSession = activeSession || sessions[0] || externalActiveSession;
  const assignedCourses = useMemo(() => (
    courses.filter((course) => adminView || !course.faculty_id || String(course.faculty_id).toUpperCase() === facultyId)
  ), [adminView, courses, facultyId]);

  const selectedCourse = assignedCourses.find((course) => course.id === courseId) || null;
  const selectedGroup = groups.find((group) => (
    `${group.department}|${group.year}|${group.division}` === groupKey
  )) || null;
  const selectedBeacon = beacons.find((beacon) => beacon.id === beaconId) || null;
  const selectedNode = discoveredNodes.find((node) => (
    normalizeRoomName(node.room_id) === normalizeRoomName(selectedBeacon?.name)
  )) || null;

  useEffect(() => {
    if (courseId || !assignedCourses.length) return;
    const suggested = assignedCourses.find((course) => (
      String(course.code || '').toLowerCase() === String(suggestedCourseCode || '').toLowerCase()
    ));
    setCourseId((suggested || assignedCourses[0]).id);
  }, [assignedCourses, courseId, suggestedCourseCode]);

  useEffect(() => {
    if (beaconId || !beacons.length) return;
    const preferred = selectedCourse?.default_beacon_id;
    setBeaconId(beacons.find((beacon) => beacon.id === preferred)?.id || beacons[0].id);
  }, [beaconId, beacons, selectedCourse]);

  useEffect(() => {
    if (groupKey || !groups.length) return;
    const preferred = groups.find((group) => (
      String(group.department || '').toLowerCase() === String(user?.department || '').toLowerCase()
      && String(group.year || '').toLowerCase() === String(user?.year || '').toLowerCase()
      && String(group.division || '').toLowerCase() === String(user?.division || suggestedSection || '').toLowerCase()
    ));
    if (preferred) setGroupKey(`${preferred.department}|${preferred.year}|${preferred.division}`);
  }, [groupKey, groups, suggestedSection, user?.department, user?.division, user?.year]);

  const refreshNodes = useCallback(async () => {
    setError('');
    setNotice('');
    setLoading('scan');
    try {
      const result = await scanClassroomBeacons({ durationMs: 2500, allowSimulator: false });
      setDiscoveredNodes(result.beacons || []);
      if (!result.beacons?.length) setNotice('No Vidyut room nodes were found. Move closer and scan again.');
    } catch (scanError) {
      setError(scanError.message || 'Could not scan for the classroom ESP32.');
    } finally {
      setLoading('');
    }
  }, []);

  const resolveRoomDeviceAddress = useCallback(async (session) => {
    const roomCode = session?.room_code || session?.roomId;
    const existingAddress = session?.deviceAddress;
    if (existingAddress) return existingAddress;

    let matchingNode = discoveredNodes.find((node) => (
      normalizeRoomName(node.room_id) === normalizeRoomName(roomCode)
    ));
    if (!matchingNode) {
      const result = await scanClassroomBeacons({ durationMs: 1200, allowSimulator: false });
      const scannedNodes = result.beacons || [];
      setDiscoveredNodes(scannedNodes);
      matchingNode = scannedNodes.find((node) => (
        normalizeRoomName(node.room_id) === normalizeRoomName(roomCode)
      ));
    }
    if (!matchingNode?.deviceAddress) {
      throw new Error(`Could not find ${roomCode || 'the active room'} over Bluetooth. Scan near its ESP32 and try again.`);
    }
    setActiveSession((current) => (
      current?.sessionId === (session?.sessionId || session?.id)
        ? { ...current, deviceAddress: matchingNode.deviceAddress }
        : current
    ));
    return matchingNode.deviceAddress;
  }, [discoveredNodes]);

  const refreshQueueCount = useCallback(async () => {
    setOfflineQueueCount(await getOfflineQueueCount());
  }, []);

  useEffect(() => {
    void refreshQueueCount();
  }, [refreshQueueCount]);

  const startSession = async () => {
    if (!selectedCourse || !selectedBeacon || !selectedNode?.deviceAddress) {
      setError('Choose a course and room, then scan and connect to its Vidyut ESP32.');
      return;
    }
    if (!selectedBeacon.is_active || !selectedBeacon.beacon_code) {
      setError('The selected room beacon must be active and provisioned before attendance can start.');
      return;
    }
    setLoading('start');
    setError('');
    setNotice('');
    let startedSession = null;
    try {
      const response = await apiFetch(`${apiUrl}/api/attendance-v2/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'CLASS',
          course_id: selectedCourse.id,
          beacon_id: selectedBeacon.id,
          ...(selectedGroup ? {
            department: selectedGroup.department,
            year: selectedGroup.year,
            division: selectedGroup.division,
          } : {}),
          duration_minutes: 5,
        }),
      });
      const responseData = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(responseData.detail || `Session start failed (${response.status}).`);
      const nestedActivation = responseData.activation
        && typeof responseData.activation === 'object'
        && !Array.isArray(responseData.activation)
        ? responseData.activation
        : {};
      const activation = { ...responseData, ...nestedActivation };
      const sessionId = activation.session_id || activation.id || responseData.session_id || responseData.id;
      const signedActivation = {
        id: sessionId,
        session_id: sessionId,
        beacon_id: activation.beacon_id,
        room_code: activation.room_code,
        session_nonce: activation.session_nonce,
        ble_nonce: activation.ble_nonce,
        expires_at: activation.expires_at,
        started_at: activation.started_at || responseData.started_at,
        room_sig: activation.room_sig,
        activation_sig: activation.activation_sig || activation.room_sig,
      };
      const bleActivationPayload = buildRoomActivationPayload(signedActivation);
      if (
        !sessionId
        || !signedActivation.beacon_id
        || !signedActivation.room_code
        || !signedActivation.session_nonce
        || !signedActivation.ble_nonce
        || !signedActivation.started_at
        || !signedActivation.expires_at
        || !signedActivation.room_sig
        || !signedActivation.activation_sig
      ) {
        throw new Error('The server did not return a complete signed room activation.');
      }
      startedSession = signedActivation;
      await writeReverseBeaconActivation({
        deviceAddress: selectedNode.deviceAddress,
        activationPayload: bleActivationPayload,
        minRssi: -80,
      });
      setActiveSession({
        ...signedActivation,
        sessionId,
        roomId: signedActivation.room_code,
        courseCode: selectedCourse.code,
        courseTitle: selectedCourse.title,
        section: selectedGroup?.division || '',
        deviceAddress: selectedNode.deviceAddress,
        startedAt: Date.parse(signedActivation.started_at || new Date().toISOString()),
      });
      setNotice(`Attendance started in ${signedActivation.room_code}.`);
      await queryClient.invalidateQueries({ queryKey });
    } catch (startError) {
      if (startedSession?.id) {
        try {
          const closeResponse = await apiFetch(
            `${apiUrl}/api/attendance-v2/sessions/${encodeURIComponent(startedSession.id)}/close`,
            { method: 'POST' },
          );
          if (!closeResponse.ok) {
            const closeData = await closeResponse.json().catch(() => ({}));
            throw new Error(closeData.detail || `Session rollback failed (${closeResponse.status}).`);
          }
        } catch (closeError) {
          setError(`${startError.message} The server session could not be rolled back: ${closeError.message}`);
          setLoading('');
          return;
        }
      }
      setError(startError.message || 'Could not start attendance on the room device.');
    } finally {
      setLoading('');
    }
  };

  const syncRoomBatch = async () => {
    const sessionId = effectiveSession?.sessionId || effectiveSession?.session_id || effectiveSession?.id;
    const roomCode = effectiveSession?.room_code || effectiveSession?.roomId;
    const sessionNonce = effectiveSession?.session_nonce;
    if (!sessionId || !roomCode || !sessionNonce) {
      setError('The active session is missing its signed room activation. Refresh the session and try again.');
      return;
    }
    setLoading('sync');
    setError('');
    setNotice('');
    try {
      const deviceAddress = await resolveRoomDeviceAddress(effectiveSession);
      const batch = await readReverseBeaconBatch({
        deviceAddress,
        sessionId,
        sessionNonce,
        minRssi: -80,
      });
      if (!Array.isArray(batch.detections) || !batch.detections.length) {
        setNotice('No verified student detections are waiting in this room.');
        return;
      }
      const payload = {
        session_id: sessionId,
        room_code: roomCode,
        started_at: effectiveSession?.started_at || effectiveSession?.startedAt
          ? new Date(effectiveSession.started_at || effectiveSession.startedAt).toISOString()
          : undefined,
        session_nonce: sessionNonce,
        esp_batch_sig: batch.esp_batch_sig,
        detections: batch.detections,
      };
      const body = JSON.stringify(payload);
      const enqueue = async () => {
        await enqueueOfflineMutation({
          url: `${apiUrl}${SYNC_BATCH_PATH}`,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        });
        await acknowledgeReverseBeaconBatch({
          deviceAddress,
          sessionId,
          sessionNonce,
          batchAckSig: batch.esp_batch_sig,
          minRssi: -80,
        });
        await refreshQueueCount();
      };

      if (navigator.onLine === false) {
        await enqueue();
        setNotice(`Saved ${batch.detections.length} detections on this phone for sync when online.`);
        return;
      }
      let response;
      try {
        response = await apiFetch(`${apiUrl}${SYNC_BATCH_PATH}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          suppressNetworkErrorBanner: true,
        });
      } catch (networkError) {
        if (!(networkError instanceof TypeError) && navigator.onLine !== false) throw networkError;
        await enqueue();
        setNotice(`Saved ${batch.detections.length} detections on this phone for sync when online.`);
        return;
      }
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status >= 500) {
          await enqueue();
          setNotice(`Server unavailable. Saved ${batch.detections.length} detections for retry.`);
          return;
        }
        throw new Error(result.detail || `Batch sync failed (${response.status}).`);
      }
      await acknowledgeReverseBeaconBatch({
        deviceAddress,
        sessionId,
        sessionNonce,
        batchAckSig: batch.esp_batch_sig,
        minRssi: -80,
      });
      await refreshQueueCount();
      await queryClient.invalidateQueries({ queryKey });
      await refetch();
      setNotice(
        `Synced ${result.synced_count} students; ${result.already_present_count} already present; ${result.skipped_count} skipped.`,
      );
    } catch (syncError) {
      setError(syncError.message || 'Room batch sync failed.');
    } finally {
      setLoading('');
    }
  };

  const resendRoomActivation = async () => {
    const sessionId = effectiveSession?.sessionId || effectiveSession?.session_id || effectiveSession?.id;
    const roomCode = effectiveSession?.room_code || effectiveSession?.roomId;
    const activationPayload = buildRoomActivationPayload(effectiveSession);
    if (
      !sessionId
      || !roomCode
      || !activationPayload?.session_nonce
      || !effectiveSession?.beacon_id
      || !activationPayload?.ble_nonce
      || !activationPayload?.started_at
      || !activationPayload?.expires_at
      || !activationPayload?.room_sig
      || !(effectiveSession?.activation_sig || activationPayload?.room_sig)
    ) {
      setError('The active session does not include a complete signed room activation.');
      return;
    }
    setLoading('activation');
    setError('');
    setNotice('');
    try {
      const deviceAddress = await resolveRoomDeviceAddress(effectiveSession);
      await writeReverseBeaconActivation({
        deviceAddress,
        activationPayload,
        minRssi: -80,
      });
      setNotice(`Room activation resent to ${roomCode}.`);
    } catch (activationError) {
      setError(activationError.message || 'Could not resend the room activation.');
    } finally {
      setLoading('');
    }
  };

  const closeSession = async () => {
    const sessionId = effectiveSession?.sessionId || effectiveSession?.session_id || effectiveSession?.id;
    if (!sessionId) return;
    setLoading('close');
    setError('');
    try {
      const response = await apiFetch(
        `${apiUrl}/api/attendance-v2/sessions/${encodeURIComponent(sessionId)}/close`,
        { method: 'POST' },
      );
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.detail || `Could not close the session (${response.status}).`);
      if (effectiveSession?.course_id) setCourseId(effectiveSession.course_id);
      if (effectiveSession?.beacon_id) setBeaconId(effectiveSession.beacon_id);
      if (effectiveSession?.department && effectiveSession?.year && effectiveSession?.division) {
        setGroupKey(`${effectiveSession.department}|${effectiveSession.year}|${effectiveSession.division}`);
      }
      setActiveSession(null);
      queryClient.setQueryData(queryKey, (current) => current && ({
        ...current,
        sessions: (current.sessions || []).filter(
          (session) => (session.session_id || session.id) !== sessionId,
        ),
      }));
      setNotice(`Attendance session closed. ${Number(result.present_count || 0)} present.`);
      await queryClient.invalidateQueries({ queryKey });
    } catch (closeError) {
      setError(closeError.message || 'Could not close the attendance session.');
    } finally {
      setLoading('');
    }
  };

  const openSessionForRoom = sessions.find((session) => (
    (session.session_id || session.id) === (effectiveSession?.sessionId || effectiveSession?.id)
  ));
  const presentCount = Number(openSessionForRoom?.present_count ?? effectiveSession?.present_count ?? 0);
  const effectiveRoomName = effectiveSession?.room_code || effectiveSession?.roomId || selectedBeacon?.name;

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18 }}
      className="mx-auto grid w-full max-w-2xl min-w-0 box-border gap-4 px-4 pb-8"
    >
      <nav
        className="grid w-full grid-cols-3 gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1"
        aria-label="Faculty attendance sections"
        role="tablist"
      >
        {[
          { id: 'sessions', label: 'Sessions' },
          { id: 'subjects', label: 'Subjects' },
          { id: 'reports', label: 'Reports' },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            className={`min-w-0 truncate rounded-lg px-2 py-2 text-xs font-semibold ${
              activeTab === item.id
                ? 'bg-[var(--bg-canvas)] text-[var(--text-primary)] shadow-sm'
                : 'text-[var(--text-secondary)]'
            }`}
            aria-selected={activeTab === item.id}
            onClick={() => setActiveTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      {activeTab === 'sessions' && (
        <Card className="ptm-card w-full max-w-full min-w-0 box-border rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="flex min-w-0 items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="ptm-section-title mb-0">Reverse BLE Attendance</h2>
            <p className="ptm-list-sub mt-2">
              Activate the ESP32 and collect signed detections without room Wi-Fi.
            </p>
          </div>
          <StatusPill
            className="shrink-0 whitespace-nowrap"
            tone={navigator.onLine === false ? 'warning' : 'success'}
          >
            {navigator.onLine === false ? 'Offline queue ready' : 'Online'}
          </StatusPill>
        </div>
        {error && <div className="ptm-alert-error mt-3" role="alert">{error}</div>}
        {notice && <div className="ptm-alert-success mt-3" role="status">{notice}</div>}
        {setupErrorMessage && (
          <div className="ptm-alert-error mt-3 flex flex-wrap items-center justify-between gap-2" role="alert">
            <span>
              {portalData
                ? `Some attendance details could not be loaded: ${setupErrorMessage}`
                : `Attendance setup could not be loaded: ${setupErrorMessage}`}
            </span>
            <Button
              type="button"
              variant="secondary"
              onClick={retrySetup}
              disabled={retryingSetup}
            >
              {retryingSetup ? 'Retrying…' : 'Retry'}
            </Button>
          </div>
        )}

        {!effectiveSession ? (
          <>
            {setupDone && !assignedCourses.length && !portalData?.endpointErrors?.courses && (
              <p className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-sm text-[var(--text-secondary)]" role="status">
                No courses assigned to your faculty account yet. Ask Dean/Admin to assign a course and room.
              </p>
            )}
            <div className="mt-4 grid gap-3">
              <label className="grid gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                Course
                <select
                  className="box-border min-h-11 w-full max-w-full min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3"
                  value={courseId}
                  onChange={(event) => setCourseId(event.target.value)}
                >
                  <option value="">Select a course</option>
                  {assignedCourses.map((course) => (
                    <option key={course.id} value={course.id}>{course.code} · {course.title}</option>
                  ))}
                </select>
              </label>
              <label className="grid gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                Section
                <select
                  className="box-border min-h-11 w-full max-w-full min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3"
                  value={groupKey}
                  onChange={(event) => setGroupKey(event.target.value)}
                >
                  <option value="">Use the selected course roster</option>
                  {groups.map((group) => {
                    const key = `${group.department}|${group.year}|${group.division}`;
                    return (
                      <option key={key} value={key}>
                        {group.department} · {group.year} · {group.division} ({group.student_count})
                      </option>
                    );
                  })}
                </select>
              </label>
              <label className="grid gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                Room
                <select
                  className="box-border min-h-11 w-full max-w-full min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3"
                  value={beaconId}
                  onChange={(event) => setBeaconId(event.target.value)}
                >
                  <option value="">Select a room</option>
                  {beacons.map((beacon) => (
                    <option key={beacon.id} value={beacon.id}>{beacon.name}</option>
                  ))}
                </select>
              </label>
              <div className="box-border w-full max-w-full min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-[var(--text-primary)]">Room ESP32</p>
                    <p className="mt-1 break-words text-[11px] text-[var(--text-secondary)]">
                      {selectedNode ? `${selectedNode.room_id} · ${selectedNode.rssi ?? 'Signal available'} dBm` : 'Scan for the selected room device.'}
                    </p>
                  </div>
                  <Button
                    className="shrink-0 whitespace-nowrap"
                    type="button"
                    variant="secondary"
                    onClick={refreshNodes}
                    disabled={loading !== ''}
                  >
                    <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                    {loading === 'scan' ? 'Scanning…' : 'Scan'}
                  </Button>
                </div>
              </div>
            </div>
            <Button
              type="button"
              className="mt-4 w-full"
              onClick={startSession}
              disabled={loading !== '' || !selectedCourse || !selectedBeacon || !selectedNode}
            >
              {loading === 'start' ? 'Starting…' : 'Start Attendance'}
            </Button>
          </>
        ) : (
          <div className="mt-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4">
            <div className="flex min-w-0 items-center justify-between gap-3">
              <span className="inline-flex min-w-0 items-center gap-2 text-sm font-semibold text-emerald-700 dark:text-emerald-300">
                <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-500" />
                <span className="truncate">LIVE · {effectiveRoomName}</span>
              </span>
              <StatusPill className="shrink-0 whitespace-nowrap" tone="success">
                Present: {presentCount}
              </StatusPill>
            </div>
            <p className="mt-4 text-sm font-semibold text-[var(--text-primary)]">
              {effectiveSession.courseCode || effectiveSession.course_code || 'Attendance'}
              {' · '}
              {effectiveSession.courseTitle || effectiveSession.course_title || 'Class attendance'}
            </p>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              {effectiveSession.section || effectiveSession.division || 'Course roster'}
              {' · '}
              {user?.full_name || user?.name || 'Faculty'}
            </p>
            <Button
              type="button"
              className="mt-4 w-full"
              onClick={syncRoomBatch}
              disabled={loading !== ''}
            >
              <CloudUpload className="mr-2 h-4 w-4" />
              {loading === 'sync' ? 'Syncing room batch…' : 'Sync Room Batch'}
            </Button>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                className="text-xs font-semibold text-[var(--text-secondary)] underline-offset-4 hover:underline disabled:opacity-50"
                onClick={resendRoomActivation}
                disabled={loading !== ''}
              >
                {loading === 'activation' ? 'Re-sending…' : 'Re-send Room Activation'}
              </button>
              <Button
                type="button"
                variant="secondary"
                onClick={closeSession}
                disabled={loading !== ''}
              >
                {loading === 'close' ? 'Closing…' : 'Close Session'}
              </Button>
            </div>
          </div>
        )}
        {offlineQueueCount > 0 && (
          <div className="mt-3 flex items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs">
            <span className="inline-flex items-center gap-2 text-amber-800 dark:text-amber-300">
              <WifiOff className="h-4 w-4" />
              {offlineQueueCount} batch{offlineQueueCount === 1 ? '' : 'es'} waiting to sync
            </span>
            <Button
              type="button"
              variant="secondary"
              onClick={async () => {
                await replayOfflineQueue();
                await refreshQueueCount();
                await refetch();
              }}
            >
              Retry
            </Button>
          </div>
        )}
        <p className="mt-3 text-[10px] text-[var(--text-secondary)]">
          Room activation and detection transfer use local BLE. Internet is only needed to create sessions and submit batches.
        </p>
        </Card>
      )}

      {activeTab === 'subjects' && (
        <Card className="ptm-card w-full max-w-full min-w-0 box-border rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <h2 className="ptm-section-title">Subjects</h2>
          <div className="mt-3 grid gap-2">
            {assignedCourses.map((course) => (
              <div
                key={course.id}
                className="flex min-w-0 flex-col gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <span className="font-semibold text-[var(--text-primary)]">{course.code}</span>
                <span className="min-w-0 break-words text-sm text-[var(--text-secondary)]">{course.title}</span>
              </div>
            ))}
            {!assignedCourses.length && !initialLoading && (
              <p className="text-sm text-[var(--text-secondary)]">
                No courses assigned to your faculty account yet. Ask Dean/Admin to assign a course and room.
              </p>
            )}
          </div>
          {setupErrorMessage && (
            <div className="ptm-alert-error mt-3 flex flex-wrap items-center justify-between gap-2" role="alert">
              <span>Attendance setup could not be loaded: {setupErrorMessage}</span>
              <Button
                type="button"
                variant="secondary"
                onClick={retrySetup}
                disabled={retryingSetup}
              >
                {retryingSetup ? 'Retrying…' : 'Retry'}
              </Button>
            </div>
          )}
        </Card>
      )}

      {activeTab === 'reports' && <FacultyAttendanceReports apiUrl={apiUrl} showEmailSettings={!adminView} />}
      {(initialLoading || retryingSetup) && (
        <p className="text-xs text-[var(--text-secondary)]" role="status">
          Loading attendance setup…
        </p>
      )}
    </motion.div>
  );
}
