import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import { ArrowLeft, Radio, RefreshCw, WifiOff } from 'lucide-react';
import { apiFetch } from '../api';
import { flushOfflineQueue, getOfflineQueueCount } from '../utils/offlineQueue';
import {
  acknowledgeReverseBeaconBatch,
  addClassroomBleListener,
  scanClassroomBeacons,
  startBatchReadyListener,
  stopBatchReadyListener,
  writeReverseBeaconActivation,
  readReverseBeaconBatch,
} from '../utils/classroomBle';
import { Button, Card, StatusPill } from './ui/DesignSystem';
import { ListRowSkeleton } from './SkeletonLoader';
import { FacultyAttendanceReports } from './AttendanceOnlyPortals';
import { shortRollTileLabel } from './attendance-only/SessionCards';
import { downloadPdf, localDateString } from './attendance-only/attendanceApi';

const FACULTY_QUERY_INTERVAL_MS = 4000;
const SESSION_DURATION_MINUTES = 10;
const PENDING_ATT_PREFIX = 'pending_att_';

function countActiveBeacons(mask) {
  const normalized = (Number(mask) || 0) & 0x07;
  if (normalized === 0) return 1;
  let count = 0;
  for (let bit = 0; bit < 3; bit += 1) {
    if ((normalized & (1 << bit)) !== 0) count += 1;
  }
  return count;
}

