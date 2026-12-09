import React, { lazy, Suspense, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  ArrowLeft,
  Bell,
  BluetoothConnected,
  Calendar,
  Camera,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Compass,
  ExternalLink,
  Image,
  Info,
  MapPin,
  Megaphone,
  MoreVertical,
  Plus,
  RefreshCw,
  Settings,
  ShieldCheck,
  Target,
  Ticket,
  Trash2,
  Users,
  UserRound,
  XCircle,
} from 'lucide-react';
import { apiFetch, switchToNextApiRoute } from '../api';
import { getCached, setCached } from '../cache';
import { readSwrCache, writeSwrCache } from '../utils/swrCache';
import { getHostelOptions, inferHostelWing } from '../hostelOptions';
import { isEventCompleted } from '../eventUtils';
import { ListRowSkeleton } from './SkeletonLoader';
import { StudentAttendance as StudentAttendanceV2 } from './AttendanceOnlyPortals';
import StudentClassroomAttendance from './StudentClassroomAttendance';
import usePortalBackNavigation from '../hooks/usePortalBackNavigation';
import { safeExternalUrl } from '../utils/html';
import { Button, ProgressBar, Sidebar, TabBar } from './ui/DesignSystem';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  ThemeSwitcher,
} from './ui/primitives';

const StudentBiometricAttendancePanel = lazy(() =>
  import('./StudentSecurityServices').then((module) => ({ default: module.StudentBiometricAttendancePanel }))
);
const StudentLeavePassPanel = lazy(() =>
  import('./StudentSecurityServices').then((module) => ({ default: module.StudentLeavePassPanel }))
);

function getPassNavigationIntent() {
  const params = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
  const values = ['mode', 'type', 'pass', 'tab', 'screen']
    .map((key) => params.get(key)?.toLowerCase().replace(/[_-]+/g, ' '))
    .filter(Boolean);
  const leaveIntent = params.has('leave')
    || values.some((value) => ['leave', 'leave pass', 'home leave', 'hostel leave'].includes(value));
  const outpassIntent = params.has('outpass')
    || values.some((value) => ['outpass', 'day out', 'day outpass', 'day out pass'].includes(value));
  return {
    opensPasses: leaveIntent || outpassIntent,
    mode: leaveIntent ? 'Home Leave' : 'Day Outpass'
  };
}

function formatWingLabel(wing, fallback = '') {
  const value = String(wing || '').trim();
  if (!value) return fallback;
  return /^wing\b/i.test(value) ? value : `Wing ${value}`;
}

