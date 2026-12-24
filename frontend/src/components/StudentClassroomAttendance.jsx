import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import {
  FileDown,
} from 'lucide-react';
import { apiFetch } from '../api';
import { readSwrCache, writeSwrCache } from '../utils/swrCache';
import { AttendanceCheckIn } from './AttendanceOnlyPortals';
import { StatusPill } from './ui/DesignSystem';
import { ShimmerSkeleton } from './ui/primitives';

const OPEN_SESSIONS_CACHE_KEY = 'classroom_ble_student_open_sessions_v1';

export default function StudentClassroomAttendance({
  user,
  apiUrl,
  initialOpenSessions = [],
  focusedSession = null,
  classSummary = [],
  onOpenDailyReport = null,
}) {
  const [openSessions, setOpenSessions] = useState(() => (
    initialOpenSessions?.length
      ? initialOpenSessions
      : (readSwrCache(OPEN_SESSIONS_CACHE_KEY)?.data || [])
  ));
  useEffect(() => {
    if (Array.isArray(initialOpenSessions) && initialOpenSessions.length > 0) {
      setOpenSessions(initialOpenSessions);
    }
  }, [initialOpenSessions]);
  const queryClient = useQueryClient();
  const bleQueryKey = useMemo(
    () => ['student', 'classroom-ble', user?.user_id || 'anon', apiUrl],
    [apiUrl, user?.user_id],
  );
  const [activeCheckInSession, setActiveCheckInSession] = useState(null);
  const [waitingForSyncSessionId, setWaitingForSyncSessionId] = useState('');
  const [broadcastStatus, setBroadcastStatus] = useState(null);
  const [history, setHistory] = useState(() => readSwrCache('classroom_ble_student_history_v1')?.data?.records || []);
  const [historyCachedOffline, setHistoryCachedOffline] = useState(false);
  const [error, setError] = useState('');

  const { refetch: refetchBleData, isFetching: fetchingBleData, data: bleData } = useQuery({
    queryKey: bleQueryKey,
    enabled: Boolean(apiUrl),
    refetchInterval: 4000,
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
        const cachedSessions = readSwrCache(OPEN_SESSIONS_CACHE_KEY, { maxAgeMs: 86400000 })?.data;
        let sessionList = Array.isArray(cachedSessions) ? cachedSessions : [];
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

  useEffect(() => {
    if (!bleData) return;
    setHistory(bleData.records || []);
    setHistoryCachedOffline(false);
    if (Array.isArray(bleData.sessions)) setOpenSessions(bleData.sessions);
  }, [bleData]);

  const loadHistoryAndSessions = useCallback(async () => {
    const cachedHistory = readSwrCache('classroom_ble_student_history_v1', { maxAgeMs: 60000 });
    const cachedSessions = readSwrCache(OPEN_SESSIONS_CACHE_KEY, { maxAgeMs: 30000 });
    const res = await refetchBleData();
    if (res.data) {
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
  useEffect(() => {
    void loadHistoryAndSessions();
  }, [loadHistoryAndSessions]);
  useEffect(() => {
    void import('../utils/faceBiometrics')
      .then((mod) => mod.prewarmFaceLandmarker?.())
      .catch(() => {});
  }, []);

  const onlineLiveSessions = useMemo(() => {
    const list = (openSessions || [])
      .filter((session) => session.scope === 'CLASS')
      .map((session) => ({ session }));
    if (focusedSession?.id) {
      list.sort((a, b) => (a.session.id === focusedSession.id ? -1 : b.session.id === focusedSession.id ? 1 : 0));
    }
    return list;
  }, [focusedSession, openSessions]);

  const subjectStats = useMemo(() => {
    const seenIds = new Set();
    const seenCodes = new Set();
    return (Array.isArray(classSummary) ? classSummary : [])
      .filter((course) => {
        const courseId = String(course.course_id || course.id || '').trim().toUpperCase();
        const courseCode = String(course.course_code || '').trim().toUpperCase();
        if ((courseId && seenIds.has(courseId)) || (courseCode && seenCodes.has(courseCode))) {
          return false;
        }
        if (courseId) seenIds.add(courseId);
        if (courseCode) seenCodes.add(courseCode);
        return true;
      })
      .map((course) => {
        const attended = Number(course.present_count || 0);
        const total = Number(course.total_sessions || 0);
        const pct = total > 0 ? (attended / total) * 100 : 100;
        const needed = total > 0 && pct < 75 ? Math.max(1, Math.ceil((0.75 * total - attended) / 0.25)) : 0;
        const buffer = total > 0 && pct >= 75 ? Math.max(0, Math.floor((attended - 0.75 * total) / 0.75)) : 0;
        const status = pct < 75 ? 'rose' : pct < 80 ? 'amber' : 'safe';
        return {
          id: course.course_id || course.id || course.course_code,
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
      <div className="flex items-center justify-between gap-3 pt-1">
        <div>
          <h2 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">Attendance</h2>
        </div>
        {historyCachedOffline && (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-semibold text-amber-700 dark:text-amber-400">
            Offline / cached
          </span>
        )}
      </div>

      {error && <div className="ptm-alert-error mb-0" role="alert">{error}</div>}

      {onlineLiveSessions.length > 0 ? (
        <div className="flex flex-col gap-3">
          {onlineLiveSessions.map(({ session }) => {
            const isPresent = String(session.attendance_status || '').toUpperCase() === 'PRESENT';
            const isActiveCheckIn = activeCheckInSession?.id === session.id;
            const isBroadcasting = isActiveCheckIn && broadcastStatus?.stage === 'advertising';
            const isWaitingForSync = waitingForSyncSessionId === session.id && !isPresent;
            const roomName = session.room_code || session.beacon?.name || 'Room';
            const statusLabel = isPresent
              ? 'Present'
              : isBroadcasting
                ? 'Broadcasting…'
                : isWaitingForSync
                  ? 'Waiting for sync'
                  : 'Ready';
            const statusTone = isPresent ? 'success' : 'warning';
            return (
              <section
                key={session.id}
                className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                    <span className="relative flex h-2.5 w-2.5 shrink-0">
                      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-40" />
                      <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500" />
                    </span>
                    <span className="truncate">LIVE · {roomName}</span>
                  </div>
                  <StatusPill tone={statusTone}>{statusLabel}</StatusPill>
                </div>

                <div className="mt-4 min-w-0">
                  <p className="truncate text-sm font-semibold text-[var(--text-primary)]">
                    {session.course_code || 'Class'} · {session.course_title || 'Class attendance'}
                  </p>
                  <p className="mt-1 truncate text-xs text-[var(--text-secondary)]">
                    {session.faculty_name || 'Faculty'}
                  </p>
                </div>

                {isActiveCheckIn ? (
                  <AttendanceCheckIn
                    apiUrl={apiUrl}
                    session={activeCheckInSession}
                    user={user}
                    autoStart
                    onBleStatusChange={setBroadcastStatus}
                    onClose={() => {
                      setActiveCheckInSession(null);
                      setBroadcastStatus(null);
                    }}
                    onDone={() => {
                      setWaitingForSyncSessionId(session.id);
                      setActiveCheckInSession(null);
                      setBroadcastStatus(null);
                      void queryClient.invalidateQueries({ queryKey: bleQueryKey });
                      void loadHistoryAndSessions();
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setError('');
                      setBroadcastStatus(null);
                      setActiveCheckInSession(session);
                    }}
                    disabled={isPresent || isWaitingForSync}
                    className="mt-5 flex min-h-12 w-full items-center justify-center rounded-full bg-[#0F172A] px-5 text-sm font-semibold text-white transition-all hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-55 dark:bg-emerald-500 dark:text-slate-950"
                  >
                    {isPresent ? 'Present' : isWaitingForSync ? 'Waiting for sync' : 'Mark Present'}
                  </button>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <p className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-sm text-[var(--text-secondary)]">
          No active class session.
        </p>
      )}

      {/* Subject-Wise 75% Attendance Tracker */}
      {subjectStats.length > 0 && (
        <div id="subject-tracker-card" className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col gap-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">Subject Attendance</h3>
            </div>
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
                <div key={sub.id || sub.code} className="flex flex-col gap-1.5">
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
                    <span className={`font-semibold ${noteColor}`}>
                      {sub.attended}/{sub.total} classes · {sub.note}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
          {onOpenDailyReport && (
            <button
              type="button"
              onClick={onOpenDailyReport}
              className="mt-1 flex min-h-10 w-full items-center justify-center gap-2 rounded-xl text-xs font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
            >
              <FileDown className="w-3.5 h-3.5" />
              <span>Daily personal report</span>
            </button>
          )}
        </div>
      )}

      {/* Synced Classroom History */}
      <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 flex flex-col gap-3">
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
          <p className="text-xs text-[var(--text-secondary)]">No synced sessions yet</p>
        )}
      </div>

    </motion.div>
  );
}
