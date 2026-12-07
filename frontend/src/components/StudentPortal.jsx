import React, { lazy, Suspense, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Image,
  Info,
  MapPin,
  Megaphone,
  Target,
  Ticket,
  Trash2,
  Users,
  Wrench,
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
import { Button, Icon, ProgressBar, Sidebar, StatTile, TabBar } from './ui/DesignSystem';
import { ThemeSwitcher } from './ui/primitives';

const StudentBiometricAttendancePanel = lazy(() =>
  import('./StudentSecurityServices').then((module) => ({ default: module.StudentBiometricAttendancePanel }))
);
const StudentLeavePassPanel = lazy(() =>
  import('./StudentSecurityServices').then((module) => ({ default: module.StudentLeavePassPanel }))
);

export default function StudentPortal({ user, apiUrl, onUserUpdate, onLogout, modules, collegeName, collegeLogo }) {
  const safeUser = user || {};
  const cKey = `complaints_${safeUser.user_id}`;
  const dKey = `departments_${safeUser.hostel_block}`;
  const leavePassKey = `digital_leave_passes_${safeUser.college_id || 'college'}_${safeUser.user_id || 'student'}`;

  const [page, setPage] = useState(() => (
    modules?.attendance === true && new URLSearchParams(window.location.search).has('attendance')
      ? 'attendance'
      : 'home'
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

  const handleStudentBack = useCallback(() => {
    if (page === 'classroom_ble') {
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
    if (page === 'club_detail') {
      if (clubSubView !== 'hub') {
        setClubSubView('hub');
        return true;
      }
      setPage('clubs_list');
      return true;
    }
    return false;
  }, [page, clubSubView]);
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
  const unavailableHostelServices = [
    !showAttendance && 'Night attendance',
    !isDayScholar && !showOutpass && 'Gate outpass'
  ].filter(Boolean);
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
  const actionNeeded = useMemo(
    () => complaints.filter((complaint) => complaint.status === 'Awaiting Confirmation').length,
    [complaints]
  );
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
  const studentNavItems = [
    { id: 'home', label: 'Home', icon: 'home' },
    { id: 'classroom_ble', label: 'Classroom BLE', icon: 'attendance' },
    ...(showAttendanceV2 ? [{ id: 'attendance_v2', label: 'Class & hostel attendance', icon: 'attendance' }] : []),
    ...(showAttendance ? [{ id: 'attendance', label: 'Night attendance', icon: 'clock' }] : []),
    ...(showEvents ? [
      { id: 'events_list', label: 'Upcoming events', icon: 'calendar' },
      { id: 'clubs_list', label: 'Clubs & chapters', icon: 'users', count: clubs.length },
      { id: 'notices', label: 'Notices', icon: 'file', count: notices.length },
      { id: 'calendar', label: 'Event calendar', icon: 'calendar' }
    ] : []),
    ...(showGrievances && !isDayScholar ? [
      { id: 'my_complaints', label: 'My requests', icon: 'file', count: complaints.length },
      { id: 'new_complaint', label: 'New maintenance request', icon: 'arrow' }
    ] : []),
    ...(showOutpass && !isDayScholar ? [{ id: 'leave_pass', label: 'Leave pass', icon: 'shield' }] : []),
    { id: 'profile', label: 'My profile', icon: 'user' }
  ];
  const sidebarPage = (
    page === 'ticket_detail' ? 'my_complaints'
      : page === 'event_detail' ? 'events_list'
        : page === 'notice_detail' ? 'notices'
          : page === 'club_detail' ? 'clubs_list'
            : page
  );
  const mobileNavItems = [
    { id: 'home', label: 'Home', icon: 'home' },
    { id: 'attendance-shortcut', label: 'Attendance', icon: 'attendance' },
    ...(showEvents ? [{ id: 'campus-shortcut', label: 'Campus', icon: 'calendar' }] : []),
    ...(showGrievances && !isDayScholar ? [{ id: 'requests-shortcut', label: 'Requests', icon: 'file' }] : []),
    { id: 'profile', label: 'Profile', icon: 'user' }
  ];
  const mobileActive = (
    page === 'home' ? 'home'
      : page === 'profile' ? 'profile'
        : ['classroom_ble', 'attendance', 'attendance_v2'].includes(page) ? 'attendance-shortcut'
          : ['events_list', 'event_detail', 'clubs_list', 'club_detail', 'calendar', 'notices', 'notice_detail'].includes(page) ? 'campus-shortcut'
            : ['new_complaint', 'my_complaints', 'ticket_detail'].includes(page) ? 'requests-shortcut'
              : 'home'
  );
  const handleMobileNav = (tab) => {
    if (tab === 'attendance-shortcut') {
      setPage(showAttendanceV2 ? 'attendance_v2' : showAttendance ? 'attendance' : 'classroom_ble');
    } else if (tab === 'campus-shortcut') setPage('events_list');
    else if (tab === 'requests-shortcut') setPage('my_complaints');
    else if (tab === 'profile') openProfile();
    else setPage(tab);
  };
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
        onChange={(nextPage) => nextPage === 'profile' ? openProfile() : setPage(nextPage)}
        className="ptm-student-sidebar"
      />

      <div className="ptm-page-wrap pb-28">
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
        <>
            {page === 'home' && (
              <div className="ptm-student-home">
                <section className="ptm-student-welcome">
                  <div className="ptm-student-greeting">
                    <div className="ptm-student-avatar" aria-hidden="true">
                      {(safeUser.full_name || 'ST').split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase()}
                    </div>
                    <div>
                      <span>{greeting}</span>
                      <h1>{safeUser.full_name || studentName}</h1>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <ThemeSwitcher compact className="lg:hidden" />
                    <button className="ptm-notification-button" type="button" aria-label="Open notices" onClick={() => setPage('notices')}>
                      <Icon name="bell" />
                      {notices.length > 0 && <span>{notices.length}</span>}
                    </button>
                  </div>
                </section>

                <section className="ptm-attendance-hero">
                  <div className="ptm-attendance-hero-copy">
                    <div className="ptm-row-between" style={{ alignItems: 'center', gap: 8 }}>
                      <span className="ptm-live-badge"><i /> {latestHomeSession ? 'Attendance open' : 'Attendance · BLE ready'}</span>
                      {offlineCached && !syncError && <span className="ptm-cache-badge">Offline / cached</span>}
                    </div>
                    <h2>{latestHomeSession?.course_title || latestHomeSession?.course_code || (latestHomeSession ? 'Hostel roll call' : 'Your attendance')}</h2>
                    <p>{latestHomeSession
                      ? `${latestHomeSession.beacon?.name || latestHomeSession.wing_name || 'Campus'}${homeSessionTime ? ` · ${homeSessionTime}` : ''}`
                      : 'Check in near an active classroom BLE beacon or review your class and hostel attendance history.'}</p>
                  </div>
                  <div className="ptm-attendance-hero-actions">
                    <Button type="button" onClick={() => setPage('classroom_ble')}>
                      <Icon name="attendance" /> Classroom Check-In (BLE)
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      className="ptm-attendance-hero-secondary"
                      onClick={() => setPage(showAttendanceV2 ? 'attendance_v2' : showAttendance ? 'attendance' : 'classroom_ble')}
                    >
                      View History
                    </Button>
                  </div>
                </section>

                <div className="ptm-student-stats">
                  <StatTile
                    label="Class"
                    value={classAttendancePercent === null ? '—' : `${classAttendancePercent}%`}
                    detail={openClassSessions.length > 0
                      ? `${openClassSessions[0].course_code || openClassSessions[0].course_title || 'Class'} live now`
                      : (classSessionsTotal ? 'This semester' : 'No sessions yet')}
                    badge={openClassSessions.length > 0 ? <span className="ptm-live-badge"><i /> Live</span> : null}
                    tone={openClassSessions.length > 0 ? 'success' : 'default'}
                  />
                  <StatTile label="Hostel" value={latestHostelStatus === 'PRESENT' ? 'In' : '—'} detail={homeHostelHistory?.wing_name || safeUser.wing || 'Not assigned'} />
                  <StatTile label="Requests" value={complaints.filter((item) => item.status !== 'Completed').length} detail={actionNeeded ? `${actionNeeded} pending` : 'No pending requests'} tone={actionNeeded ? 'warning' : 'default'} />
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
                        <div className="ptm-sponsored-action">{ad.cta_text || 'Learn more'} <Icon name="arrow" size={16} /></div>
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
                <section className="ptm-home-quick-actions">
                  <h2>Quick actions</h2>
                  <div className="ptm-home-quick-grid">
                    {showOutpass && <button onClick={() => setPage('leave_pass')}><Icon name="calendar" /><span>Leave</span></button>}
                    {showOutpass && <button onClick={() => setPage('leave_pass')}><Icon name="arrow" /><span>Out pass</span></button>}
                    {showGrievances && !isDayScholar && <button onClick={() => setPage('new_complaint')}><Icon name="file" /><span>Complaint</span></button>}
                    {showEvents && <button onClick={() => setPage('clubs_list')}><Icon name="users" /><span>Clubs</span></button>}
                  </div>
                </section>

                {modules && unavailableHostelServices.length > 0 && (
                  <div className="ptm-sync-note" role="status">
                    {unavailableHostelServices.join(' and ')} {unavailableHostelServices.length === 1 ? 'is' : 'are'} not enabled for this college yet. The Founder can enable these services in college module settings.
                  </div>
                )}

                {showEvents && <section className="ptm-card ptm-upcoming-events">
                  <div className="ptm-row-between">
                    <div>
                      <div className="ptm-section-title">Upcoming events</div>
                    </div>
                    <button className="ptm-text-action" onClick={() => setPage('calendar')}>Calendar</button>
                  </div>
                  {upcomingEvents.length ? (
                    <div className="ptm-list">
                      {upcomingEvents.map((event) => (
                        <button className="ptm-list-row ptm-event-preview" key={event.event_id} onClick={() => { setSelectedEvent(event); setPage('event_detail'); }}>
                          <span className="ptm-event-date"><strong>{event.date?.slice(8, 10)}<small>{new Date(`${event.date}T00:00:00`).toLocaleString('en', { month: 'short' }).toUpperCase()}</small></strong></span>
                          <span className="ptm-list-main">
                            <strong className="ptm-list-title">{event.title}</strong>
                            <span className="ptm-list-sub">{event.club_id} · {event.venue}</span>
                          </span>
                          <Icon name="arrow" size={17} />
                        </button>
                      ))}
                    </div>
                  ) : <p className="ptm-empty-state">No upcoming events are published yet.</p>}
                  <div className="ptm-campus-links">
                    <button onClick={() => setPage('clubs_list')}><Icon name="users" /> Clubs & chapters ({clubs.length})</button>
                    <button onClick={() => setPage('notices')}><Icon name="file" /> Notice board ({notices.length})</button>
                    <button onClick={() => setPage('calendar')}><Icon name="calendar" /> Event calendar</button>
                  </div>
                </section>}
              </div>
            )}

            {showGrievances && !isDayScholar && page === 'new_complaint' && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">Lodge Hostel Grievance</h1>
                  <p className="ptm-page-sub">{safeUser.hostel_block} • {safeUser.wing} • Room {safeUser.room}</p>
                </div>
                <div className="ptm-card">
                  <form onSubmit={handleCreateComplaint} className="ptm-form-stack">
                    <div>
                      <label className="ptm-label" htmlFor="student-complaint-category">Select Maintenance Department</label>
                      <select id="student-complaint-category" className="ptm-input" value={category} onChange={(e) => setCategory(e.target.value)}>
                        {departments.map((d) => <option key={d.id} value={d.id}>{d.icon} {d.title}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="ptm-label" htmlFor="student-complaint-summary">Short Issue Title</label>
                      <input id="student-complaint-summary" type="text" className="ptm-input" placeholder="e.g. Ceiling fan regulator not working" value={summary} onChange={(e) => setSummary(e.target.value)} required />
                    </div>
                    <div>
                      <label className="ptm-label" htmlFor="student-complaint-description">Detailed Description</label>
                      <textarea id="student-complaint-description" rows="3" className="ptm-input" placeholder="Describe the issue and preferred time..." value={description} onChange={(e) => setDescription(e.target.value)} required />
                    </div>
                    <button type="submit" className="ptm-btn-primary" disabled={submitting}>
                      {submitting ? 'Submitting Grievance...' : 'Submit Grievance'}
                    </button>
                  </form>
                </div>
              </div>
            )}

            {showGrievances && !isDayScholar && page === 'my_complaints' && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <div className="ptm-row-between">
                    <h1 className="ptm-page-title">My Grievances</h1>
                    <button className="ptm-btn-secondary" onClick={() => setPage('new_complaint')}>+ New</button>
                  </div>
                </div>
                <div className="ptm-card">
                  {dataLoading && complaints.length === 0 ? (
                    <ListRowSkeleton count={4} />
                  ) : complaints.length === 0 ? (
                    <div style={{ textAlign: 'center', padding: '24px', color: '#6B7280' }}>No complaints logged yet.</div>
                  ) : (
                    <div className="ptm-list">
                      {complaints.map((c) => (
                        <div key={c.ticket_id} className="ptm-list-row" onClick={() => { setSelectedTicket(c); setPage('ticket_detail'); }}>
                          <div className="ptm-avatar-pastel"><Wrench size={18} /></div>
                          <div className="ptm-list-main">
                            <div className="ptm-list-title">{c.summary}</div>
                            <div className="ptm-list-sub">{c.ticket_id} • {c.routed_to}</div>
                            <span className="ptm-tag-pill">{c.created_at}</span>
                          </div>
                          {c.syncing ? (
                            <span className="ptm-status-badge" role="status">Sending…</span>
                          ) : c.status === 'Pending' && (
                            <button
                              type="button"
                              className="ptm-btn-danger"
                              style={{ width: 'auto', padding: '6px 12px', fontSize: '11px', marginRight: '6px', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                              onClick={(e) => handleDeleteComplaint(c.ticket_id, e)}
                              disabled={deletingTicketId === c.ticket_id || submitting}
                            >
                              <Trash2 size={13} />
                              {deletingTicketId === c.ticket_id ? 'Deleting…' : 'Delete'}
                            </button>
                          )}
                          <span className="ptm-status-badge" style={{ background: c.status === 'Completed' ? '#DCFCE7' : '#FEF3C7', color: c.status === 'Completed' ? '#15803D' : '#B45309' }}>
                            {c.status} ›
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {showGrievances && page === 'ticket_detail' && selectedTicket && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('my_complaints')}>←</button>
                  <span className="ptm-tag-pill">{selectedTicket.ticket_id}</span>
                  <h1 className="ptm-page-title">{selectedTicket.summary}</h1>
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
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">Official College Clubs &amp; Chapters</h1>
                </div>
                <div className="ptm-card">
                  {dataLoading && clubs.length === 0 ? (
                    <ListRowSkeleton count={4} />
                  ) : clubs.length === 0 ? (
                    <div className="ptm-list-sub">No clubs registered yet.</div>
                  ) : (
                    <div className="ptm-list">
                      {clubs.map((c) => (
                        <div key={c.club_id} className="ptm-list-row" onClick={() => { setSelectedClub(c); setClubSubView('hub'); setPage('club_detail'); }}>
                          <div className="ptm-avatar-pastel" style={{ background: '#E0F2FE', color: '#002970' }}>{c.club_id.slice(0, 2)}</div>
                          <div className="ptm-list-main">
                            <div className="ptm-list-title">{c.name}</div>
                            <div className="ptm-list-sub">{c.mission}</div>
                            <span className="ptm-tag-pill">Faculty Advisor: {c.faculty_advisor}</span>
                          </div>
                          <span>›</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {showEvents && page === 'club_detail' && selectedClub && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => clubSubView !== 'hub' ? setClubSubView('hub') : setPage('clubs_list')}>←</button>
                  <h1 className="ptm-page-title">{selectedClub.name}</h1>
                  <p className="ptm-page-sub">{selectedClub.mission}</p>
                </div>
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
                            <span>›</span>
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
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">EventRadar — Campus Events</h1>
                </div>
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
                          <span>›</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {showEvents && page === 'event_detail' && selectedEvent && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('events_list')}>←</button>
                  <span className="ptm-tag-pill">{selectedEvent.club_id}</span>
                  <h1 className="ptm-page-title">{selectedEvent.title}</h1>
                </div>
                <div className="ptm-card">
                  <div className="ptm-section-title">Important Event Information</div>
                  <p style={{ whiteSpace: 'pre-line', color: '#1F2937', marginBottom: '16px' }}>{selectedEvent.description}</p>
                  <div className="ptm-list">
                    <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MapPin size={15} color="#002970" /> Venue &amp; Timing</div><div className="ptm-list-sub">{selectedEvent.venue} • {selectedEvent.date} ({selectedEvent.start_time} - {selectedEvent.end_time})</div></div></div>
                    <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Users size={15} color="#002970" /> Confirmed Student Attendance</div><div className="ptm-list-sub">{selectedEvent.rsvps?.length || 0} Students Attending</div></div></div>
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
                        <Image size={16} color="#002970" /> Event photos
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
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">Campus Notice Board</h1>
                </div>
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
                          <span>›</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {showEvents && page === 'notice_detail' && selectedNotice && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('notices')}>←</button>
                  <span className="ptm-tag-pill">{selectedNotice.club_id} • {selectedNotice.created_at}</span>
                  <h1 className="ptm-page-title">{selectedNotice.title}</h1>
                </div>
                <div className="ptm-card">
                  <div className="ptm-section-title">Important Notice Details</div>
                  <p style={{ whiteSpace: 'pre-line', color: '#1F2937', marginBottom: '14px' }}>{selectedNotice.message}</p>
                  <div className="ptm-list-sub" style={{ marginBottom: '16px', display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Target size={15} color="#002970" />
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
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">Event Calendar</h1>
                </div>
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
                        <span>›</span>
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
                  <section className="ptm-attendance-hero" aria-label="Live Class In Progress" style={{ marginBottom: 14 }}>
                    <div className="ptm-attendance-hero-copy">
                      <span className="ptm-live-badge"><i /> Live Class In Progress</span>
                      <h2>{openClassSessions[0].course_title || openClassSessions[0].course_code || 'Live Class'}</h2>
                      <p>
                        {[
                          openClassSessions[0].class_group,
                          openClassSessions[0].beacon?.name || 'Classroom',
                          openClassSessions[0].faculty_name
                        ].filter(Boolean).join(' · ')}
                      </p>
                    </div>
                    <div className="ptm-attendance-hero-actions">
                      <Button
                        type="button"
                        onClick={() => {
                          setSelectedLiveSession(openClassSessions[0]);
                          setPage('classroom_ble');
                        }}
                      >
                        Check In Now
                      </Button>
                    </div>
                  </section>
                ) : (
                  <section className="ptm-card" aria-label="Classroom Check-In (BLE)" style={{ marginBottom: 14 }}>
                    <div className="ptm-row-between" style={{ gap: 12, alignItems: 'center' }}>
                      <div>
                        <div className="ptm-section-title" style={{ marginBottom: 4 }}>Classroom Check-In (BLE)</div>
                        <p className="ptm-list-sub" style={{ margin: 0 }}>
                          Verify your nearby classroom ESP32 beacon or save an offline attendance receipt.
                        </p>
                      </div>
                      <Button
                        type="button"
                        onClick={() => {
                          setSelectedLiveSession(null);
                          setPage('classroom_ble');
                        }}
                      >
                        Check In Now
                      </Button>
                    </div>
                  </section>
                )}
                <StudentAttendanceV2 apiUrl={apiUrl} modules={modules} user={user} onHome={() => setPage('home')} />
              </>
            )}
            {page === 'classroom_ble' && (
              <StudentClassroomAttendance
                user={safeUser}
                apiUrl={apiUrl}
                initialOpenSessions={openClassSessions}
                focusedSession={selectedLiveSession}
              />
            )}
            {showOutpass && page === 'leave_pass' && !isDayScholar && (
              <Suspense fallback={<ListRowSkeleton count={3} />}>
                <StudentLeavePassPanel
                  apiUrl={apiUrl}
                  user={safeUser}
                  hostels={hostelConfig}
                  initialPasses={leavePasses}
                  onPassesChange={(next) => updateLeavePasses(next, true)}
                  onMessageWarden={() => setPage(showGrievances ? 'new_complaint' : 'profile')}
                />
              </Suspense>
            )}

            {page === 'profile' && (
              <div className="mx-auto grid w-full max-w-2xl gap-4 px-4">
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">My Resident Profile</h1>
                </div>
                <div className="ptm-card">
                  <div className="ptm-section-title">Appearance</div>
                  <p className="ptm-list-sub" style={{ marginBottom: 10 }}>Choose Light, Dark, or match your device setting.</p>
                  <ThemeSwitcher />
                </div>
                <div className="ptm-card">
                  <div className="ptm-list">
                    <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title">Full Name & Roll No</div><div className="ptm-list-sub">{safeUser.full_name} ({safeUser.user_id})</div></div></div>
                    <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title">Resident Status</div><div className="ptm-list-sub">{isDayScholar ? 'Day Scholar (Non-Hosteller)' : `${safeUser.hostel_block}, ${safeUser.wing}, Room ${safeUser.room}`}</div></div></div>
                    <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title">Department & Year</div><div className="ptm-list-sub">{safeUser.department} • {safeUser.year || 'Resident'}</div></div></div>
                    <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title">Mobile</div><div className="ptm-list-sub">{safeUser.phone || 'Not provided'}</div></div></div>
                    <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title">Parent / guardian number</div><div className="ptm-list-sub">{safeUser.guardian_phone || 'Not provided'} · managed by your Warden</div></div></div>
                  </div>
                </div>
                <div className="ptm-card">
                  <div className="ptm-section-title">Request a profile correction</div>
                  <p className="ptm-list-sub" style={{ marginBottom: '14px' }}>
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
                        <p className="ptm-list-sub">Hostel, room, and wing changes require Warden approval. Your parent/guardian number is managed by your Warden.</p>
                        <button type="submit" className="ptm-btn-primary" disabled={profileSubmitting || profileRequests.some((item) => item.status === 'Pending')}>
                          {profileSubmitting ? 'Sending request…' : profileRequests.some((item) => item.status === 'Pending') ? 'Request pending warden approval' : 'Send request to warden'}
                        </button>
                      </form>
                      <div className="ptm-section-title" style={{ marginTop: '20px' }}>Request history</div>
                      {profileRequests.length === 0 ? (
                        <div className="ptm-list-sub">No profile change requests yet.</div>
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
                <Button variant="outline" type="button" className="ptm-profile-signout" onClick={onLogout}>
                  Sign out
                </Button>
              </div>
            )}

        </>
      </div>

      <TabBar
        items={mobileNavItems}
        active={mobileActive}
        onChange={handleMobileNav}
        className="ptm-student-tabbar"
      />
    </div>
  );
}