function StudentOverflowMenu({ open, onToggle, onNavigate }) {
  const items = [
    { id: 'clubs', label: 'Campus & Clubs', Icon: Compass },
    { id: 'notices', label: 'Notice Board', Icon: Megaphone },
    { id: 'profile', label: 'My Profile', Icon: UserRound },
    { id: 'settings', label: 'Settings', Icon: Settings },
  ];

  return (
    <div className="relative">
      <button
        type="button"
        aria-label="More options"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={onToggle}
        className="inline-flex h-10 w-10 items-center justify-center rounded-full text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        <MoreVertical size={21} strokeWidth={1.75} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-[calc(100%+8px)] z-[230] min-w-[190px] rounded-2xl border border-[#E2E8F0] bg-white py-1.5 shadow-lg dark:border-[#1E293B] dark:bg-[#111827]"
        >
          {items.map(({ id, label, Icon: ItemIcon }) => (
            <button
              key={id}
              type="button"
              role="menuitem"
              onClick={() => onNavigate(id)}
              className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left text-[13px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)]"
            >
              <ItemIcon size={17} strokeWidth={1.75} className="text-[var(--text-secondary)]" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function StudentPortal({ user, apiUrl, onUserUpdate, onLogout, modules, collegeName, collegeLogo }) {
  const safeUser = user || {};
  const cKey = `complaints_${safeUser.user_id}`;
  const dKey = `departments_${safeUser.hostel_block}`;
  const leavePassKey = `digital_leave_passes_${safeUser.college_id || 'college'}_${safeUser.user_id || 'student'}`;

  const [initialPassMode] = useState(() => getPassNavigationIntent().mode);
  const [page, setPage] = useState(() => (
    (() => {
      const intent = getPassNavigationIntent();
      if (intent.opensPasses && modules?.gate_outpass === true) return 'leave_pass';
      return modules?.attendance === true && new URLSearchParams(window.location.search).has('attendance')
        ? 'attendance'
        : 'home';
    })()
  ));
  const [dataLoading, setDataLoading] = useState(false);
  const [syncProgress, setSyncProgress] = useState(0);
  const leavePassVersionRef = useRef(0);
  const attendanceLogVersionRef = useRef(0);
  const [complaints, setComplaints] = useState(() => getCached(cKey) || []);
  const complaintsRef = useRef(complaints);
  const complaintVersionRef = useRef(0);
  const [departments, setDepartments] = useState(() => getCached(dKey) || []);
  const [events, setEvents] = useState(() => getCached('events') || []);
  const eventsRef = useRef(events);
  const eventVersionRef = useRef(0);
  const [clubs, setClubs] = useState(() => getCached('clubs') || []);
  const [notices, setNotices] = useState(() => getCached('notices') || []);
  const [ads, setAds] = useState([]);
  const uid = safeUser.user_id || 'me';
  const attSummaryKey = `att_v2_summary_${uid}`;
  const attHostelKey = `att_v2_hostel_${uid}`;
  const attSessionsKey = `att_v2_open_sessions_${uid}`;
  const [homeClassSummary, setHomeClassSummary] = useState(() => getCached(attSummaryKey) || []);
  const [homeHostelHistory, setHomeHostelHistory] = useState(() => getCached(attHostelKey) || null);
  const [homeOpenSessions, setHomeOpenSessions] = useState(() => getCached(attSessionsKey) || []);
  const [leavePasses, setLeavePasses] = useState(() => getCached(leavePassKey) || []);
  const [attendanceLogs, setAttendanceLogs] = useState([]);
  const [msg, setMsg] = useState(null);

  const [selectedTicket, setSelectedTicket] = useState(null);
  const [selectedEvent, setSelectedEvent] = useState(null);
  const [selectedClub, setSelectedClub] = useState(null);
  const [clubSubView, setClubSubView] = useState('hub');
  const [selectedNotice, setSelectedNotice] = useState(null);
  const [selectedLiveSession, setSelectedLiveSession] = useState(null);
  const [notificationsDrawerOpen, setNotificationsDrawerOpen] = useState(false);
  const [deviceCertOpen, setDeviceCertOpen] = useState(false);
  const [ticketDrawerItem, setTicketDrawerItem] = useState(null);
  const [complaintFilter, setComplaintFilter] = useState('Open');
  const [campusTab, setCampusTab] = useState('clubs');
  const [heroModePref, setHeroModePref] = useState(() => (typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'online'));
  const [attachedPhotoName, setAttachedPhotoName] = useState('');
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [settingsReturnPage, setSettingsReturnPage] = useState('home');
  const [deviceEnrollmentRequested, setDeviceEnrollmentRequested] = useState(false);

  const handleStudentBack = useCallback(() => {
    if (page === 'settings') {
      setPage(settingsReturnPage);
      return true;
    }
    if (page === 'new_complaint') {
      setPage('my_complaints');
      return true;
    }
    if (page === 'classroom_ble') {
      setPage('home');
      return true;
    }
    if (['attendance', 'attendance_v2', 'leave_pass', 'my_complaints', 'campus', 'profile'].includes(page)) {
      if (page === 'campus' || page === 'profile') setCampusTab('clubs');
      setPage('home');
      return true;
    }
    if (page === 'ticket_detail') {
      setPage('my_complaints');
      return true;
    }
    if (page === 'event_detail') {
      setPage('events_list');
      return true;
    }
    if (page === 'notice_detail') {
      setPage('notices');
      return true;
    }
    if (page === 'notices') {
      setCampusTab('notices');
      setPage('campus');
      return true;
    }
    if (page === 'club_detail') {
      if (clubSubView !== 'hub') {
        setClubSubView('hub');
        return true;
      }
      setPage('clubs_list');
      return true;
    }
    if (page === 'clubs_list' || page === 'events_list' || page === 'calendar') {
      setPage('campus');
      setCampusTab('clubs');
      return true;
    }
    return false;
  }, [page, clubSubView, settingsReturnPage]);
  usePortalBackNavigation(page, setPage, handleStudentBack);

  const [category, setCategory] = useState('ELECTRICITY');
  const [summary, setSummary] = useState('');
  const [description, setDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [deletingTicketId, setDeletingTicketId] = useState(null);
  const [ticketActionId, setTicketActionId] = useState(null);
  const [rsvpPending, setRsvpPending] = useState(false);
  const [feedbackSubmitting, setFeedbackSubmitting] = useState(false);
  const [syncError, setSyncError] = useState('');
  const [offlineCached, setOfflineCached] = useState(false);
  const [profileRequests, setProfileRequests] = useState(() => readSwrCache(`profile_requests_${uid}`)?.data || []);
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileSubmitting, setProfileSubmitting] = useState(false);
  const [profileError, setProfileError] = useState('');
  const [profileRetry, setProfileRetry] = useState(0);
  const [hostelConfig, setHostelConfig] = useState([]);
  const [profileDraft, setProfileDraft] = useState({
    hostel_block: safeUser.hostel_block || '',
    room: safeUser.room || '',
    wing: safeUser.wing || '',
    phone: safeUser.phone || ''
  });

  useEffect(() => {
    if (!dataLoading || syncProgress >= 90) return undefined;
    const timer = window.setTimeout(() => {
      setSyncProgress((current) => Math.min(current + 10, 90));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [dataLoading, syncProgress]);

  const openProfile = () => {
    if (page === 'profile') return;
    const hasProfileCache = Boolean(readSwrCache(`profile_requests_${uid}`));
    setProfileLoading(!hasProfileCache);
    setProfileError('');
    setPage('profile');
  };

  const [feedbackRating, setFeedbackRating] = useState(5);
  const [feedbackReview, setFeedbackReview] = useState('');

  const [calYear, setCalYear] = useState(() => new Date().getFullYear());
  const [calMonth, setCalMonth] = useState(() => new Date().getMonth());
  const [selectedDateStr, setSelectedDateStr] = useState(() => {
    const today = new Date();
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  });

  const updateComplaints = useCallback((updater, isMutation = false) => {
    const next = updater(complaintsRef.current);
    complaintsRef.current = next;
    if (isMutation) complaintVersionRef.current += 1;
    setComplaints(next);
    setCached(cKey, next);
    return next;
  }, [cKey]);

  const updateEvents = useCallback((updater, isMutation = false) => {
    const next = updater(eventsRef.current);
    eventsRef.current = next;
    if (isMutation) eventVersionRef.current += 1;
    setEvents(next);
    setCached('events', next);
    return next;
  }, []);

  const updateLeavePasses = useCallback((next, isMutation = false) => {
    if (isMutation) leavePassVersionRef.current += 1;
    setLeavePasses(next);
    setCached(leavePassKey, next);
  }, [leavePassKey]);

  const updateAttendanceLogs = useCallback((next, isMutation = false) => {
    if (isMutation) attendanceLogVersionRef.current += 1;
    setAttendanceLogs(next);
  }, []);

  const isDayScholar = (safeUser.hostel_block || '').toLowerCase() === 'day scholar';
  const showGrievances = modules?.grievances === true;
  const showEvents = modules?.event_radar === true;
  const showAttendance = modules?.attendance === true;
  const showAttendanceV2 = modules?.class_attendance === true || modules?.hostel_attendance === true;
  const showOutpass = modules?.gate_outpass === true;
  const profileIsDayScholar = (profileDraft.hostel_block || '').toLowerCase() === 'day scholar';
  const profileHostelOptions = getHostelOptions(
    hostelConfig,
    profileDraft.hostel_block,
    safeUser.college_id || safeUser.institute_id
  );
  useEffect(() => {
    const enabled = modules?.class_attendance || modules?.hostel_attendance;
    if (!enabled) return undefined;
    let active = true;
    let inFlight = false;
    let activeController = null;
    let retryTimer = null;
    const loadHomeAttendance = async () => {
      if (inFlight || !active) return;
      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      const hasAttendanceCache = Boolean(
        getCached(attSessionsKey)
        || getCached(attSummaryKey)
        || getCached(attHostelKey)
        || readSwrCache(attSessionsKey)?.data
        || readSwrCache(attSummaryKey)?.data
        || readSwrCache(attHostelKey)?.data
      );
      try {
        const fetchOnce = async (path) => {
          const reqController = new AbortController();
          let timedOut = false;
          const onParentAbort = () => reqController.abort();
          controller.signal.addEventListener('abort', onParentAbort, { once: true });
          const timeoutId = window.setTimeout(() => {
            timedOut = true;
            reqController.abort();
          }, 15000);
          try {
            const response = await apiFetch(`${apiUrl}/api/attendance-v2${path}`, {
              signal: reqController.signal,
              suppressNetworkErrorBanner: true,
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
              const error = new Error(data.detail || `Attendance request failed (${response.status}).`);
              error.status = response.status;
              throw error;
            }
            return data;
          } catch (error) {
            if (timedOut) {
              const timeoutError = new Error('Attendance request timed out.');
              timeoutError.isTimeout = true;
              throw timeoutError;
            }
            throw error;
          } finally {
            window.clearTimeout(timeoutId);
            controller.signal.removeEventListener('abort', onParentAbort);
          }
        };
        const fetchData = async (path) => {
          try {
            return await fetchOnce(path);
          } catch (firstError) {
            const retryable = firstError?.isTimeout || firstError instanceof TypeError || (firstError?.status >= 500);
            if (!active || controller.signal.aborted || firstError?.name === 'AbortError' || !retryable) {
              throw firstError;
            }
            await new Promise((resolve) => window.setTimeout(resolve, 500));
            if (!active || controller.signal.aborted) throw firstError;
            return await fetchOnce(path);
          }
        };
        const requests = [
          fetchData('/student/open-sessions').then((data) => ['sessions', data])
        ];
        if (modules?.class_attendance) {
          requests.push(fetchData('/student/class-summary').then((data) => ['class', data]));
        }
        if (modules?.hostel_attendance) {
          requests.push(fetchData('/student/hostel-history').then((data) => ['hostel', data]));
        }
        const results = await Promise.all(requests);
        if (!active || controller.signal.aborted) return;
        results.forEach(([kind, data]) => {
          if (kind === 'sessions') {
            setHomeOpenSessions(data);
            setCached(attSessionsKey, data);
            writeSwrCache(attSessionsKey, data);
          }
          if (kind === 'class') {
            setHomeClassSummary(data);
            setCached(attSummaryKey, data);
            writeSwrCache(attSummaryKey, data);
          }
          if (kind === 'hostel') {
            setHomeHostelHistory(data);
            setCached(attHostelKey, data);
            writeSwrCache(attHostelKey, data);
          }
        });
        setOfflineCached(false);
        setSyncError((current) => (current.includes('attendance status') ? '' : current));
      } catch (error) {
        if (!active || controller.signal.aborted || error?.name === 'AbortError') return;
        console.error('Student home attendance sync error:', error);
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        const hasFallbackCache = Boolean(
          hasAttendanceCache
          || getCached(cKey)
          || getCached('events')
          || getCached('notices')
          || readSwrCache('student_bootstrap')?.data
        );
        if (hasFallbackCache || isOffline) {
          setOfflineCached(true);
          if (!retryTimer) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              if (active && !document.hidden) void loadHomeAttendance();
            }, 3000);
          }
        } else {
          setSyncError('Could not refresh attendance status. Open Attendance to retry.');
        }
      } finally {
        if (activeController === controller) activeController = null;
        inFlight = false;
      }
    };
    void loadHomeAttendance();
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadHomeAttendance();
    }, 15000);
    return () => {
      active = false;
      window.clearInterval(timer);
      if (retryTimer) window.clearTimeout(retryTimer);
      activeController?.abort();
    };
  }, [apiUrl, attHostelKey, attSessionsKey, attSummaryKey, cKey, modules?.class_attendance, modules?.hostel_attendance]);
  useEffect(() => {
    const enabled = modules?.class_attendance || modules?.hostel_attendance;
    if (!enabled) return undefined;
    if (!['attendance_v2', 'classroom_ble', 'attendance'].includes(page)) return undefined;
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 15000);
    void (async () => {
      try {
        const response = await apiFetch(`${apiUrl}/api/attendance-v2/student/open-sessions`, {
          signal: controller.signal,
          suppressNetworkErrorBanner: true,
        });
        if (!response.ok) return;
        const sessionsData = await response.json().catch(() => null);
        if (!active || controller.signal.aborted || !Array.isArray(sessionsData)) return;
        setHomeOpenSessions(sessionsData);
        setCached(attSessionsKey, sessionsData);
        writeSwrCache(attSessionsKey, sessionsData);
      } catch {
        // Silent background refresh when opening Attendance views.
      } finally {
        window.clearTimeout(timer);
      }
    })();
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [apiUrl, attSessionsKey, modules?.class_attendance, modules?.hostel_attendance, page]);

  const profileWings = profileHostelOptions.find(
    (hostel) => hostel.name.toLowerCase() === profileDraft.hostel_block.toLowerCase()
  )?.wings || [];
  const profileSelectedWing = profileDraft.wing
    || inferHostelWing(profileDraft.room, profileWings);

  const bootstrapRetryRef = useRef(null);
  const loadStudentDataRef = useRef(null);

  // Unified single-call bootstrap loader replacing 6 parallel requests
  const loadStudentData = useCallback(async (options) => {
    const isManualRetry = Boolean(options && typeof options === 'object' && options.manualRetry === true);
    const complaintVersion = complaintVersionRef.current;
    const eventVersion = eventVersionRef.current;
    const leavePassVersion = leavePassVersionRef.current;
    const attendanceLogVersion = attendanceLogVersionRef.current;
    const hasCache = Boolean(
      getCached(cKey)
      || getCached(dKey)
      || getCached('events')
      || getCached('clubs')
      || getCached('notices')
      || getCached(leavePassKey)
      || getCached(attSessionsKey)
      || getCached(attSummaryKey)
      || getCached(attHostelKey)
      || readSwrCache('student_bootstrap')?.data
    );
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (!hasCache) {
      setSyncProgress(0);
      setDataLoading(true);
    }
    setSyncError('');

    try {
      const res = await apiFetch(
        `${apiUrl}/api/portal/bootstrap?role=Student&user_id=${encodeURIComponent(safeUser.user_id || '')}&hostel_block=${encodeURIComponent(safeUser.hostel_block || 'All')}`,
        { suppressNetworkErrorBanner: !isManualRetry || hasCache || isOffline }
      );

      if (res.ok) {
        const d = await res.json();
        writeSwrCache('student_bootstrap', d);
        setOfflineCached(false);

        const fetchedComplaints = d.complaints || [];
        if (complaintVersion === complaintVersionRef.current) {
          updateComplaints(() => fetchedComplaints);
        }

        const fetchedDepts = d.departments || [];
        setDepartments(fetchedDepts);
        setCached(dKey, fetchedDepts);
        if (fetchedDepts.length > 0) {
          setCategory((current) => fetchedDepts.some((department) => department.id === current)
            ? current
            : fetchedDepts[0].id);
        }

        const fetchedEvents = d.events || [];
        if (eventVersion === eventVersionRef.current) {
          updateEvents(() => fetchedEvents);
          setSelectedEvent((current) => current
            ? fetchedEvents.find((event) => event.event_id === current.event_id) || current
            : current);
        }

        const fetchedClubs = d.clubs || [];
        setClubs(fetchedClubs);
        setCached('clubs', fetchedClubs);

        const fetchedNotices = d.notices || [];
        setNotices(fetchedNotices);
        setCached('notices', fetchedNotices);
        setAds(d.ads || []);

        setHostelConfig(d.hostels || []);
        if (leavePassVersion === leavePassVersionRef.current) {
          updateLeavePasses(d.leave_passes || []);
        }
        if (attendanceLogVersion === attendanceLogVersionRef.current) {
          updateAttendanceLogs(d.attendance_logs || []);
        }
        if (d.user?.user_id && d.user.user_id.toUpperCase() === String(safeUser.user_id || '').toUpperCase()) {
          onUserUpdate?.(d.user);
        }
      } else {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.detail || `Portal sync failed (${res.status}).`);
      }
    } catch (error) {
      console.error('Student bootstrap sync error:', error);
      if (hasCache || isOffline) {
        setOfflineCached(true);
        setSyncError('');
        if (!bootstrapRetryRef.current) {
          bootstrapRetryRef.current = window.setTimeout(() => {
            bootstrapRetryRef.current = null;
            void loadStudentDataRef.current?.();
          }, 4000);
        }
      } else {
        setSyncError('Could not refresh campus data. You can retry or switch route.');
      }
    } finally {
      setDataLoading(false);
    }
  }, [apiUrl, safeUser.user_id, safeUser.hostel_block, cKey, dKey, leavePassKey, attSessionsKey, attSummaryKey, attHostelKey, updateComplaints, updateEvents, updateLeavePasses, updateAttendanceLogs, onUserUpdate]);

  useEffect(() => {
    loadStudentDataRef.current = loadStudentData;
    const timer = window.setTimeout(() => void loadStudentData(), 0);
    const handleRouteRetry = () => void loadStudentData();
    window.addEventListener('vidyut-route-retry', handleRouteRetry);
    return () => {
      window.clearTimeout(timer);
      if (bootstrapRetryRef.current) {
        window.clearTimeout(bootstrapRetryRef.current);
        bootstrapRetryRef.current = null;
      }
      window.removeEventListener('vidyut-route-retry', handleRouteRetry);
    };
  }, [loadStudentData]);

  useEffect(() => {
    if (page !== 'profile') return undefined;
    let active = true;
    const controller = new AbortController();
    let timedOut = false;
    const hasProfileCache = Boolean(readSwrCache(`profile_requests_${uid}`)?.data);
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 15000);
    apiFetch(`${apiUrl}/api/profile/requests`, {
      signal: controller.signal,
      suppressNetworkErrorBanner: profileRetry === 0 || hasProfileCache || isOffline,
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.detail || 'Could not load profile change requests.');
        if (!active) return;
        setProfileRequests(data.requests || []);
        writeSwrCache(`profile_requests_${uid}`, data.requests || []);
        if (data.profile) {
          setProfileDraft({
            hostel_block: data.profile.hostel_block || '',
            room: data.profile.room || '',
            wing: data.profile.wing || '',
            phone: data.profile.phone || ''
          });
          onUserUpdate?.(data.profile);
        }
      })
      .catch((error) => {
        if (!active) return;
        if (timedOut || error?.name === 'AbortError') {
          setProfileError('Profile change requests timed out. Check your connection and retry.');
        } else {
          setProfileError(error.message || 'Could not load profile change requests.');
        }
      })
      .finally(() => {
        window.clearTimeout(timeoutId);
        if (active) setProfileLoading(false);
      });
    return () => {
      active = false;
      window.clearTimeout(timeoutId);
      controller.abort();
    };
  }, [apiUrl, page, safeUser.user_id, uid, onUserUpdate, profileRetry]);

  const handleProfileRequest = async (e) => {
    e.preventDefault();
    if (profileSubmitting) return;
    setProfileSubmitting(true);
    setProfileError('');
    try {
      const payload = { hostel_block: profileDraft.hostel_block, phone: profileDraft.phone };
      if (!profileIsDayScholar) {
        payload.room = profileDraft.room;
        payload.wing = profileSelectedWing;
      }
      const res = await apiFetch(`${apiUrl}/api/profile/requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.detail || 'Could not submit your profile change request.');
      setProfileRequests((current) => [data.request, ...current]);
      setMsg('Profile change request sent to your warden.');
    } catch (error) {
      setProfileError(error.message || 'Could not submit your profile change request.');
    } finally {
      setProfileSubmitting(false);
    }
  };

  const handleCreateComplaint = async (e) => {
    e.preventDefault();
    if (submitting) return;
    const savedSummary = summary.trim();
    const savedDesc = description.trim();
    if (!savedSummary || !savedDesc) {
      setMsg('Enter an issue title and description before submitting.');
      return;
    }

    setSubmitting(true);

    const draftId = `draft-${Date.now()}`;
    const draftTicket = {
      ticket_id: draftId,
      summary: savedSummary,
      description: savedDesc,
      status: 'Pending',
      routed_to: category,
      created_at: 'Sending…',
      wing: safeUser.wing || '',
      room: safeUser.room || '',
      syncing: true
    };

    updateComplaints((current) => [draftTicket, ...current], true);
    setSummary('');
    setDescription('');
    setPage('my_complaints');

    try {
      const res = await apiFetch(`${apiUrl}/api/complaints`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          student_id: safeUser.user_id,
          category,
          summary: savedSummary,
          description: savedDesc
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success || !data.ticket?.ticket_id) {
        throw new Error(data.detail || 'Could not submit your grievance.');
      }

      updateComplaints((current) => current.map((ticket) => ticket.ticket_id === draftId
        ? { ...ticket, ...data.ticket, created_at: data.ticket.created_at || 'Just now', syncing: false }
        : ticket));
      setMsg('Grievance submitted successfully.');
    } catch (error) {
      updateComplaints((current) => current.filter((ticket) => ticket.ticket_id !== draftId));
      setSummary(savedSummary);
      setDescription(savedDesc);
      setPage('new_complaint');
      setMsg(error.message || 'Could not submit your grievance. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteComplaint = async (ticketId, e) => {
    e.stopPropagation();
    if (!window.confirm('Delete this duplicate or accidental complaint?')) return;

    const ticket = complaintsRef.current.find((complaint) => complaint.ticket_id === ticketId);
    if (!ticket) return;
    const originalIndex = complaintsRef.current.indexOf(ticket);
    updateComplaints((current) => current.filter((complaint) => complaint.ticket_id !== ticketId), true);
    setDeletingTicketId(ticketId);

    try {
      const res = await apiFetch(`${apiUrl}/api/complaints/delete?ticket_id=${encodeURIComponent(ticketId)}`, {
        method: 'POST'
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.detail || 'Could not delete this complaint.');
      setMsg('Complaint deleted.');
    } catch (error) {
      updateComplaints((current) => {
        const restored = [...current];
        restored.splice(Math.min(originalIndex, restored.length), 0, ticket);
        return restored;
      }, true);
      setMsg(error.message || 'Could not delete this complaint. Please try again.');
    } finally {
      setDeletingTicketId(null);
    }
  };

  const handleVerify = async (ticketId, satisfied) => {
    const nextStatus = satisfied ? 'Completed' : 'Reopened';
    const existing = complaintsRef.current.find((ticket) => ticket.ticket_id === ticketId);
    if (!existing || ticketActionId) return;
    updateComplaints((current) => current.map((ticket) =>
      ticket.ticket_id === ticketId ? { ...ticket, status: nextStatus } : ticket
    ), true);
    setSelectedTicket((current) => current?.ticket_id === ticketId ? { ...current, status: nextStatus } : current);
    setTicketActionId(ticketId);

    try {
      const res = await apiFetch(`${apiUrl}/api/complaints/student-verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket_id: ticketId, satisfied })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.detail || 'Could not update this complaint.');
      setMsg(satisfied ? 'Marked resolved and closed.' : 'Reopened for maintenance.');
      setPage('my_complaints');
    } catch (error) {
      updateComplaints((current) => current.map((ticket) =>
        ticket.ticket_id === ticketId ? existing : ticket
      ), true);
      setSelectedTicket((current) => current?.ticket_id === ticketId ? existing : current);
      setMsg(error.message || 'Could not update this complaint. Please try again.');
    } finally {
      setTicketActionId(null);
    }
  };

  const handleRsvp = async (eventId) => {
    if (rsvpPending) return;
    const event = eventsRef.current.find((item) => item.event_id === eventId) || selectedEvent;
    const currentRsvps = event?.rsvps || [];
    const alreadyIn = currentRsvps.includes(safeUser.user_id);
    const nextRsvps = alreadyIn
      ? currentRsvps.filter((id) => id !== safeUser.user_id)
      : [...currentRsvps, safeUser.user_id];

    const updatedEvent = { ...event, rsvps: nextRsvps };
    setSelectedEvent(updatedEvent);
    updateEvents((current) => current.map((item) => item.event_id === eventId ? updatedEvent : item), true);
    setRsvpPending(true);

    try {
      const res = await apiFetch(`${apiUrl}/api/unicore/events/rsvp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event_id: eventId, student_id: safeUser.user_id })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.detail || 'Could not update your RSVP.');
      const confirmedEvent = { ...updatedEvent, rsvps: data.rsvps || nextRsvps };
      setSelectedEvent(confirmedEvent);
      updateEvents((current) => current.map((item) => item.event_id === eventId ? confirmedEvent : item));
      setMsg(data.message || (alreadyIn ? 'RSVP cancelled.' : 'RSVP confirmed.'));
    } catch (error) {
      setSelectedEvent(event);
      updateEvents((current) => current.map((item) => item.event_id === eventId ? event : item));
      setMsg(error.message || 'Could not update your RSVP. Please try again.');
    } finally {
      setRsvpPending(false);
    }
  };

  const handleFeedback = async (e, eventId) => {
    e.preventDefault();
    if (feedbackSubmitting) return;
    const revText = feedbackReview;
    setFeedbackSubmitting(true);

    try {
      const res = await apiFetch(`${apiUrl}/api/unicore/events/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event_id: eventId,
          rating: feedbackRating,
          review: revText
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.detail || 'Could not submit your review.');
      const reviewedEvent = { ...data.event, feedback_submitted: true };
      setSelectedEvent(reviewedEvent);
      updateEvents((current) => current.map((item) => item.event_id === eventId ? reviewedEvent : item), true);
      setFeedbackReview('');
      setMsg('Review submitted.');
    } catch (error) {
      setMsg(error.message || 'Could not submit your review. Please try again.');
    } finally {
      setFeedbackSubmitting(false);
    }
  };

  const visibleEvents = useMemo(
    () => events.filter((event) => event.status === 'Approved' || event.status === 'Completed'),
    [events]
  );
  const eventsByDate = useMemo(() => {
    const grouped = new Map();
    visibleEvents.forEach((event) => {
      const dayEvents = grouped.get(event.date) || [];
      dayEvents.push(event);
      grouped.set(event.date, dayEvents);
    });
    return grouped;
  }, [visibleEvents]);
  const selectedDateEvents = eventsByDate.get(selectedDateStr) || [];
  const todayDate = new Date();
  const todayKey = `${todayDate.getFullYear()}-${String(todayDate.getMonth() + 1).padStart(2, '0')}-${String(todayDate.getDate()).padStart(2, '0')}`;
  const upcomingEvents = visibleEvents
    .filter((event) => event.date >= todayKey && !isEventCompleted(event))
    .slice(0, 3);
  const classSessionsTotal = homeClassSummary.reduce((total, course) => total + Number(course.total_sessions || 0), 0);
  const classPresentTotal = homeClassSummary.reduce((total, course) => total + Number(course.present_count || 0), 0);
  const classAttendancePercent = classSessionsTotal
    ? Math.round((classPresentTotal / classSessionsTotal) * 100)
    : null;
  const openClassSessions = useMemo(
    () => (homeOpenSessions || []).filter((session) => session.scope === 'CLASS'),
    [homeOpenSessions]
  );
  const latestHomeSession = openClassSessions[0] || homeOpenSessions[0] || null;
  const hostelRecords = homeHostelHistory?.records || [];
  const latestHostelStatus = hostelRecords.length ? hostelRecords[hostelRecords.length - 1].status : '';
  const homeSessionTime = latestHomeSession?.created_at
    ? new Date(latestHomeSession.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';

  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const firstDay = new Date(calYear, calMonth, 1).getDay();
  const daysNum = new Date(calYear, calMonth + 1, 0).getDate();
  const approvedPassesCount = useMemo(
    () => (leavePasses || []).filter((p) => p.status === 'Approved').length,
    [leavePasses]
  );
  const openComplaintsCount = useMemo(
    () => (complaints || []).filter((c) => c.status !== 'Completed').length,
    [complaints]
  );
  const hasUnreadNotifications = notices.length > 0 || openClassSessions.length > 0 || approvedPassesCount > 0;
  const studentNavItems = [
    { id: 'home', label: 'Home', icon: 'home' },
    { id: 'classroom_ble', label: 'Attendance', icon: 'attendance' },
    ...(showOutpass && !isDayScholar ? [{ id: 'leave_pass', label: 'Passes', icon: 'shield', dot: approvedPassesCount > 0 }] : []),
    ...(showGrievances && !isDayScholar ? [
      { id: 'my_complaints', label: 'Complaints', icon: 'file', count: openComplaintsCount }
    ] : []),
    { id: 'campus', label: 'Campus', icon: 'calendar' }
  ];
  const sidebarPage = (
    page === 'ticket_detail' || page === 'new_complaint' ? 'my_complaints'
      : page === 'attendance' || page === 'attendance_v2' ? 'classroom_ble'
        : page === 'event_detail' || page === 'notice_detail' || page === 'club_detail' || page === 'clubs_list' || page === 'events_list' || page === 'notices' || page === 'calendar' || page === 'profile' ? 'campus'
          : page
  );
  const mobileNavItems = [
    { id: 'home', label: 'Home', icon: 'home' },
    { id: 'attendance-shortcut', label: 'Attendance', icon: 'attendance' },
    {
      id: 'leave_pass',
      label: 'Passes',
      icon: 'shield',
      dot: approvedPassesCount > 0,
      disabled: !showOutpass || isDayScholar,
    },
    {
      id: 'requests-shortcut',
      label: 'Complaints',
      icon: 'file',
      disabled: !showGrievances || isDayScholar,
    },
  ];
  const mobileActive = (
    page === 'home' ? 'home'
      : page === 'leave_pass' ? 'leave_pass'
        : ['classroom_ble', 'attendance', 'attendance_v2'].includes(page) ? 'attendance-shortcut'
          : ['new_complaint', 'my_complaints', 'ticket_detail'].includes(page) ? 'requests-shortcut'
            : null
  );
  const handleMobileNav = (tab) => {
    if (tab === 'attendance-shortcut') {
      setPage(showAttendanceV2 ? 'attendance_v2' : showAttendance ? 'attendance' : 'classroom_ble');
    } else if (tab === 'requests-shortcut') {
      setPage('my_complaints');
    } else if (tab === 'leave_pass') {
      setPage('leave_pass');
    } else {
      setPage(tab);
    }
  };
  const openProfileInCampus = () => {
    setCampusTab('profile');
    setPage('campus');
    if (profileRequests.length === 0 && !profileLoading) {
      setProfileRetry((count) => count + 1);
    }
  };
  const openDeviceSetup = () => {
    if (safeUser.biometric_status === 'Locked' || !showAttendanceV2) {
      setDeviceCertOpen(true);
      return;
    }
    setDeviceEnrollmentRequested(true);
    setPage('attendance_v2');
  };
  const handleOverflowNavigation = (destination) => {
    setMoreMenuOpen(false);
    if (destination === 'clubs') {
      setCampusTab('clubs');
      setPage('campus');
    } else if (destination === 'notices') {
      setCampusTab('notices');
      setPage('campus');
    } else if (destination === 'profile') {
      openProfileInCampus();
    } else if (destination === 'settings') {
      setSettingsReturnPage(page);
      setPage('settings');
    }
  };
  const handleNativeBack = () => {
    if (!handleStudentBack()) setPage('home');
    setMoreMenuOpen(false);
  };
  const appBarTitle = page === 'settings'
    ? 'Settings'
    : page === 'leave_pass'
      ? 'Passes'
      : page === 'my_complaints'
        ? 'Complaints'
        : page === 'new_complaint'
          ? 'New Complaint'
          : page === 'profile' || (page === 'campus' && campusTab === 'profile')
            ? 'My Profile'
            : page === 'campus' || page === 'profile'
              ? 'Campus'
              : page === 'ticket_detail'
                ? selectedTicket?.summary || 'Complaint details'
                : page === 'clubs_list'
                  ? 'Clubs & Chapters'
                  : page === 'club_detail'
                    ? selectedClub?.name || 'Club'
                    : page === 'events_list'
                      ? 'Campus Events'
                      : page === 'event_detail'
                        ? selectedEvent?.title || 'Event'
                        : page === 'notices'
                          ? 'Notice Board'
                          : page === 'notice_detail'
                            ? selectedNotice?.title || 'Notice'
                            : page === 'calendar'
                              ? 'Event Calendar'
                              : 'Attendance';
  const greeting = todayDate.getHours() < 12 ? 'Good morning' : todayDate.getHours() < 17 ? 'Good afternoon' : 'Good evening';
  const studentName = safeUser.full_name?.split(' ')[0] || 'there';
  const collegeInitials = (collegeName || 'Vidyut OS')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0])
    .join('')
    .toUpperCase();
  const changeMonth = (offset) => {
    const nextMonth = new Date(calYear, calMonth + offset, 1);
    setCalYear(nextMonth.getFullYear());
    setCalMonth(nextMonth.getMonth());
  };

  return (
    <div className="ptm-shell-layout">
      <Sidebar
        title="Student workspace"
        brand={{ name: collegeName || 'Vidyut OS', initials: collegeInitials, logo: collegeLogo }}
        items={studentNavItems}
        active={sidebarPage}
        onChange={(nextPage) => {
          if (nextPage === 'campus') {
            setCampusTab('clubs');
            setPage('campus');
          } else if (nextPage === 'profile') {
            openProfile();
          } else {
            setPage(nextPage);
          }
        }}
        className="ptm-student-sidebar"
      />

      <div className={page === 'home'
        ? 'ptm-page-wrap ptm-student-home-container mx-auto w-full max-w-[430px] min-h-dvh relative flex flex-col gap-4 pb-28'
        : 'ptm-page-wrap pb-28 mx-auto w-full max-w-[540px] lg:max-w-[760px]'}>
        {msg && <div className="ptm-toast" onClick={() => setMsg(null)}>{msg}</div>}
        {dataLoading && (
          <div className="ptm-sync-progress" role="status" aria-label="Syncing campus updates">
            <span>Syncing campus updates</span>
            <strong>{syncProgress}%</strong>
            <ProgressBar value={syncProgress} label="Campus sync progress" />
          </div>
        )}
        {syncError && !offlineCached && (
          <div className="ptm-sync-note error ptm-sync-note--stack" role="status">
            <span className="ptm-sync-note__text">{syncError}</span>
            <div className="ptm-sync-note__actions">
              <button
                type="button"
                className="ptm-sync-retry"
                onClick={() => {
                  switchToNextApiRoute();
                  void loadStudentData({ manualRetry: true });
                }}
              >
                Switch Route &amp; Retry
              </button>
              <button
                type="button"
                className="ptm-sync-retry"
                onClick={() => void loadStudentData({ manualRetry: true })}
              >
                Retry
              </button>
            </div>
          </div>
        )}
        {page !== 'home' && (
          <header className="ptm-student-appbar">
            <button type="button" className="ptm-student-appbar__back" onClick={handleNativeBack} aria-label="Go back">
              <ArrowLeft size={22} strokeWidth={1.75} />
            </button>
            <h1 className="ptm-student-appbar__title">{appBarTitle}</h1>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                aria-label="Open notices"
                onClick={() => setNotificationsDrawerOpen(true)}
                className="relative inline-flex h-10 w-10 items-center justify-center rounded-full text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              >
                <Bell size={21} strokeWidth={1.75} />
                {hasUnreadNotifications && (
                  <span className="absolute right-2 top-2 h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-[var(--bg-canvas)]" />
                )}
              </button>
              <StudentOverflowMenu
                open={moreMenuOpen}
                onToggle={() => setMoreMenuOpen((open) => !open)}
                onNavigate={handleOverflowNavigation}
              />
            </div>
          </header>
        )}
        <>
            {page === 'home' && (
              <div className="flex flex-col gap-4 pt-1">
                {/* Top Header */}
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <button
                      type="button"
                      onClick={openProfileInCampus}
                      aria-label="Open profile"
                      className="w-10 h-10 rounded-full bg-gradient-to-br from-emerald-500 via-teal-600 to-slate-900 p-[1.5px] shadow-xs shrink-0 active:scale-95 transition-transform"
                    >
                      <div className="w-full h-full rounded-full bg-white dark:bg-[#111827] flex items-center justify-center">
                        <span className="text-xs font-bold tracking-tight text-[var(--text-primary)]">
                          {(safeUser.full_name || 'ST').split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase()}
                        </span>
                      </div>
                    </button>
                    <div className="min-w-0">
                      <p className="text-[11px] font-medium text-[var(--text-secondary)] leading-tight">{greeting},</p>
                      <h1 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)] leading-tight mt-0.5 truncate">
                        {safeUser.full_name || studentName}
                      </h1>
                      <div className="mt-1 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#F1F5F9] dark:bg-[#1E293B] border border-[#E2E8F0] dark:border-[#1E293B]">
                        <span className="text-[10px] font-mono font-medium text-[var(--text-secondary)] tabular-nums">
                          {safeUser.user_id || 'STUDENT'}
                        </span>
                        <span className="text-[10px] text-[var(--text-secondary)]">·</span>
                        <span className="text-[10px] font-medium text-[var(--text-primary)]">
                          {formatWingLabel(safeUser.wing, collegeName || 'Campus')}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      aria-label="Open notices"
                      onClick={() => setNotificationsDrawerOpen(true)}
                      className="relative w-10 h-10 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] active:scale-95 transition-all"
                    >
                      <Bell className="w-[21px] h-[21px]" strokeWidth={1.75} />
                      {hasUnreadNotifications && (
                        <span className="absolute top-2 right-2 w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-[var(--bg-surface)]" />
                      )}
                    </button>
                    <StudentOverflowMenu
                      open={moreMenuOpen}
                      onToggle={() => setMoreMenuOpen((open) => !open)}
                      onNavigate={handleOverflowNavigation}
                    />
                  </div>
                </div>

                {/* Hero Attendance Action Card */}
                <section className="ptm-attendance-hero relative overflow-hidden rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-4">
                  <div
                    className={`pointer-events-none absolute -top-12 -right-12 w-40 h-40 rounded-full blur-2xl transition-colors duration-300 ${
                      heroModePref === 'offline' ? 'bg-amber-500/10 dark:bg-amber-500/15' : 'bg-emerald-500/10 dark:bg-emerald-500/15'
                    }`}
                  />
                  <div className="flex items-center justify-between gap-2 relative z-10">
                    <button
                      type="button"
                      onClick={() => setHeroModePref((m) => (m === 'online' ? 'offline' : 'online'))}
                      title="Toggle Online vs Offline BLE Mode"
                      className={`inline-flex items-center gap-2 px-2.5 py-1 rounded-full border text-[11px] font-medium active:scale-95 transition-all ${
                        heroModePref === 'offline'
                          ? 'bg-amber-500/10 border-amber-500/25 text-amber-700 dark:text-amber-400'
                          : 'bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-400'
                      }`}
                    >
                      <span className="relative flex h-2 w-2">
                        {heroModePref !== 'offline' && (
                          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                        )}
                        <span className={`relative inline-flex rounded-full h-2 w-2 ${heroModePref === 'offline' ? 'bg-amber-500' : 'bg-emerald-500'}`} />
                      </span>
                      <span>{heroModePref === 'offline' ? 'Offline BLE Mode' : (latestHomeSession ? 'Live Class Now' : 'Online · BLE Ready')}</span>
                      <RefreshCw className="w-3 h-3 opacity-70" />
                    </button>

                  </div>

                  <div className="mt-1 relative z-10">
                    <p className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
                      {latestHomeSession ? 'Detected Nearby Session' : 'Classroom Check-In'}
                    </p>
                    <h2 className="mt-1 text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
                      {latestHomeSession?.course_title || latestHomeSession?.course_code || (latestHomeSession ? 'Hostel roll call' : 'Your attendance')}
                    </h2>
                    <p className="mt-0.5 text-xs text-[var(--text-secondary)] tabular-nums">
                      {heroModePref === 'offline'
                        ? 'Offline check-in is ready'
                        : latestHomeSession
                        ? `${latestHomeSession.beacon?.name || latestHomeSession.wing_name || 'Classroom'}${homeSessionTime ? ` · ${homeSessionTime}` : ''}`
                        : 'Tap to verify your classroom BLE beacon'}
                    </p>
                  </div>

                  <div className="grid grid-cols-12 gap-2.5 relative z-10">
                    <button
                      type="button"
                      onClick={() => setPage('classroom_ble')}
                      className="col-span-8 h-11 rounded-xl bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 font-semibold text-xs flex items-center justify-center gap-2 shadow-xs hover:opacity-95 active:scale-[0.98] transition-all px-2"
                    >
                      <BluetoothConnected className="w-4 h-4 shrink-0" />
                      <span>Classroom Check-In (BLE)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setPage(showAttendanceV2 ? 'attendance_v2' : showAttendance ? 'attendance' : 'classroom_ble')}
                      className="col-span-4 h-11 rounded-xl bg-[#F1F5F9] dark:bg-[#1E293B] border border-[#E2E8F0] dark:border-[#1E293B] text-[#0F172A] dark:text-[#F8FAFC] font-medium text-xs flex items-center justify-center hover:opacity-90 active:scale-[0.98] transition-all px-2"
                    >
                      View History
                    </button>
                  </div>
                </section>

                {/* 3-Column Summary Metric Cards (Symmetric Equal-Height Grid) */}
                <div className="grid grid-cols-3 gap-3">
                  <button
                    type="button"
                    onClick={() => setPage('classroom_ble')}
                    className="text-left rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3 flex flex-col justify-between h-[104px] hover:border-slate-300 dark:hover:border-slate-700 active:scale-[0.98] transition-all"
                  >
                    <span className="text-[11px] font-medium text-[var(--text-secondary)] leading-tight">Class</span>
                    <span className="text-lg font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
                      {classAttendancePercent === null ? '—' : `${classAttendancePercent}%`}
                    </span>
                    <span className={`inline-flex items-center self-start max-w-full px-1.5 py-0.5 rounded-md text-[10px] font-semibold tabular-nums whitespace-normal break-words leading-tight ${
                      openClassSessions.length > 0 || (classAttendancePercent !== null && classAttendancePercent >= 75)
                        ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                        : classAttendancePercent !== null
                        ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
                        : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                    }`}>
                      {openClassSessions.length > 0
                        ? `${openClassSessions[0].course_code || openClassSessions[0].course_title || 'Class'} live now`
                        : classAttendancePercent !== null
                        ? (classAttendancePercent >= 75 ? 'Safe · ≥75%' : 'Below 75%')
                        : 'No sessions'}
                    </span>
                  </button>

                  <div className="rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3 flex flex-col justify-between h-[104px]">
                    <span className="text-[11px] font-medium text-[var(--text-secondary)] leading-tight">Hostel</span>
                    <span className="text-lg font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
                      {latestHostelStatus === 'PRESENT' ? 'In' : '—'}
                    </span>
                    <span className="inline-flex items-center self-start px-1.5 py-0.5 rounded-md bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 text-[10px] font-semibold truncate max-w-full">
                      {homeHostelHistory?.wing_name || formatWingLabel(safeUser.wing, 'Not assigned')}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => setPage(showOutpass && !isDayScholar ? 'leave_pass' : 'my_complaints')}
                    className="text-left rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3 flex flex-col justify-between h-[104px] hover:border-slate-300 dark:hover:border-slate-700 active:scale-[0.98] transition-all"
                  >
                    <span className="text-[11px] font-medium text-[var(--text-secondary)] leading-tight">Requests</span>
                    <span className="text-lg font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
                      {openComplaintsCount + approvedPassesCount} active
                    </span>
                    <span className="text-[10px] font-medium text-[var(--text-secondary)] truncate tabular-nums">
                      {leavePasses.length} Pass · {openComplaintsCount} Fix
                    </span>
                  </button>
                </div>

                {ads.map((ad) => {
                  const safeAdUrl = safeExternalUrl(ad.target_url);
                  if (!safeAdUrl) return null;
                  const safeImageUrl = safeExternalUrl(ad.image_url);
                  return (
                    <a
                      key={ad.ad_id}
                      className="ptm-sponsored-banner"
                      href={safeAdUrl}
                      target="_blank"
                      rel="noopener noreferrer sponsored"
                      aria-label={`${ad.sponsor_tag}: ${ad.title}. ${ad.cta_text || 'Learn more'}`}
                    >
                      <div className="ptm-sponsored-copy">
                        <div className="ptm-sponsored-tag">
                          Sponsored · {ad.sponsor_tag}
                        </div>
                        {ad.badge_text && <div className="ptm-sponsored-badge">{ad.badge_text}</div>}
                        <div className="ptm-sponsored-title">{ad.title}</div>
                        <div className="ptm-sponsored-subtitle">{ad.subtitle}</div>
                        <div className="ptm-sponsored-action">
                          {ad.cta_text || 'Learn more'} <ChevronRight size={16} strokeWidth={1.75} />
                        </div>
                      </div>
                      {safeImageUrl && (
                        <img
                          src={safeImageUrl}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="ptm-sponsored-image"
                        />
                      )}
                    </a>
                  );
                })}
                {showEvents && (
                  <div className="flex flex-col gap-2.5">
                    <div className="flex items-center justify-between">
                      <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                        Campus Feed &amp; Notices
                      </h2>
                    </div>

                    {upcomingEvents.length || notices.length ? (
                      <>
                        {upcomingEvents.map((event) => (
                          <button
                            key={event.event_id}
                            type="button"
                            onClick={() => { setSelectedEvent(event); setPage('event_detail'); }}
                            className="text-left rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3.5 flex flex-col gap-2 hover:border-slate-300 dark:hover:border-slate-700 active:scale-[0.99] transition-all"
                          >
                            <div className="w-full flex items-center justify-between gap-2">
                              <span className="px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 text-[10px] font-semibold">
                                {event.club_id || 'Event'}
                              </span>
                              <span className="text-[11px] text-[var(--text-secondary)] tabular-nums truncate">
                                {event.date} · {event.venue}
                              </span>
                            </div>
                            <h3 className="text-sm font-semibold text-[var(--text-primary)] leading-snug">{event.title}</h3>
                            <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                              <span className="flex items-center gap-1.5 tabular-nums">
                                <Users className="w-3.5 h-3.5" /> {event.rsvps?.length || 0} students RSVP&apos;d
                              </span>
                              <span className="inline-flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
                                Details <ChevronRight size={14} strokeWidth={1.75} />
                              </span>
                            </div>
                          </button>
                        ))}
                        {notices.slice(0, 2).map((notice) => (
                          <button
                            key={notice.notice_id}
                            type="button"
                            onClick={() => { setSelectedNotice(notice); setPage('notice_detail'); }}
                            className="text-left rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3.5 flex flex-col gap-2 hover:border-slate-300 dark:hover:border-slate-700 active:scale-[0.99] transition-all"
                          >
                            <span className="self-start px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-700 dark:text-amber-400 text-[10px] font-semibold">
                              {notice.club_id || 'Notice'}
                            </span>
                            <h3 className="text-sm font-semibold text-[var(--text-primary)] leading-snug">{notice.title}</h3>
                            <span className="text-[11px] text-[var(--text-secondary)]">
                              For {notice.target_year} · {notice.target_branch}
                            </span>
                          </button>
                        ))}
                      </>
                    ) : (
                      <div className="rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3.5 text-xs text-[var(--text-secondary)]">
                        No upcoming events are published yet.
                      </div>
                    )}

                    <div className="flex flex-wrap gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setPage('notices')}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--text-primary)]"
                      >
                        <Megaphone className="w-3.5 h-3.5 text-amber-500" />
                        <span>Notice board ({notices.length})</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setPage('calendar')}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--text-primary)]"
                      >
                        <Calendar className="w-3.5 h-3.5 text-indigo-500" />
                        <span>Event calendar</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {showGrievances && !isDayScholar && (page === 'new_complaint' || page === 'my_complaints') && (() => {
              const isResolved = (ticket) => /completed|resolved|closed/i.test(ticket.status || '');
              const isInProgress = (ticket) => /progress|assigned|awaiting/i.test(ticket.status || '');
              const filteredTickets = complaints.filter((ticket) => {
                if (complaintFilter === 'Resolved') return isResolved(ticket);
                if (complaintFilter === 'In Progress') return isInProgress(ticket);
                return !isResolved(ticket) && !isInProgress(ticket);
              });

              return (
                <div className="flex flex-col gap-4 pt-1">
                  {page === 'new_complaint' ? (
                    <form
                      onSubmit={handleCreateComplaint}
                      className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 flex flex-col gap-3"
                    >
                      <div>
                        <label className="block text-[13px] font-medium text-[var(--text-secondary)] mb-1.5" htmlFor="student-complaint-category">
                          Department
                        </label>
                        <select
                          id="student-complaint-category"
                          className="ptm-input w-full"
                          value={category}
                          onChange={(event) => setCategory(event.target.value)}
                        >
                          {departments.map((department) => (
                            <option key={department.id} value={department.id}>{department.title}</option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-[13px] font-medium text-[var(--text-secondary)] mb-1.5" htmlFor="student-complaint-summary">
                          Issue title
                        </label>
                        <input
                          id="student-complaint-summary"
                          type="text"
                          className="ptm-input w-full"
                          placeholder="What needs attention?"
                          value={summary}
                          onChange={(event) => setSummary(event.target.value)}
                          required
                        />
                      </div>

                      <div>
                        <label className="block text-[13px] font-medium text-[var(--text-secondary)] mb-1.5" htmlFor="student-complaint-description">
                          Description
                        </label>
                        <textarea
                          id="student-complaint-description"
                          rows="3"
                          className="ptm-input w-full resize-y"
                          placeholder="Describe the issue"
                          value={description}
                          onChange={(event) => setDescription(event.target.value)}
                          required
                        />
                      </div>

                      {!attachedPhotoName ? (
                        <button
                          type="button"
                          onClick={() => setAttachedPhotoName(`IMG_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}_HOSTEL.jpg`)}
                          className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-[var(--border-subtle)] px-3 text-[13px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)]"
                        >
                          <Camera className="h-4 w-4" strokeWidth={1.75} />
                          <span>Add photo (optional)</span>
                        </button>
                      ) : (
                        <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] px-3 py-2">
                          <span className="min-w-0 truncate text-[13px] text-[var(--text-primary)]">{attachedPhotoName}</span>
                          <button
                            type="button"
                            onClick={() => setAttachedPhotoName('')}
                            aria-label="Remove attached photo"
                            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
                          >
                            <Trash2 className="h-4 w-4" strokeWidth={1.75} />
                          </button>
                        </div>
                      )}

                      <button
                        type="submit"
                        className="w-full min-h-[44px] rounded-xl bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 font-semibold text-sm disabled:opacity-55"
                        disabled={submitting}
                      >
                        {submitting ? 'Submitting…' : 'Submit'}
                      </button>
                    </form>
                  ) : (
                    <div className="flex flex-col gap-4">
                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <h2 className="text-base font-semibold text-[var(--text-primary)]">Your complaints</h2>
                          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">Track open and resolved requests</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setPage('new_complaint')}
                          className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-full bg-emerald-600 px-3.5 text-[13px] font-semibold text-white transition hover:bg-emerald-700"
                        >
                          <Plus size={17} strokeWidth={1.75} />
                          <span>New</span>
                        </button>
                      </div>

                      <div className="grid grid-cols-3 gap-1 rounded-xl bg-[var(--bg-elevated)] p-1" role="tablist" aria-label="Complaint status">
                        {['Open', 'In Progress', 'Resolved'].map((filter) => (
                          <button
                            key={filter}
                            type="button"
                            role="tab"
                            aria-selected={complaintFilter === filter}
                            onClick={() => setComplaintFilter(filter)}
                            className={`min-w-0 rounded-lg px-1.5 py-2 text-[11px] transition ${
                              complaintFilter === filter
                                ? 'bg-[var(--bg-surface)] font-semibold text-[var(--text-primary)] shadow-sm'
                                : 'font-medium text-[var(--text-secondary)]'
                            }`}
                          >
                            {filter}
                          </button>
                        ))}
                      </div>

                      {dataLoading && complaints.length === 0 ? (
                        <ListRowSkeleton count={3} />
                      ) : filteredTickets.length === 0 ? (
                        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-sm text-[var(--text-secondary)]">
                          No {complaintFilter.toLowerCase()} complaints.
                        </div>
                      ) : (
                        <div className="flex flex-col gap-2.5">
                          {filteredTickets.map((ticket) => {
                            const resolved = isResolved(ticket);
                            const inProgress = isInProgress(ticket);
                            const pillClass = resolved
                              ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                              : inProgress
                                ? 'bg-indigo-500/10 text-indigo-700 dark:text-indigo-400'
                                : 'bg-amber-500/10 text-amber-700 dark:text-amber-400';

                            return (
                              <div
                                key={ticket.ticket_id}
                                role="button"
                                tabIndex={0}
                                onClick={() => setTicketDrawerItem(ticket)}
                                onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') setTicketDrawerItem(ticket); }}
                                className="flex cursor-pointer flex-col gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 text-left transition hover:border-slate-300 dark:hover:border-slate-700"
                              >
                                <div className="flex w-full items-center justify-between gap-2">
                                  <div className="flex min-w-0 items-center gap-1.5 truncate">
                                    <span className="text-xs font-medium text-[var(--text-primary)]">#{ticket.ticket_id}</span>
                                    <span className="truncate text-xs text-[var(--text-secondary)]">· {ticket.routed_to || ticket.category}</span>
                                  </div>
                                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${pillClass}`}>
                                    {ticket.syncing ? 'Sending…' : ticket.status}
                                  </span>
                                </div>
                                <p className="text-sm font-medium leading-snug text-[var(--text-primary)]">{ticket.summary}</p>
                                <div className="flex w-full items-center justify-between text-[11px] text-[var(--text-secondary)]">
                                  <span>Logged {ticket.created_at}</span>
                                  <div className="flex items-center gap-2">
                                    {ticket.status === 'Pending' && !ticket.syncing && (
                                      <button
                                        type="button"
                                        onClick={(event) => handleDeleteComplaint(ticket.ticket_id, event)}
                                        disabled={deletingTicketId === ticket.ticket_id || submitting}
                                        className="inline-flex items-center gap-1 font-medium text-rose-600 dark:text-rose-400"
                                      >
                                        <Trash2 size={14} strokeWidth={1.75} />
                                        <span>{deletingTicketId === ticket.ticket_id ? 'Deleting…' : 'Delete'}</span>
                                      </button>
                                    )}
                                    <span className="font-medium text-emerald-700 dark:text-emerald-400">Details</span>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            {showGrievances && page === 'ticket_detail' && selectedTicket && (
              <div>
                <div className="mb-3">
                  <span className="ptm-tag-pill">#{selectedTicket.ticket_id}</span>
                </div>
                <div className="ptm-card">
                  <p>{selectedTicket.description}</p>
                  <div className="ptm-list">
                    <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title">1. Complaint Registered</div><div className="ptm-list-sub">{selectedTicket.created_at} • Routed to {selectedTicket.routed_to}</div></div></div>
                    <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title">2. Staff Action Remark</div><div className="ptm-list-sub">{selectedTicket.staff_remark || 'Assigned to maintenance wing'}</div></div></div>
                    <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title">3. Current Status</div><div className="ptm-list-sub">{selectedTicket.status}</div></div></div>
                  </div>
                  {selectedTicket.status !== 'Completed' && (
                    <div className="ptm-grid-2" style={{ marginTop: '16px' }}>
                      <button className="ptm-btn-primary" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6 }} onClick={() => handleVerify(selectedTicket.ticket_id, true)} disabled={ticketActionId === selectedTicket.ticket_id}>
                        <CheckCircle2 size={16} />
                        {ticketActionId === selectedTicket.ticket_id ? 'Updating…' : 'Yes, Issue is Resolved'}
                      </button>
                      <button className="ptm-btn-danger" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6 }} onClick={() => handleVerify(selectedTicket.ticket_id, false)} disabled={ticketActionId === selectedTicket.ticket_id}>
                        <XCircle size={16} />
                        Not Resolved (Reopen)
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {showEvents && page === 'clubs_list' && (
              <div>
                <div className="ptm-card">
                  {dataLoading && clubs.length === 0 ? (
                    <ListRowSkeleton count={4} />
                  ) : clubs.length === 0 ? (
                    <div className="ptm-list-sub">No clubs registered yet.</div>
                  ) : (
                    <div className="ptm-list">
                      {clubs.map((c) => (
                        <div key={c.club_id} className="ptm-list-row" onClick={() => { setSelectedClub(c); setClubSubView('hub'); setPage('club_detail'); }}>
                          <div className="ptm-avatar-pastel bg-sky-500/15 text-sky-700 dark:text-sky-400">{c.club_id.slice(0, 2)}</div>
                          <div className="ptm-list-main">
                            <div className="ptm-list-title">{c.name}</div>
                            <div className="ptm-list-sub">{c.mission}</div>
                            <span className="ptm-tag-pill">Faculty Advisor: {c.faculty_advisor}</span>
                          </div>
                          <ChevronRight size={18} strokeWidth={1.75} aria-hidden="true" />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {showEvents && page === 'club_detail' && selectedClub && (
              <div>
                <p className="ptm-page-sub mb-3">{selectedClub.mission}</p>
                <div className="ptm-card">
                  <div className="ptm-icon-grid">
                    <button className="ptm-icon-tile" onClick={() => setClubSubView('hub')}><div className="ptm-icon-circle"><Ticket size={20} /></div><span className="ptm-icon-label">Club Events</span></button>
                    <button className="ptm-icon-tile" onClick={() => setClubSubView('members')}><div className="ptm-icon-circle"><Users size={20} /></div><span className="ptm-icon-label">Members ({selectedClub.members?.length || 0})</span></button>
                    <button className="ptm-icon-tile" onClick={() => setClubSubView('gallery')}><div className="ptm-icon-circle"><Image size={20} /></div><span className="ptm-icon-label">Gallery Links</span></button>
                    <button className="ptm-icon-tile" onClick={() => setClubSubView('info')}><div className="ptm-icon-circle"><Info size={20} /></div><span className="ptm-icon-label">Club Info</span></button>
                  </div>
                </div>

                {clubSubView === 'hub' && (
                  <div className="ptm-card">
                    <div className="ptm-section-title">Events by {selectedClub.club_id}</div>
                    <div className="ptm-list">
                      {visibleEvents.filter((e) => e.club_id.toUpperCase() === selectedClub.club_id.toUpperCase()).length === 0 ? (
                        <div className="ptm-list-sub">No events published by this club yet.</div>
                      ) : (
                        visibleEvents.filter((e) => e.club_id.toUpperCase() === selectedClub.club_id.toUpperCase()).map((ev) => (
                          <div key={ev.event_id} className="ptm-list-row" onClick={() => { setSelectedEvent(ev); setPage('event_detail'); }}>
                            <div className="ptm-avatar-pastel"><Ticket size={18} /></div>
                            <div className="ptm-list-main">
                              <div className="ptm-list-title">{ev.title}</div>
                              <div className="ptm-list-sub" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><MapPin size={13} /> {ev.venue}</span>
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><Calendar size={13} /> {ev.date}</span>
                              </div>
                            </div>
                            <ChevronRight size={18} strokeWidth={1.75} aria-hidden="true" />
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}

                {clubSubView === 'members' && (
                  <div className="ptm-card">
                    <div className="ptm-section-title">Committee Members</div>
                    <div className="ptm-list">
                      {selectedClub.members?.map((m, i) => (
                        <div key={i} className="ptm-list-row">
                          <div className="ptm-avatar-pastel">{(m.name || 'MB').slice(0, 2)}</div>
                          <div className="ptm-list-main"><div className="ptm-list-title">{m.name}</div><div className="ptm-list-sub">{m.roll}</div></div>
                          <span className="ptm-tag-pill">{m.position}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {clubSubView === 'gallery' && (
                  <div className="ptm-card">
                    <div className="ptm-section-title">Club Media &amp; Drive Links</div>
                    <div className="ptm-list">
                      {selectedClub.gallery?.map((g, i) => {
                        const safeMediaUrl = safeExternalUrl(g.media_url);
                        return (
                          <div key={i} className="ptm-list-row">
                            <div className="ptm-avatar-pastel"><Image size={18} /></div>
                            <div className="ptm-list-main">
                              <div className="ptm-list-title">{g.caption}</div>
                              <div className="ptm-list-sub">{g.timestamp}</div>
                            </div>
                            {safeMediaUrl && (
                              <a href={safeMediaUrl} target="_blank" rel="noopener noreferrer" className="ptm-btn-secondary" style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                Open Link <ExternalLink size={13} />
                              </a>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {clubSubView === 'info' && (
                  <div className="ptm-card">
                    <div className="ptm-list-title">Faculty Advisor: {selectedClub.faculty_advisor}</div>
                    <div className="ptm-list-sub" style={{ marginTop: '6px' }}>Head Coordinator: {selectedClub.head_coordinator}</div>
                    {selectedClub.extra_dean_info && (
                      <div className="ptm-list-sub" style={{ marginTop: '6px' }}>Highlights: {selectedClub.extra_dean_info}</div>
                    )}
                  </div>
                )}
              </div>
            )}

            {showEvents && page === 'events_list' && (
              <div>
                <div className="ptm-card">
                  {dataLoading && visibleEvents.length === 0 ? (
                    <ListRowSkeleton count={4} />
                  ) : visibleEvents.length === 0 ? (
                    <div className="ptm-list-sub">No upcoming events right now.</div>
                  ) : (
                    <div className="ptm-list">
                      {visibleEvents.map((ev) => (
                        <div key={ev.event_id} className="ptm-list-row" onClick={() => { setSelectedEvent(ev); setPage('event_detail'); }}>
                          <div className="ptm-avatar-pastel"><Ticket size={18} /></div>
                          <div className="ptm-list-main">
                            <div className="ptm-list-title">{ev.title}</div>
                            <div className="ptm-list-sub" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <span>{ev.club_id}</span>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><MapPin size={13} /> {ev.venue}</span>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><Calendar size={13} /> {ev.date}</span>
                            </div>
                            <span className="ptm-tag-pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                              <Users size={12} /> {ev.rsvps?.length || 0} Attending
                            </span>
                          </div>
                          <ChevronRight size={18} strokeWidth={1.75} aria-hidden="true" />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {showEvents && page === 'event_detail' && selectedEvent && (
              <div>
                <div className="mb-3">
                  <span className="ptm-tag-pill">{selectedEvent.club_id}</span>
                </div>
                <div className="ptm-card">
                  <div className="ptm-section-title">Important Event Information</div>
                  <p className="whitespace-pre-line text-[var(--text-primary)] mb-4">{selectedEvent.description}</p>
                  <div className="ptm-list">
                    <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MapPin size={15} className="text-emerald-600 dark:text-emerald-400" /> Venue &amp; Timing</div><div className="ptm-list-sub">{selectedEvent.venue} • {selectedEvent.date} ({selectedEvent.start_time} - {selectedEvent.end_time})</div></div></div>
                    <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Users size={15} className="text-emerald-600 dark:text-emerald-400" /> Confirmed Student Attendance</div><div className="ptm-list-sub">{selectedEvent.rsvps?.length || 0} Students Attending</div></div></div>
                  </div>

                  <div className="ptm-form-stack" style={{ marginTop: '14px' }}>
                    {safeExternalUrl(selectedEvent.image_url) && (
                      <a href={safeExternalUrl(selectedEvent.image_url)} target="_blank" rel="noopener noreferrer" className="ptm-btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, textDecoration: 'none' }}>
                        <Image size={15} /> View Event Poster / Google Drive Attachment <ExternalLink size={14} />
                      </a>
                    )}
                    {safeExternalUrl(selectedEvent.registration_link) && (
                      <a href={safeExternalUrl(selectedEvent.registration_link)} target="_blank" rel="noopener noreferrer" className="ptm-btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, textDecoration: 'none' }}>
                        <ExternalLink size={15} /> Open Registration / Google Form
                      </a>
                    )}
                  </div>

                  {selectedEvent.photo_albums?.length > 0 && (
                    <div className="ptm-card">
                      <div className="ptm-section-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <Image size={16} className="text-emerald-600 dark:text-emerald-400" /> Event photos
                      </div>
                      <div className="ptm-list">
                        {selectedEvent.photo_albums.map((album) => {
                          const safeAlbumUrl = safeExternalUrl(album.album_url);
                          return (
                            <div key={album.album_id} className="ptm-list-row">
                              <div className="ptm-avatar-pastel"><Image size={18} /></div>
                              <div className="ptm-list-main">
                                <div className="ptm-list-title">{album.caption}</div>
                                <div className="ptm-list-sub">Shared by the event organizers</div>
                              </div>
                              {safeAlbumUrl && (
                                <a href={safeAlbumUrl} target="_blank" rel="noopener noreferrer" className="ptm-btn-secondary" style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                  View album <ExternalLink size={13} />
                                </a>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {!isEventCompleted(selectedEvent) ? (
                    <button className="ptm-btn-primary" style={{ marginTop: '14px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8 }} onClick={() => handleRsvp(selectedEvent.event_id)} disabled={rsvpPending}>
                      {rsvpPending ? (
                        'Updating RSVP…'
                      ) : selectedEvent.rsvps?.includes(safeUser.user_id) ? (
                        <><CheckCircle2 size={16} /> You Are Attending (Tap to Cancel)</>
                      ) : (
                        <><Ticket size={16} /> Yes, I Am Attending (RSVP)</>
                      )}
                    </button>
                  ) : selectedEvent.feedback_submitted ? (
                    <div className="ptm-sync-note" role="status">Thanks — your feedback was submitted anonymously.</div>
                  ) : (
                    <form onSubmit={(e) => handleFeedback(e, selectedEvent.event_id)} className="ptm-form-stack" style={{ marginTop: '16px' }}>
                      <div>
                        <div className="ptm-section-title">Share feedback anonymously</div>
                        <p className="ptm-list-sub">Tell the organizers what worked and what they can improve.</p>
                      </div>
                      <select className="ptm-input" value={feedbackRating} onChange={(e) => setFeedbackRating(Number(e.target.value))}>
                        <option value={5}>5 / 5 - Excellent</option>
                        <option value={4}>4 / 5 - Very good</option>
                        <option value={3}>3 / 5 - Good</option>
                        <option value={2}>2 / 5 - Needs improvement</option>
                        <option value={1}>1 / 5 - Poor</option>
                      </select>
                      <textarea rows="3" maxLength={2000} className="ptm-input" placeholder="What went well? What could be improved next time?" value={feedbackReview} onChange={(e) => setFeedbackReview(e.target.value)} required />
                      <button type="submit" className="ptm-btn-primary" disabled={feedbackSubmitting}>
                        {feedbackSubmitting ? 'Submitting…' : 'Submit Feedback'}
                      </button>
                    </form>
                  )}
                </div>
              </div>
            )}

            {showEvents && page === 'notices' && (
              <div>
                <div className="ptm-card">
                  {dataLoading && notices.length === 0 ? (
                    <ListRowSkeleton count={4} />
                  ) : notices.length === 0 ? (
                    <div className="ptm-list-sub">No official notices published yet.</div>
                  ) : (
                    <div className="ptm-list">
                      {notices.map((n) => (
                        <div key={n.notice_id} className="ptm-list-row" onClick={() => { setSelectedNotice(n); setPage('notice_detail'); }}>
                          <div className="ptm-avatar-pastel"><Megaphone size={18} /></div>
                          <div className="ptm-list-main">
                            <div className="ptm-list-title">{n.title}</div>
                            <div className="ptm-list-sub">{n.club_id} • For: {n.target_year} ({n.target_branch})</div>
                          </div>
                          <ChevronRight size={18} strokeWidth={1.75} aria-hidden="true" />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {showEvents && page === 'notice_detail' && selectedNotice && (
              <div>
                <div className="mb-3">
                  <span className="ptm-tag-pill">{selectedNotice.club_id} · {selectedNotice.created_at}</span>
                </div>
                <div className="ptm-card">
                  <div className="ptm-section-title">Important Notice Details</div>
                  <p className="whitespace-pre-line text-[var(--text-primary)] mb-3.5">{selectedNotice.message}</p>
                  <div className="ptm-list-sub" style={{ marginBottom: '16px', display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Target size={15} className="text-emerald-600 dark:text-emerald-400" />
                    <strong>Target Audience:</strong> {selectedNotice.target_year} • {selectedNotice.target_branch}
                  </div>

                  <div className="ptm-form-stack">
                    {safeExternalUrl(selectedNotice.image_url) && (
                      <a href={safeExternalUrl(selectedNotice.image_url)} target="_blank" rel="noopener noreferrer" className="ptm-btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, textDecoration: 'none' }}>
                        <Image size={15} /> View Attached Poster / Google Drive Image <ExternalLink size={14} />
                      </a>
                    )}
                    {safeExternalUrl(selectedNotice.registration_link) && (
                      <a href={safeExternalUrl(selectedNotice.registration_link)} target="_blank" rel="noopener noreferrer" className="ptm-btn-primary" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, textDecoration: 'none' }}>
                        <ExternalLink size={15} /> Open Official Form / Registration Link
                      </a>
                    )}
                  </div>
                </div>
              </div>
            )}

            {showEvents && page === 'calendar' && (
              <div>
                <div className="ptm-card">
                  <div className="ptm-row-between" style={{ marginBottom: '14px' }}>
                    <button className="ptm-btn-secondary" aria-label="Previous month" onClick={() => changeMonth(-1)}><ChevronLeft size={16} /></button>
                    <h3 style={{ margin: 0 }}>{monthNames[calMonth]} {calYear}</h3>
                    <button className="ptm-btn-secondary" aria-label="Next month" onClick={() => changeMonth(1)}><ChevronRight size={16} /></button>
                  </div>
                  <div className="ptm-cal-grid">
                    {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => <div key={d} className="ptm-cal-weekday">{d}</div>)}
                    {Array.from({ length: firstDay }).map((_, i) => <div key={`e-${i}`} className="ptm-cal-cell empty" />)}
                    {Array.from({ length: daysNum }).map((_, i) => {
                      const dayNum = i + 1;
                      const dateStr = `${calYear}-${String(calMonth + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
                      const dayEvents = eventsByDate.get(dateStr) || [];
                      return (
                        <button
                          key={dateStr}
                          type="button"
                          className={`ptm-cal-cell ${selectedDateStr === dateStr ? 'selected' : ''}`}
                          aria-label={`${dateStr}${dayEvents.length ? `, ${dayEvents.length} event${dayEvents.length === 1 ? '' : 's'}` : ''}`}
                          aria-pressed={selectedDateStr === dateStr}
                          onClick={() => setSelectedDateStr(dateStr)}
                        >
                          <span className="ptm-cal-daynum">{dayNum}</span>
                          {dayEvents.length > 0 && <div className="ptm-cal-event-chip">{dayEvents[0].title}</div>}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="ptm-card">
                  <div className="ptm-section-title">Events on {selectedDateStr}</div>
                  {selectedDateEvents.length === 0 ? (
                    <div className="ptm-list-sub">No events on this date.</div>
                  ) : (
                    selectedDateEvents.map((ev) => (
                      <div key={ev.event_id} className="ptm-list-row" onClick={() => { setSelectedEvent(ev); setPage('event_detail'); }}>
                        <div className="ptm-avatar-pastel"><Ticket size={18} /></div>
                        <div className="ptm-list-main">
                          <div className="ptm-list-title">{ev.title}</div>
                          <div className="ptm-list-sub" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                            <MapPin size={13} /> {ev.venue}
                          </div>
                        </div>
                        <ChevronRight size={18} strokeWidth={1.75} aria-hidden="true" />
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {showAttendance && page === 'attendance' && (
              <Suspense fallback={<ListRowSkeleton count={3} />}>
                <StudentBiometricAttendancePanel
                  apiUrl={apiUrl}
                  user={safeUser}
                  hostels={hostelConfig}
                  initialLogs={attendanceLogs}
                  onLogsChange={(next) => updateAttendanceLogs(next, true)}
                  onUserUpdate={onUserUpdate}
                />
              </Suspense>
            )}
            {showAttendanceV2 && page === 'attendance_v2' && (
              <>
                {openClassSessions.length > 0 ? (
                  <section className="rounded-2xl border border-emerald-500/35 bg-[var(--bg-surface)] p-4 mb-4 flex flex-col gap-3" aria-label="Live Class In Progress">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/25 text-emerald-700 dark:text-emerald-400 text-[11px] font-semibold">
                        <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                        <span>Live Class In Progress</span>
                      </span>
                      <span className="text-[11px] text-[var(--text-secondary)]">Classroom</span>
                    </div>
                    <div>
                      <h2 className="text-base font-semibold text-[var(--text-primary)]">
                        {openClassSessions[0].course_title || openClassSessions[0].course_code || 'Live Class'}
                      </h2>
                      <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                        {[
                          openClassSessions[0].class_group,
                          openClassSessions[0].beacon?.name || 'Classroom',
                          openClassSessions[0].faculty_name
                        ].filter(Boolean).join(' · ')}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedLiveSession(openClassSessions[0]);
                        setPage('classroom_ble');
                      }}
                      className="w-full min-h-[44px] rounded-xl bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 font-semibold text-xs flex items-center justify-center gap-2"
                    >
                      <BluetoothConnected className="w-4 h-4" />
                      <span>Check In Now</span>
                    </button>
                  </section>
                ) : (
                  <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 mb-4 flex items-center justify-between gap-3" aria-label="Classroom Check-In (BLE)">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-[var(--text-primary)]">Classroom Check-In (BLE)</div>
                      <p className="text-xs text-[var(--text-secondary)] mt-0.5">
                        Verify the nearby classroom beacon to check in.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedLiveSession(null);
                        setPage('classroom_ble');
                      }}
                      className="shrink-0 px-3.5 min-h-[40px] rounded-xl bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 font-semibold text-xs"
                    >
                      Check In Now
                    </button>
                  </section>
                )}
                <StudentAttendanceV2
                  apiUrl={apiUrl}
                  modules={modules}
                  user={user}
                  onHome={() => setPage('home')}
                  showHeader={false}
                  enrollmentRequested={deviceEnrollmentRequested}
                  onEnrollmentRequestHandled={() => setDeviceEnrollmentRequested(false)}
                />
              </>
            )}
            {page === 'classroom_ble' && (
              <StudentClassroomAttendance
                user={safeUser}
                apiUrl={apiUrl}
                initialOpenSessions={openClassSessions}
                focusedSession={selectedLiveSession}
                classSummary={homeClassSummary}
                onOpenDailyReport={showAttendanceV2 ? () => setPage('attendance_v2') : null}
              />
            )}
            {showOutpass && page === 'leave_pass' && !isDayScholar && (
              <Suspense fallback={<ListRowSkeleton count={3} />}>
                <StudentLeavePassPanel
                  apiUrl={apiUrl}
                  user={safeUser}
                  hostels={hostelConfig}
                  initialMode={initialPassMode}
                  hideHeader
                  initialPasses={leavePasses}
                  onPassesChange={(next) => updateLeavePasses(next, true)}
                  onMessageWarden={() => setPage(showGrievances ? 'my_complaints' : 'campus')}
                  onOpenProfile={openProfileInCampus}
                />
              </Suspense>
            )}

            {page === 'settings' && (
              <div className="flex flex-col gap-3 pt-1">
                <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <h2 className="text-sm font-semibold text-[var(--text-primary)]">Appearance</h2>
                  <p className="mt-1 mb-3 text-xs text-[var(--text-secondary)]">Choose your preferred theme.</p>
                  <ThemeSwitcher className="w-full grid-cols-3" />
                </section>

                <section className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <div className="flex min-w-0 items-center gap-3">
                    <ShieldCheck className="h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" strokeWidth={1.75} />
                    <div className="min-w-0">
                      <h2 className="text-sm font-semibold text-[var(--text-primary)]">Device Status</h2>
                      <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                        {safeUser.biometric_status === 'Locked' ? 'Verified and bound to this phone' : 'This phone is not bound yet'}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="min-h-9 shrink-0 rounded-full bg-[var(--bg-elevated)] px-3 text-xs font-semibold text-[var(--text-primary)]"
                    onClick={openDeviceSetup}
                  >
                    {safeUser.biometric_status === 'Locked' ? 'Details' : 'Set up'}
                  </button>
                </section>

                <button
                  type="button"
                  className="w-full min-h-11 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 text-left text-sm font-medium text-[var(--text-primary)]"
                  onClick={onLogout}
                >
                  Sign out
                </button>
              </div>
            )}

            {(page === 'campus' || page === 'profile') && (
              <div className="flex flex-col gap-4 pt-1">
                {page === 'campus' && campusTab !== 'profile' && (
                  <div
                    className="grid grid-cols-2 gap-1 rounded-2xl border border-[#E2E8F0] bg-[#F1F5F9] p-1 dark:border-[#1E293B] dark:bg-[#1E293B]"
                    role="tablist"
                    aria-label="Campus sections"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={campusTab === 'notices'}
                      onClick={() => { setCampusTab('notices'); setPage('campus'); }}
                      className={`min-h-10 rounded-xl text-xs transition-all ${
                        campusTab === 'notices'
                          ? 'border border-[#E2E8F0] bg-white font-semibold text-[#0F172A] dark:border-[#1E293B] dark:bg-[#111827] dark:text-[#F8FAFC]'
                          : 'font-medium text-[var(--text-secondary)]'
                      }`}
                    >
                      Notices
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={campusTab === 'clubs'}
                      onClick={() => { setCampusTab('clubs'); setPage('campus'); }}
                      className={`min-h-10 rounded-xl text-xs transition-all ${
                        campusTab === 'clubs'
                          ? 'border border-[#E2E8F0] bg-white font-semibold text-[#0F172A] dark:border-[#1E293B] dark:bg-[#111827] dark:text-[#F8FAFC]'
                          : 'font-medium text-[var(--text-secondary)]'
                      }`}
                    >
                      Clubs &amp; Events
                    </button>
                  </div>
                )}

                {page === 'campus' && campusTab === 'notices' && (
                  <div className="flex flex-col gap-3" role="tabpanel" aria-label="Notices">
                    {notices.length > 0 ? notices.map((notice) => (
                      <button
                        key={notice.notice_id}
                        type="button"
                        onClick={() => { setSelectedNotice(notice); setPage('notice_detail'); }}
                        className="flex flex-col gap-2 rounded-2xl border border-[#E2E8F0] bg-white p-3.5 text-left transition hover:border-emerald-500/40 dark:border-[#1E293B] dark:bg-[#111827]"
                      >
                        <span className="self-start rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                          {notice.club_id || 'Notice'}
                        </span>
                        <span className="text-sm font-semibold leading-snug text-[var(--text-primary)]">{notice.title}</span>
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          For {notice.target_year} · {notice.target_branch}
                        </span>
                      </button>
                    )) : (
                      <div className="rounded-2xl border border-[#E2E8F0] bg-white p-3.5 text-sm text-[var(--text-secondary)] dark:border-[#1E293B] dark:bg-[#111827]">
                        No notices posted yet
                      </div>
                    )}
                  </div>
                )}

                {/* TAB A: CLUBS & EVENTS */}
                {page === 'campus' && campusTab === 'clubs' && (
                  <div className="flex flex-col gap-4">
                    {/* Student Clubs Horizontal Scroll Cards */}
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">Student Clubs</h3>
                        <button type="button" onClick={() => setPage('clubs_list')} className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                          All Clubs ({clubs.length}) <ChevronRight size={14} strokeWidth={1.75} />
                        </button>
                      </div>
                      {clubs.length > 0 ? (
                        <div className="flex gap-3 overflow-x-auto no-scrollbar pb-1">
                          {clubs.map((c) => (
                            <div
                              key={c.club_id}
                              className="w-[175px] shrink-0 rounded-2xl border border-[#E2E8F0] bg-white p-3.5 flex flex-col justify-between gap-3 dark:border-[#1E293B] dark:bg-[#111827]"
                            >
                              <div>
                                <span className="px-2 py-0.5 rounded-md bg-[#F1F5F9] dark:bg-[#1E293B] text-[10px] font-medium text-[var(--text-secondary)]">
                                  {c.club_id}
                                </span>
                                <h4 className="mt-2 text-xs font-bold text-[var(--text-primary)] leading-snug">{c.name}</h4>
                                <p className="text-[10px] text-[var(--text-secondary)] mt-0.5 tabular-nums">
                                  {c.member_count || (c.members || []).length || 0} members
                                </p>
                              </div>
                              <button
                                type="button"
                                onClick={() => { setSelectedClub(c); setClubSubView('hub'); setPage('club_detail'); }}
                                className="w-full h-8 rounded-xl text-[11px] font-semibold bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 transition-all active:scale-95"
                              >
                                Open Hub
                              </button>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="rounded-2xl border border-[#E2E8F0] bg-white p-3.5 text-sm text-[var(--text-secondary)] dark:border-[#1E293B] dark:bg-[#111827]">
                          No clubs published yet
                        </div>
                      )}
                    </div>

                    {/* Upcoming Campus Events List */}
                    <div className="flex flex-col gap-2.5">
                      <div className="flex items-center">
                        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">Upcoming Campus Events</h3>
                      </div>
                      {upcomingEvents.length > 0 ? upcomingEvents.map((ev) => {
                        const isGoing = (ev.rsvps || []).includes(safeUser.user_id);
                        return (
                          <div
                            key={ev.event_id}
                            className="rounded-2xl border border-[#E2E8F0] bg-white p-3.5 flex items-center justify-between gap-3 dark:border-[#1E293B] dark:bg-[#111827]"
                          >
                            <button
                              type="button"
                              onClick={() => { setSelectedEvent(ev); setPage('event_detail'); }}
                              className="min-w-0 text-left flex-1"
                            >
                              <h4 className="text-xs font-semibold text-[var(--text-primary)] truncate">{ev.title}</h4>
                              <p className="text-[11px] text-[var(--text-secondary)] mt-0.5 tabular-nums truncate">
                                {ev.date} · {ev.venue}
                              </p>
                            </button>
                            <button
                              type="button"
                              disabled={rsvpPending}
                              onClick={() => handleRsvp(ev.event_id)}
                              className={`shrink-0 px-3 py-1.5 rounded-xl text-[11px] font-semibold transition-all active:scale-95 ${
                                isGoing
                                  ? 'bg-emerald-500/10 border border-emerald-500/25 text-emerald-700 dark:text-emerald-400'
                                  : 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                              }`}
                            >
                              {isGoing ? 'Going' : 'RSVP'}
                            </button>
                          </div>
                        );
                      }) : (
                        <div className="rounded-2xl border border-[#E2E8F0] bg-white p-3.5 text-sm text-[var(--text-secondary)] dark:border-[#1E293B] dark:bg-[#111827]">
                          No upcoming events right now.
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* TAB B: PROFILE & SECURITY */}
                {(page === 'profile' || campusTab === 'profile') && (
                  <div className="flex flex-col gap-4">
                    {/* Student Identity Card */}
                    <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 flex items-center gap-3.5">
                      <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-emerald-500 via-teal-600 to-slate-900 p-[2px] shrink-0">
                        <div className="w-full h-full rounded-[14px] bg-[var(--bg-surface)] flex items-center justify-center">
                          <span className="text-base font-bold text-[var(--text-primary)]">
                            {(safeUser.full_name || 'ST').split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase()}
                          </span>
                        </div>
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <h1 className="text-[15px] font-bold text-[var(--text-primary)] truncate">
                            {safeUser.full_name || 'Resident Profile'}
                          </h1>
                          <span className="px-2 py-0.5 rounded-md bg-[var(--bg-elevated)] font-mono text-[11px] font-semibold text-[var(--text-primary)] shrink-0">
                            {safeUser.user_id}
                          </span>
                        </div>
                        <p className="text-xs text-[var(--text-secondary)] mt-0.5 truncate">
                          {safeUser.department || 'Academic'} · {safeUser.year || 'Student'}
                        </p>
                        <p className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400 mt-1 truncate">
                          {isDayScholar
                            ? 'Day Scholar (Non-Hosteller)'
                            : `${safeUser.hostel_block || 'Hostel'} · ${formatWingLabel(safeUser.wing, 'Wing')} · Room ${safeUser.room || '-'}`}
                        </p>
                      </div>
                    </div>

                    {/* Device Lock Security Card */}
                    <div className="rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5">
                        <div className="w-8 h-8 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                          <ShieldCheck className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <h2 className="text-xs font-semibold text-[var(--text-primary)]">
                            {safeUser.biometric_status === 'Locked' ? 'Device Verified' : 'Device setup needed'}
                          </h2>
                          <p className="text-[10px] text-[var(--text-secondary)]">
                            {safeUser.biometric_status === 'Locked' ? 'Bound to this phone' : 'Not bound to this phone'}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={openDeviceSetup}
                        className="h-9 shrink-0 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] px-3 text-xs font-semibold text-[var(--text-primary)] transition active:scale-[0.98] dark:border-[#1E293B] dark:bg-[#1E293B]"
                      >
                        Details
                      </button>
                    </div>

                    {/* Profile Correction Request (Warden Approved) */}
                    <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4">
                      <h3 className="text-sm font-bold text-[var(--text-primary)] mb-1">My Resident Profile · Corrections</h3>
                      <p className="text-xs text-[var(--text-secondary)] mb-3">
                        Profile changes are sent to your hostel warden for approval. Your current details stay active until approved.
                      </p>
                      {profileError && (
                        <div className="ptm-alert-error ptm-profile-error-row" role="alert">
                          <span>{profileError}</span>
                          <button
                            type="button"
                            className="ptm-btn-secondary"
                            onClick={() => {
                              setProfileLoading(true);
                              setProfileError('');
                              setProfileRetry((value) => value + 1);
                            }}
                          >
                            Retry
                          </button>
                        </div>
                      )}
                      {profileLoading ? (
                        <ListRowSkeleton count={3} />
                      ) : (
                        <>
                          <form onSubmit={handleProfileRequest} className="ptm-form-stack">
                            <label className="ptm-label">Residence / hostel
                              <select className="ptm-input" value={profileDraft.hostel_block} onChange={(e) => setProfileDraft((current) => ({ ...current, hostel_block: e.target.value, wing: '', room: '' }))} required>
                                {profileHostelOptions.map((hostel) => <option key={hostel.hostel_id} value={hostel.name}>{hostel.name}</option>)}
                                <option value="Day Scholar">Day Scholar</option>
                              </select>
                            </label>
                            {!profileIsDayScholar && (
                              <div className="ptm-grid-2">
                                <label className="ptm-label">Wing
                                  <select className="ptm-input" value={profileSelectedWing} onChange={(e) => setProfileDraft((current) => ({ ...current, wing: e.target.value }))} required>
                                    {profileWings.map((wing) => <option key={wing} value={wing}>{wing}</option>)}
                                  </select>
                                </label>
                                <label className="ptm-label">Room number
                                  <input className="ptm-input" value={profileDraft.room} onChange={(e) => setProfileDraft((current) => ({ ...current, room: e.target.value }))} maxLength={20} required />
                                </label>
                              </div>
                            )}
                            <label className="ptm-label">Mobile number
                              <input className="ptm-input" type="tel" autoComplete="tel" value={profileDraft.phone} onChange={(e) => setProfileDraft((current) => ({ ...current, phone: e.target.value }))} required />
                            </label>
                            <p className="text-xs text-[var(--text-secondary)]">Hostel, room, and wing changes require Warden approval. Your parent/guardian number ({safeUser.guardian_phone || 'Not provided'}) is managed by your Warden.</p>
                            <button type="submit" className="w-full min-h-[44px] rounded-xl bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 font-semibold text-xs" disabled={profileSubmitting || profileRequests.some((item) => item.status === 'Pending')}>
                              {profileSubmitting ? 'Sending request…' : profileRequests.some((item) => item.status === 'Pending') ? 'Request pending warden approval' : 'Send request to warden'}
                            </button>
                          </form>
                          <div className="ptm-section-title mt-5">Request history</div>
                          {profileRequests.length === 0 ? (
                            <div className="text-xs text-[var(--text-secondary)]">No profile change requests yet.</div>
                          ) : (
                            <div className="ptm-list">
                              {profileRequests.map((item) => (
                                <div className="ptm-list-row" key={item.request_id}>
                                  <div className="ptm-list-main">
                                    <div className="ptm-list-title">{item.status} · {new Date(item.created_at).toLocaleDateString()}</div>
                                    <div className="ptm-list-sub">
                                      {Object.entries(item.requested_changes || {}).map(([field, value]) => `${field}: ${value}`).join(' · ')}
                                    </div>
                                    {item.review_remark && <div className="ptm-list-sub">Warden note: {item.review_remark}</div>}
                                  </div>
                                  <span className="ptm-status-badge">{item.status}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>

                  </div>
                )}
              </div>
            )}

        </>
      </div>

      {/* Drawer 1: Notifications Drawer */}
      <Drawer open={notificationsDrawerOpen} onOpenChange={setNotificationsDrawerOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Notifications &amp; Campus Alerts</DrawerTitle>
            <DrawerDescription>Live attendance sessions, pass updates, and hostel notices.</DrawerDescription>
          </DrawerHeader>
          <div className="flex flex-col gap-2.5">
            {openClassSessions.map((session) => (
              <button
                key={session.id}
                type="button"
                onClick={() => { setNotificationsDrawerOpen(false); setPage('classroom_ble'); }}
                className="w-full text-left p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
              >
                <div className="flex justify-between text-xs font-semibold text-[var(--text-primary)]">
                  <span>{session.course_code || 'Live Class'} Beacon Active</span>
                  <span className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400">Live Now</span>
                </div>
                <p className="text-[11px] text-[var(--text-secondary)] mt-1">
                  {session.faculty_name || 'Faculty'} opened BLE check-in ({session.beacon?.name || 'Classroom'}).
                </p>
              </button>
            ))}
            {notices.slice(0, 4).map((n) => (
              <button
                key={n.notice_id}
                type="button"
                onClick={() => { setNotificationsDrawerOpen(false); setSelectedNotice(n); setPage('notice_detail'); }}
                className="w-full text-left p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
              >
                <div className="flex justify-between text-xs font-semibold text-[var(--text-primary)]">
                  <span className="truncate">{n.title}</span>
                  <span className="text-[10px] font-mono text-[var(--text-secondary)] shrink-0 ml-2">{n.created_at}</span>
                </div>
                <p className="text-[11px] text-[var(--text-secondary)] mt-1 line-clamp-2">{n.message}</p>
              </button>
            ))}
            {openClassSessions.length === 0 && notices.length === 0 && (
              <p className="text-xs text-[var(--text-secondary)] py-2">All caught up — no unread alerts.</p>
            )}
            <DrawerClose asChild>
              <Button type="button" variant="secondary">Done</Button>
            </DrawerClose>
          </div>
        </DrawerContent>
      </Drawer>

      {/* Drawer 2: Ticket Timeline & Actions Drawer */}
      <Drawer open={Boolean(ticketDrawerItem)} onOpenChange={(open) => { if (!open) setTicketDrawerItem(null); }}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>#{ticketDrawerItem?.ticket_id} · {ticketDrawerItem?.routed_to || ticketDrawerItem?.category}</DrawerTitle>
            <DrawerDescription>{ticketDrawerItem?.summary}</DrawerDescription>
          </DrawerHeader>
          {ticketDrawerItem && (
            <div className="flex flex-col gap-3">
              <div className="p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] text-xs text-[var(--text-secondary)]">
                {ticketDrawerItem.description || ticketDrawerItem.summary}
              </div>
              <div className="flex flex-col gap-3 pl-3 border-l-2 border-emerald-500/40 ml-1">
                <div className="relative pl-3">
                  <span className="absolute -left-[19px] top-1 w-2.5 h-2.5 rounded-full bg-emerald-500" />
                  <p className="text-xs font-semibold text-[var(--text-primary)]">Ticket Logged by {safeUser.full_name || safeUser.user_id}</p>
                  <p className="text-[10px] font-mono text-[var(--text-secondary)] mt-0.5 tabular-nums">{ticketDrawerItem.created_at}</p>
                </div>
                <div className="relative pl-3">
                  <span className={`absolute -left-[19px] top-1 w-2.5 h-2.5 rounded-full ${ticketDrawerItem.status !== 'Pending' ? 'bg-emerald-500' : 'bg-slate-400 dark:bg-slate-600'}`} />
                  <p className="text-xs font-semibold text-[var(--text-primary)]">Routed to {ticketDrawerItem.routed_to || 'Hostel Maintenance'}</p>
                  <p className="text-[10px] font-mono text-[var(--text-secondary)] mt-0.5">Status: {ticketDrawerItem.status}</p>
                </div>
                {ticketDrawerItem.status === 'Completed' && (
                  <div className="relative pl-3">
                    <span className="absolute -left-[19px] top-1 w-2.5 h-2.5 rounded-full bg-emerald-500" />
                    <p className="text-xs font-semibold text-[var(--text-primary)]">Verified &amp; Resolved</p>
                  </div>
                )}
              </div>

              {ticketDrawerItem.status === 'Awaiting Confirmation' && (
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={Boolean(ticketActionId)}
                    onClick={() => { void handleVerify(ticketDrawerItem.ticket_id, true); setTicketDrawerItem(null); }}
                    className="min-h-[40px] rounded-xl bg-emerald-500 text-slate-950 font-semibold text-xs"
                  >
                    Verified Fixed
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(ticketActionId)}
                    onClick={() => { void handleVerify(ticketDrawerItem.ticket_id, false); setTicketDrawerItem(null); }}
                    className="min-h-[40px] rounded-xl bg-rose-500/15 text-rose-600 dark:text-rose-400 font-semibold text-xs"
                  >
                    Reopen Issue
                  </button>
                </div>
              )}

              <button
                type="button"
                onClick={() => { setSelectedTicket(ticketDrawerItem); setTicketDrawerItem(null); setPage('ticket_detail'); }}
                className="inline-flex w-full min-h-[40px] items-center justify-center gap-1 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-primary)]"
              >
                Open Full Ticket View <ChevronRight size={14} strokeWidth={1.75} />
              </button>
            </div>
          )}
        </DrawerContent>
      </Drawer>

      {/* Drawer 3: Device Attestation Certificate Drawer */}
      <Drawer open={deviceCertOpen} onOpenChange={setDeviceCertOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Device Attestation Certificate</DrawerTitle>
            <DrawerDescription>Hardware-backed Vidyut OS identity verification</DrawerDescription>
          </DrawerHeader>
          <div className="flex flex-col gap-3">
            <div className="p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] space-y-2 text-[11px]">
              <div className="flex justify-between gap-2">
                <span className="text-[var(--text-secondary)]">Student Identity</span>
                <span className="font-mono font-semibold text-[var(--text-primary)]">{safeUser.user_id} · {safeUser.full_name}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[var(--text-secondary)]">Hostel / Wing</span>
                <span className="font-mono font-semibold text-[var(--text-primary)]">
                  {safeUser.hostel_block || 'Campus'}{safeUser.wing ? ` · ${formatWingLabel(safeUser.wing)}` : ''}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[var(--text-secondary)]">Binding Status</span>
                <span className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                  {safeUser.biometric_status === 'Locked' ? 'Hardware Bound' : (safeUser.biometric_status || 'Unenrolled')}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[var(--text-secondary)]">Signing Standard</span>
                <span className="font-mono font-semibold text-[var(--text-primary)]">ECDSA-P256 / WebAuthn</span>
              </div>
            </div>
            <DrawerClose asChild>
              <button
                type="button"
                className="w-full min-h-[44px] rounded-xl bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 font-semibold text-xs"
              >
                Done
              </button>
            </DrawerClose>
          </div>
        </DrawerContent>
      </Drawer>

      <TabBar
        items={mobileNavItems}
        active={mobileActive}
        onChange={handleMobileNav}
        className="ptm-student-tabbar"
        ariaLabel="Student navigation"
      />
    </div>
  );
}