function formatCountdown(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const mins = String(Math.floor(safe / 60)).padStart(2, '0');
  const secs = String(safe % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function listPendingAttendancePayloads() {
  const items = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(PENDING_ATT_PREFIX)) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      try {
        const payload = JSON.parse(raw);
        if (payload && typeof payload === 'object') {
          items.push({ key, sessionId: key.slice(PENDING_ATT_PREFIX.length), payload });
        }
      } catch {
        // Ignore corrupted entries rather than blocking other pending submissions.
      }
    }
  } catch {
    // localStorage unavailable.
  }
  return items;
}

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
  const [pendingCompletionsCount, setPendingCompletionsCount] = useState(() => listPendingAttendancePayloads().length);
  const [completedSessionId, setCompletedSessionId] = useState('');
  const [downloadingReport, setDownloadingReport] = useState(false);
  const [syncRetrying, setSyncRetrying] = useState(false);
  const [beaconsMask, setBeaconsMask] = useState(1);
  const [remainingSeconds, setRemainingSeconds] = useState(SESSION_DURATION_MINUTES * 60);
  const [sessionPanelMode, setSessionPanelMode] = useState('grid');
  const [rosterFilter, setRosterFilter] = useState('ABSENT');
  const [rosterSearch, setRosterSearch] = useState('');
  const [activationStatus, setActivationStatus] = useState('idle');
  const [activationMessage, setActivationMessage] = useState('');
  const autoCompletedSessionsRef = useRef(new Set());
  const completingSessionRef = useRef(false);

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
    setPendingCompletionsCount(listPendingAttendancePayloads().length);
  }, []);

  useEffect(() => {
    const handleQueueChanged = () => void refreshQueueCount();
    window.addEventListener('vidyut-offline-queue-changed', handleQueueChanged);
    return () => window.removeEventListener('vidyut-offline-queue-changed', handleQueueChanged);
  }, [refreshQueueCount]);

  const submitCompletionPayload = useCallback(async (sessionId, payload) => {
    const response = await apiFetch(
      `${apiUrl}/api/attendance/sessions/${encodeURIComponent(sessionId)}/complete`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        suppressNetworkErrorBanner: true,
      },
    );
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(result.detail || `Attendance completion failed (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return result;
  }, [apiUrl]);

  const flushPendingCompletions = useCallback(async () => {
    if (!apiUrl || navigator.onLine === false) return 0;
    const pendingItems = listPendingAttendancePayloads();
    if (!pendingItems.length) {
      setPendingCompletionsCount(0);
      return 0;
    }
    let flushedCount = 0;
    for (const item of pendingItems) {
      const targetSessionId = item.payload?.session_id || item.sessionId;
      if (!targetSessionId) continue;
      try {
        await submitCompletionPayload(targetSessionId, item.payload);
        localStorage.removeItem(item.key);
        flushedCount += 1;
      } catch (err) {
        if (err?.status && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
          localStorage.removeItem(item.key);
        }
      }
    }
    setPendingCompletionsCount(listPendingAttendancePayloads().length);
    if (flushedCount > 0) {
      await queryClient.invalidateQueries({ queryKey });
      await refetch();
      setNotice(`Auto-submitted ${flushedCount} pending offline attendance session${flushedCount === 1 ? '' : 's'}.`);
    }
    return flushedCount;
  }, [apiUrl, queryClient, queryKey, refetch, submitCompletionPayload]);

  const flushAndRefreshSync = useCallback(async ({ refreshSetup = true } = {}) => {
    if (navigator.onLine === false) return;
    setSyncRetrying(true);
    try {
      await flushOfflineQueue();
      await flushPendingCompletions();
      await refreshQueueCount();
      if (refreshSetup) await refetch();
    } catch (syncError) {
      setError(syncError.message || 'Could not synchronize attendance updates.');
    } finally {
      setSyncRetrying(false);
    }
  }, [flushPendingCompletions, refetch, refreshQueueCount]);

  useEffect(() => {
    void refreshQueueCount();
    void flushAndRefreshSync({ refreshSetup: false });
    const handleOnline = () => void flushAndRefreshSync();
    const handleVisibility = () => {
      if (!document.hidden) void flushAndRefreshSync();
    };
    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibility);
    let appStateListener = null;
    let cancelled = false;
    if (Capacitor.isNativePlatform?.()) {
      void import('@capacitor/app').then(({ App }) => App.addListener('appStateChange', ({ isActive }) => {
        if (isActive) void flushAndRefreshSync();
      })).then((listener) => {
        if (cancelled) void listener.remove();
        else appStateListener = listener;
      }).catch((listenerError) => {
        setError(listenerError.message || 'Could not register attendance resume synchronization.');
      });
    }
    return () => {
      cancelled = true;
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibility);
      void appStateListener?.remove?.();
    };
  }, [flushAndRefreshSync, refreshQueueCount]);

  useEffect(() => {
    if (!effectiveSession && offlineQueueCount + pendingCompletionsCount === 0) return undefined;
    const timer = window.setInterval(() => {
      if (!document.hidden) void flushAndRefreshSync();
    }, 12000);
    return () => window.clearInterval(timer);
  }, [effectiveSession, flushAndRefreshSync, offlineQueueCount, pendingCompletionsCount]);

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
    setActivationStatus('activating');
    setActivationMessage('Sending signed activation to beacon…');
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
          duration_minutes: SESSION_DURATION_MINUTES,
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
      const activationResult = await writeReverseBeaconActivation({
        deviceAddress: selectedNode.deviceAddress,
        activationPayload: bleActivationPayload,
        minRssi: -80,
      });
      setActivationStatus('activated');
      setActivationMessage('Beacon Activated ✓');
      setBeaconsMask(Number(activationResult?.beacons_mask || 1));
      setRemainingSeconds(SESSION_DURATION_MINUTES * 60);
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
      setNotice(`Attendance started in ${signedActivation.room_code} (10-minute session).`);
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
      setActivationStatus('failed');
      setActivationMessage('Activation Failed — Tap Re-send Room Activation');
      setError(startError.message || 'Could not start attendance on the room device.');
    } finally {
      setLoading('');
    }
  };

  const endAndSubmitNow = useCallback(async ({
    stopChain = true,
    trigger = 'manual',
  } = {}) => {
    const sessionId = effectiveSession?.sessionId || effectiveSession?.session_id || effectiveSession?.id;
    const roomCode = effectiveSession?.room_code || effectiveSession?.roomId;
    const sessionNonce = effectiveSession?.session_nonce;
    if (!sessionId || !roomCode || !sessionNonce) {
      setError('The active session is missing its signed room activation. Refresh the session and try again.');
      return;
    }
    if (completingSessionRef.current) return;
    completingSessionRef.current = true;
    autoCompletedSessionsRef.current.add(sessionId);
    setLoading('submit');
    setError('');
    setNotice('');
    let timedOut = false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      completingSessionRef.current = false;
      setLoading('');
      setError('Attendance submission timed out after 20 seconds. Retry when the connection is available.');
    }, 20000);
    try {
      const deviceAddress = await resolveRoomDeviceAddress(effectiveSession);
      if (timedOut) return;
      let batch;
      try {
        batch = await readReverseBeaconBatch({
          deviceAddress,
          sessionId,
          sessionNonce,
          minRssi: -80,
          stopChain,
        });
      } catch (batchError) {
        const batchErrorMsg = String(batchError?.message || '');
        const activationPayload = buildRoomActivationPayload(effectiveSession);
        if (
          /SESSION_NOT_ACTIVE|not active on this board/i.test(batchErrorMsg)
          && activationPayload?.session_nonce
          && activationPayload?.ble_nonce
          && activationPayload?.room_sig
        ) {
          setActivationStatus('activating');
          setActivationMessage('Re-syncing room activation before batch offload…');
          try {
            await writeReverseBeaconActivation({
              deviceAddress,
              activationPayload,
              minRssi: -80,
            });
            if (timedOut) return;
            setActivationStatus('activated');
            setActivationMessage('Beacon Activated ✓');
            batch = await readReverseBeaconBatch({
              deviceAddress,
              sessionId,
              sessionNonce,
              minRssi: -80,
              stopChain,
            });
          } catch (reactivateError) {
            setActivationStatus('failed');
            setActivationMessage('Activation Failed — Tap Re-send Room Activation');
            throw new Error(
              `Activation Failed — Tap Re-send Room Activation (${reactivateError?.message || batchErrorMsg}).`,
            );
          }
        } else {
          throw batchError;
        }
      }
      if (timedOut) return;
      const resolvedMask = Number(batch.beacons_mask ?? beaconsMask ?? 1);
      setBeaconsMask(resolvedMask);
      const detections = Array.isArray(batch.detections) ? batch.detections : [];
      const payload = {
        session_id: sessionId,
        room_code: roomCode,
        started_at: effectiveSession?.started_at || effectiveSession?.startedAt
          ? new Date(effectiveSession.started_at || effectiveSession.startedAt).toISOString()
          : undefined,
        session_nonce: sessionNonce,
        esp_batch_sig: batch.esp_batch_sig,
        beacons_mask: resolvedMask,
        detections,
      };

      // Always persist pulled batch locally before attempting network submission.
      localStorage.setItem(`${PENDING_ATT_PREFIX}${sessionId}`, JSON.stringify(payload));
      setPendingCompletionsCount(listPendingAttendancePayloads().length);

      try {
        await acknowledgeReverseBeaconBatch({
          deviceAddress,
          sessionId,
          sessionNonce,
          batchAckSig: batch.esp_batch_sig,
          minRssi: -80,
        });
      } catch {
        // Ignore if beacon already disconnected; payload is safely persisted in localStorage.
      }
      if (timedOut) return;

      await stopBatchReadyListener().catch(() => {});

      const clearSessionUi = () => {
        if (effectiveSession?.course_id) setCourseId(effectiveSession.course_id);
        if (effectiveSession?.beacon_id) setBeaconId(effectiveSession.beacon_id);
        if (effectiveSession?.department && effectiveSession?.year && effectiveSession?.division) {
          setGroupKey(`${effectiveSession.department}|${effectiveSession.year}|${effectiveSession.division}`);
        }
        setActiveSession(null);
        setCompletedSessionId(sessionId);
        queryClient.setQueryData(queryKey, (current) => current && ({
          ...current,
          sessions: (current.sessions || []).filter(
            (item) => (item.session_id || item.id) !== sessionId,
          ),
        }));
      };

      if (navigator.onLine === false) {
        clearSessionUi();
        setNotice(
          `Saved ${detections.length} detection${detections.length === 1 ? '' : 's'} offline. Will auto-submit when internet returns.`,
        );
        return;
      }

      try {
        const result = await submitCompletionPayload(sessionId, payload);
        if (timedOut) return;
        localStorage.removeItem(`${PENDING_ATT_PREFIX}${sessionId}`);
        setPendingCompletionsCount(listPendingAttendancePayloads().length);
        clearSessionUi();
        await queryClient.invalidateQueries({ queryKey });
        await refetch();
        const present = Number(result.present_count ?? 0);
        const absent = Number(result.absent_count ?? 0);
        setNotice(
          `${trigger === 'auto' ? 'Session auto-submitted' : 'Attendance submitted'}: ${present} present, ${absent} absent.`,
        );
        return;
      } catch (networkError) {
        const isRetriable = navigator.onLine === false
          || networkError instanceof TypeError
          || (networkError?.status && networkError.status >= 500);
        if (isRetriable) {
          clearSessionUi();
          setNotice(
            `Saved ${detections.length} detection${detections.length === 1 ? '' : 's'} locally. Will auto-submit when internet returns.`,
          );
          return;
        }
        throw networkError;
      }
    } catch (submitError) {
      if (trigger !== 'manual') {
        autoCompletedSessionsRef.current.delete(sessionId);
      }
      setError(submitError.message || 'Could not pull and submit classroom attendance.');
    } finally {
      window.clearTimeout(timeoutId);
      completingSessionRef.current = false;
      setLoading('');
    }
  }, [
    beaconsMask,
    effectiveSession,
    queryClient,
    queryKey,
    refetch,
    resolveRoomDeviceAddress,
    submitCompletionPayload,
  ]);

  useEffect(() => {
    const sessionId = effectiveSession?.sessionId || effectiveSession?.session_id || effectiveSession?.id;
    if (!sessionId) {
      setRemainingSeconds(SESSION_DURATION_MINUTES * 60);
      return undefined;
    }

    const computeRemaining = () => {
      const expiresMs = effectiveSession?.expires_at ? Date.parse(effectiveSession.expires_at) : NaN;
      const fallbackEndMs = (
        effectiveSession?.startedAt
        || (effectiveSession?.started_at ? Date.parse(effectiveSession.started_at) : Date.now())
      ) + SESSION_DURATION_MINUTES * 60 * 1000;
      const targetMs = Number.isFinite(expiresMs) ? expiresMs : fallbackEndMs;
      return Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
    };

    const initial = computeRemaining();
    setRemainingSeconds(initial);
    if (initial === 0 && !autoCompletedSessionsRef.current.has(sessionId)) {
      void endAndSubmitNow({ stopChain: true, trigger: 'auto' });
    }

    const timer = window.setInterval(() => {
      const next = computeRemaining();
      setRemainingSeconds(next);
      if (next <= 0 && !autoCompletedSessionsRef.current.has(sessionId)) {
        window.clearInterval(timer);
        void endAndSubmitNow({ stopChain: true, trigger: 'auto' });
      }
    }, 1000);

    return () => window.clearInterval(timer);
  }, [effectiveSession, endAndSubmitNow]);

  useEffect(() => {
    const sessionId = effectiveSession?.sessionId || effectiveSession?.session_id || effectiveSession?.id;
    if (!sessionId) return undefined;

    let batchReadyHandle = null;
    let chainStatusHandle = null;
    let cancelled = false;

    const attachListeners = async () => {
      batchReadyHandle = await addClassroomBleListener('batchReady', (event) => {
        if (cancelled) return;
        if (event?.session_id && event.session_id !== sessionId) return;
        if (event?.beacons_mask != null) {
          setBeaconsMask(Number(event.beacons_mask));
        }
        if (!autoCompletedSessionsRef.current.has(sessionId)) {
          void endAndSubmitNow({ stopChain: false, trigger: 'auto' });
        }
      });
      chainStatusHandle = await addClassroomBleListener('chainStatus', (event) => {
        if (cancelled) return;
        if (event?.session_id && event.session_id !== sessionId) return;
        if (event?.beacons_mask != null) {
          setBeaconsMask(Number(event.beacons_mask));
        }
      });
      if (effectiveSession?.deviceAddress) {
        const status = await startBatchReadyListener({
          deviceAddress: effectiveSession.deviceAddress,
          minRssi: -80,
        }).catch(() => null);
        if (!cancelled && status?.beacons_mask != null) {
          setBeaconsMask(Number(status.beacons_mask));
        }
      }
    };

    void attachListeners();

    return () => {
      cancelled = true;
      void batchReadyHandle?.remove?.();
      void chainStatusHandle?.remove?.();
      void stopBatchReadyListener().catch(() => {});
    };
  }, [effectiveSession, endAndSubmitNow]);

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
    setActivationStatus('activating');
    setActivationMessage('Sending signed activation to beacon…');
    let timedOut = false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      setLoading('');
      setActivationStatus('failed');
      setActivationMessage('Activation timed out — retry when the room device is reachable.');
      setError('Room activation timed out after 20 seconds.');
    }, 20000);
    try {
      const deviceAddress = await resolveRoomDeviceAddress(effectiveSession);
      if (timedOut) return;
      await writeReverseBeaconActivation({
        deviceAddress,
        activationPayload,
        minRssi: -80,
      });
      if (timedOut) return;
      setActivationStatus('activated');
      setActivationMessage('Beacon Activated ✓');
      setNotice(`Room activation resent to ${roomCode}.`);
    } catch (activationError) {
      setActivationStatus('failed');
      setActivationMessage('Activation Failed — Tap Re-send Room Activation');
      setError(activationError.message || 'Could not resend the room activation.');
    } finally {
      window.clearTimeout(timeoutId);
      setLoading('');
    }
  };

  const openSessionForRoom = sessions.find((session) => (
    (session.session_id || session.id) === (effectiveSession?.sessionId || effectiveSession?.id)
  ));
  const effectiveSessionId = effectiveSession?.sessionId || effectiveSession?.session_id || effectiveSession?.id || '';
  const { data: sessionDetail, isLoading: rosterLoading } = useQuery({
    queryKey: ['faculty', 'session-detail', effectiveSessionId, apiUrl],
    enabled: Boolean(apiUrl && effectiveSessionId),
    refetchInterval: FACULTY_QUERY_INTERVAL_MS,
    queryFn: ({ signal }) => getJson(
      apiUrl,
      `/api/attendance-v2/sessions/${encodeURIComponent(effectiveSessionId)}`,
      { signal },
    ),
  });
  const rosterStudents = useMemo(() => (
    Array.isArray(sessionDetail?.students)
      ? sessionDetail.students
      : Array.isArray(effectiveSession?.students)
        ? effectiveSession.students
        : []
  ), [effectiveSession?.students, sessionDetail?.students]);
  const rosterPresentCount = rosterStudents.filter((student) => student.status === 'PRESENT').length;
  const rosterAbsentCount = rosterStudents.filter((student) => student.status !== 'PRESENT').length;
  const rosterManualCount = rosterStudents.filter(
    (student) => student.status === 'PRESENT' && student.method === 'MANUAL_OVERRIDE',
  ).length;
  const filteredRosterStudents = useMemo(() => {
    const query = rosterSearch.trim().toLowerCase();
    return rosterStudents.filter((student) => {
      const isPresent = student.status === 'PRESENT';
      if (rosterFilter === 'PRESENT' && !isPresent) return false;
      if (rosterFilter === 'ABSENT' && isPresent) return false;
      if (!query) return true;
      return (
        String(student.roll_no || '').toLowerCase().includes(query)
        || String(student.student_name || '').toLowerCase().includes(query)
        || String(student.student_id || '').toLowerCase().includes(query)
      );
    });
  }, [rosterFilter, rosterSearch, rosterStudents]);

  const submitManualOverride = useCallback(async (session, item, reason = 'Faculty manual mark') => {
    const targetSessionId = session?.sessionId || session?.session_id || session?.id || effectiveSessionId;
    if (!targetSessionId || !item?.student_id) return;
    const nextStatus = item.status === 'PRESENT' ? 'ABSENT' : 'PRESENT';
    const rollDisplay = item.roll_no || item.student_id;
    const detailKey = ['faculty', 'session-detail', targetSessionId, apiUrl];
    const previousDetail = queryClient.getQueryData(detailKey);
    if (previousDetail?.students) {
      queryClient.setQueryData(detailKey, {
        ...previousDetail,
        students: previousDetail.students.map((student) => (
          student.student_id === item.student_id
            ? { ...student, status: nextStatus, method: 'MANUAL_OVERRIDE', override_reason: reason }
            : student
        )),
      });
    }
    setError('');
    setNotice(`${rollDisplay} marked ${nextStatus === 'PRESENT' ? 'Present' : 'Absent'}`);
    try {
      const response = await apiFetch(`${apiUrl}/api/attendance-v2/sessions/${encodeURIComponent(targetSessionId)}/override`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          student_id: item.student_id,
          status: nextStatus,
          reason,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.detail || `Manual override failed (${response.status}).`);
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: detailKey }),
        queryClient.invalidateQueries({ queryKey }),
      ]);
    } catch (overrideError) {
      if (previousDetail) {
        queryClient.setQueryData(detailKey, previousDetail);
      }
      setNotice('');
      setError(overrideError.message || 'Could not save the manual attendance override.');
    }
  }, [apiUrl, effectiveSessionId, queryClient, queryKey]);

  const presentCount = Number(
    sessionDetail?.present_count
    ?? openSessionForRoom?.present_count
    ?? effectiveSession?.present_count
    ?? rosterPresentCount
    ?? 0,
  );
  const activeBeaconCount = countActiveBeacons(beaconsMask);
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
        {setupErrorMessage && !(portalData && (effectiveSession || sessions.length > 0)) && (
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
              <div className="w-full max-w-full min-w-0 border-t border-[var(--border-subtle)] pt-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-[var(--text-primary)]">Room ESP32</p>
                    <p className="mt-1 break-words text-[11px] tabular-nums text-[var(--text-secondary)]">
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
          <div className="av-live-session-shell mt-4">
            <header className="av-live-navy-header">
              <div className="av-live-navy-top">
                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    className="av-live-hero-back"
                    onClick={() => setSessionPanelMode((mode) => (mode === 'list' ? 'grid' : 'list'))}
                    aria-label={sessionPanelMode === 'list' ? 'Switch to Roll Grid' : 'Switch to Student List'}
                  >
                    <ArrowLeft size={16} />
                  </button>
                  <span className="av-live-timer-pill">
                    <i className="av-live-timer-dot" />
                    Live · <span className="av-tabular">{formatCountdown(remainingSeconds)}</span>
                  </span>
                </div>
                <button
                  type="button"
                  className="av-live-view-switch"
                  onClick={resendRoomActivation}
                  disabled={loading !== ''}
                >
                  {loading === 'activation' ? 'Re-sending…' : 'Re-send Activation'}
                </button>
              </div>
              <p className="av-live-context-label">
                {effectiveSession.section || effectiveSession.division || effectiveSession.courseCode || effectiveSession.course_code || 'Course roster'}
                {' · '}
                {effectiveRoomName || 'Classroom'}
              </p>
              <div className="mt-1 flex flex-wrap items-baseline justify-between gap-2">
                <div className="av-live-big-counter">
                  <strong className="av-tabular">{rosterStudents.length ? rosterPresentCount : presentCount}</strong>
                  <span className="av-tabular">/ {rosterStudents.length} present</span>
                </div>
                <span className="rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-semibold tabular-nums text-slate-200">
                  <Radio className="mr-1 inline h-3 w-3" />
                  {activeBeaconCount}/3 Beacons Active
                </span>
              </div>
              <div
                className="av-live-bar-track"
                role="progressbar"
                aria-valuenow={rosterStudents.length ? Math.round((rosterPresentCount / rosterStudents.length) * 100) : 0}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <span
                  style={{
                    width: `${rosterStudents.length ? Math.round((rosterPresentCount / rosterStudents.length) * 100) : 0}%`,
                  }}
                />
              </div>
              <span className="sr-only">LIVE · {effectiveRoomName}</span>
            </header>

            <div className="av-live-body">
              {activationStatus !== 'idle' && (
                <div
                  role="status"
                  className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs font-semibold ${
                    activationStatus === 'failed'
                      ? 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-text)]'
                      : activationStatus === 'activated'
                        ? 'border-[var(--status-ok-border)] bg-[var(--status-ok-bg)] text-[var(--status-ok-text)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]'
                  }`}
                >
                  <span>{activationMessage}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  {effectiveSession.courseCode || effectiveSession.course_code || 'Attendance'}
                  {' · '}
                  {effectiveSession.courseTitle || effectiveSession.course_title || 'Class attendance'}
                </span>
              </div>

              <input
                type="search"
                className="box-border min-h-10 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)]"
                placeholder="Search by roll number or name..."
                value={rosterSearch}
                onChange={(event) => setRosterSearch(event.target.value)}
                aria-label="Search by roll number or name"
              />

              <div className="av-dual-toggle" role="tablist" aria-label="Session control views">
                <button
                  type="button"
                  role="tab"
                  aria-selected={sessionPanelMode === 'grid'}
                  className={sessionPanelMode === 'grid' ? 'is-active' : ''}
                  onClick={() => setSessionPanelMode('grid')}
                >
                  Roll Grid
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={sessionPanelMode === 'list'}
                  className={sessionPanelMode === 'list' ? 'is-active' : ''}
                  onClick={() => setSessionPanelMode('list')}
                >
                  Student List
                </button>
              </div>

              {sessionPanelMode === 'grid' ? (
                <div className="grid gap-3">
                  <div className="av-live-grid-stats">
                    <div className="av-live-grid-count">
                      <strong className="av-tabular">{rosterPresentCount}</strong>
                      <span className="av-tabular">of {rosterStudents.length} present</span>
                    </div>
                    <div className="av-live-grid-pills">
                      <span className="av-pill-absent av-tabular">{rosterAbsentCount} absent</span>
                      <span className="av-pill-manual av-tabular">{rosterManualCount} marked by you</span>
                    </div>
                  </div>
                  <div className="av-live-grid-legend">
                    <span><i className="is-present" /> Present</span>
                    <span><i className="is-absent" /> Absent</span>
                    <span><i className="is-manual" /> Manual</span>
                    <small>Tap to change</small>
                  </div>
                  {rosterLoading && !rosterStudents.length && (
                    <div className="p-2"><ListRowSkeleton count={3} /></div>
                  )}
                  {rosterStudents.length > 0 && (
                    <div className="av-roll-matrix" role="grid" aria-label="Manual Attendance Roster Grid">
                      {rosterStudents.filter((student) => {
                        const query = rosterSearch.trim().toLowerCase();
                        if (!query) return true;
                        return (
                          String(student.roll_no || '').toLowerCase().includes(query)
                          || String(student.student_name || '').toLowerCase().includes(query)
                          || String(student.student_id || '').toLowerCase().includes(query)
                        );
                      }).map((student, idx) => {
                        const isPresent = student.status === 'PRESENT';
                        const isManual = isPresent && student.method === 'MANUAL_OVERRIDE';
                        const stateClass = isManual ? 'is-manual' : isPresent ? 'is-present' : 'is-absent';
                        const rollDisplay = student.roll_no || student.student_id;
                        return (
                          <button
                            type="button"
                            key={`${effectiveSessionId}-${rollDisplay}-${idx}`}
                            className={`av-roll-tile av-tabular ${stateClass}`}
                            title={`${rollDisplay} · ${student.student_name || 'Student'}`}
                            aria-label={isPresent
                              ? `Mark ${rollDisplay} absent`
                              : `Manual mark present ${rollDisplay}`}
                            disabled={!student.student_id}
                            onClick={() => student.student_id && void submitManualOverride(effectiveSession, student)}
                          >
                            {shortRollTileLabel(rollDisplay, idx)}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {!rosterLoading && !rosterStudents.length && (
                    <p className="p-3 text-xs text-[var(--text-secondary)]">
                      No students are enrolled in this session roster yet.
                    </p>
                  )}
                </div>
              ) : (
                <div className="grid gap-3">
                  <div className="av-live-section-row">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3>Absent so far · <span className="av-tabular">{rosterAbsentCount}</span></h3>
                      <div className="flex items-center gap-1" role="group" aria-label="Filter manual attendance roster">
                        {[
                          { id: 'ABSENT', label: 'Absent' },
                          { id: 'ALL', label: 'All' },
                          { id: 'PRESENT', label: 'Present' },
                        ].map((chip) => (
                          <button
                            type="button"
                            key={chip.id}
                            onClick={() => setRosterFilter(chip.id)}
                            className={`rounded-full px-2.5 py-1 text-[11px] font-semibold tabular-nums transition ${
                              rosterFilter === chip.id
                                ? 'bg-[var(--accent-primary)] text-[var(--accent-primary-ink)]'
                                : 'border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]'
                            }`}
                          >
                            {chip.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <span>Tap to mark manually</span>
                  </div>
                  <div className="av-live-absent-card">
                    {rosterLoading && !rosterStudents.length && (
                      <div className="p-3"><ListRowSkeleton count={3} /></div>
                    )}
                    {filteredRosterStudents.map((student, idx) => {
                      const isPresent = student.status === 'PRESENT';
                      const rollDisplay = student.roll_no || student.student_id;
                      return (
                        <div
                          className="av-live-absent-row"
                          key={`${effectiveSessionId}-${rollDisplay}-${idx}`}
                        >
                          <span className="av-live-roll av-tabular">{rollDisplay}</span>
                          <span className="av-live-name">
                            {student.student_name || student.student_id || 'Student'}
                          </span>
                          {student.student_id && (
                            <button
                              type="button"
                              className={`av-mark-present-btn${isPresent ? ' is-present' : ''}`}
                              aria-label={isPresent
                                ? `Mark ${rollDisplay} absent`
                                : `Manual mark present ${rollDisplay}`}
                              onClick={() => void submitManualOverride(effectiveSession, student)}
                            >
                              {isPresent ? 'Present ✓' : 'Mark present'}
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {!rosterLoading && !filteredRosterStudents.length && (
                      <p className="p-3 text-xs text-[var(--text-secondary)]">
                        {rosterStudents.length ? 'No students match this filter.' : 'No students are enrolled in this session roster yet.'}
                      </p>
                    )}
                  </div>
                </div>
              )}

              <div className="pt-1">
                <button
                  type="button"
                  className="av-end-pdf-btn"
                  disabled={loading !== ''}
                  onClick={() => void endAndSubmitNow({ stopChain: true, trigger: 'manual' })}
                >
                  {loading === 'submit' ? 'Ending & Submitting…' : 'End Class & Submit'}
                </button>
              </div>
            </div>
          </div>
        )}
        {!effectiveSession && completedSessionId && (
          <Button
            type="button"
            className="mt-3 w-full"
            disabled={downloadingReport}
            onClick={async () => {
              setDownloadingReport(true);
              setError('');
              try {
                await downloadPdf(
                  apiUrl,
                  `/reports/session/${encodeURIComponent(completedSessionId)}.pdf`,
                  `${localDateString()}-class-attendance.pdf`,
                );
              } catch (downloadError) {
                setError(downloadError.message || 'Could not download the session PDF.');
              } finally {
                setDownloadingReport(false);
              }
            }}
          >
            {downloadingReport ? 'Downloading…' : 'Download Session PDF'}
          </Button>
        )}
        {(offlineQueueCount + pendingCompletionsCount) > 0 && (
          <div className="mt-3 flex items-center justify-between gap-3 rounded-[var(--radius-md)] border border-[var(--status-warn-border)] bg-[var(--status-warn-bg)] p-3 text-xs">
            <span className="inline-flex items-center gap-2 tabular-nums text-[var(--status-warn-text)]">
              <WifiOff className="h-4 w-4" />
              {offlineQueueCount + pendingCompletionsCount} session{(offlineQueueCount + pendingCompletionsCount) === 1 ? '' : 's'} waiting to sync
            </span>
            <Button
              type="button"
              variant="secondary"
              disabled={syncRetrying}
              onClick={() => void flushAndRefreshSync()}
            >
              {syncRetrying ? 'Syncing…' : 'Retry'}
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
          <div className="mt-3 divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
            {assignedCourses.map((course) => (
              <div
                key={course.id}
                className="flex min-w-0 flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <span className="font-semibold text-[var(--text-primary)]">{course.code}</span>
                <span className="min-w-0 break-words text-sm text-[var(--text-secondary)]">{course.title}</span>
              </div>
            ))}
            {!assignedCourses.length && !initialLoading && (
              <p className="py-3 text-sm text-[var(--text-secondary)]">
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
      {(initialLoading || retryingSetup) && <ListRowSkeleton count={3} />}
    </motion.div>
  );
}
