import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../api';
import { getCached, setCached } from '../../cache';
import { readSwrCache, writeSwrCache } from '../../utils/swrCache';
import { publishAttendanceSnapshot } from '../../utils/liveSessionStore';
import { hasLiveBleScanSupport, scanClassroomBeacons } from '../../utils/classroomBle';
import { getHostelOptions, inferHostelWing } from '../../hostelOptions';

export default function useStudentPortalData({
  apiUrl,
  safeUser,
  modules,
  onUserUpdate,
  page,
  setPage,
  selectedEvent,
  setSelectedEvent,
  setMsg,
}) {
  const cKey = `complaints_${safeUser.user_id}`;
  const dKey = `departments_${safeUser.hostel_block}`;
  const leavePassKey = `digital_leave_passes_${safeUser.college_id || 'college'}_${safeUser.user_id || 'student'}`;
  const uid = safeUser.user_id || 'me';
  const attSummaryKey = `att_v2_summary_${uid}`;
  const attHostelKey = `att_v2_hostel_${uid}`;
  const attSessionsKey = `att_v2_open_sessions_${uid}`;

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
  const [homeClassSummary, setHomeClassSummary] = useState(() => getCached(attSummaryKey) || []);
  const [homeHostelHistory, setHomeHostelHistory] = useState(() => getCached(attHostelKey) || null);
  const [homeOpenSessions, setHomeOpenSessions] = useState(() => getCached(attSessionsKey) || []);
  const [leavePasses, setLeavePasses] = useState(() => getCached(leavePassKey) || []);
  const [attendanceLogs, setAttendanceLogs] = useState([]);

  const [category, setCategory] = useState('ELECTRICITY');
  const [summary, setSummary] = useState('');
  const [description, setDescription] = useState('');
  const [attachedPhotoName, setAttachedPhotoName] = useState('');
  const [complaintFilter, setComplaintFilter] = useState('Open');
  const [submitting, setSubmitting] = useState(false);
  const [deletingTicketId, setDeletingTicketId] = useState(null);
  const [rsvpPending, setRsvpPending] = useState(false);
  const [feedbackSubmitting, setFeedbackSubmitting] = useState(false);
  const [feedbackRating, setFeedbackRating] = useState(5);
  const [feedbackReview, setFeedbackReview] = useState('');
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

  const profileIsDayScholar = (profileDraft.hostel_block || '').toLowerCase() === 'day scholar';
  const profileHostelOptions = getHostelOptions(
    hostelConfig,
    profileDraft.hostel_block,
    safeUser.college_id || safeUser.institute_id
  );
  const profileWings = profileHostelOptions.find(
    (hostel) => hostel.name.toLowerCase() === profileDraft.hostel_block.toLowerCase()
  )?.wings || [];
  const profileSelectedWing = profileDraft.wing
    || inferHostelWing(profileDraft.room, profileWings);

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
        let currentSessions = [];
        let currentSummary = [];
        results.forEach(([kind, data]) => {
          if (kind === 'sessions') {
            currentSessions = data;
            setHomeOpenSessions(data);
            setCached(attSessionsKey, data);
            writeSwrCache(attSessionsKey, data);
          }
          if (kind === 'class') {
            currentSummary = data;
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
        const backendSession = (currentSessions || []).find((session) => session.scope === 'CLASS') || null;
        let activeSession = backendSession;
        if (backendSession && hasLiveBleScanSupport()) {
          try {
            const scan = await scanClassroomBeacons({ durationMs: 900, allowSimulator: false });
            const room = String(backendSession.room_code || backendSession.beacon?.name || '').toLowerCase();
            const nearbyBeacon = (scan.beacons || []).find((beacon) => (
              beacon.state === 'ACTIVE'
              && (
                String(beacon.sessionId || '') === String(backendSession.id || backendSession.session_id || '')
                || (room && String(beacon.room_id || '').toLowerCase() === room)
              )
            ));
            if (nearbyBeacon) activeSession = { ...backendSession, nearbyBeacon };
          } catch (bleError) {
            console.warn('Could not refresh nearby classroom beacon state:', bleError);
          }
        }
        const classPresent = (currentSummary || []).reduce((total, course) => total + Number(course.present_count || 0), 0);
        const classHeld = (currentSummary || []).reduce((total, course) => total + Number(course.total_sessions || 0), 0);
        publishAttendanceSnapshot({
          subjects: currentSummary || [],
          overallPercentage: classHeld ? Math.round((classPresent / classHeld) * 100) : null,
          activeSession,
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
    const refreshHandler = () => void loadHomeAttendance();
    window.addEventListener('vidyut-live-session-refresh', refreshHandler);
    return () => {
      active = false;
      window.removeEventListener('vidyut-live-session-refresh', refreshHandler);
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
  }, [apiUrl, safeUser.user_id, safeUser.hostel_block, cKey, dKey, leavePassKey, attSessionsKey, attSummaryKey, attHostelKey, updateComplaints, updateEvents, updateLeavePasses, updateAttendanceLogs, onUserUpdate, setSelectedEvent]);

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
      status: 'SUBMITTED',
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

  return {
    uid,
    dataLoading,
    syncProgress,
    syncError,
    offlineCached,
    complaints,
    departments,
    events,
    clubs,
    notices,
    ads,
    homeClassSummary,
    homeHostelHistory,
    homeOpenSessions,
    leavePasses,
    attendanceLogs,
    hostelConfig,
    loadStudentData,
    updateLeavePasses,
    updateAttendanceLogs,
    category,
    setCategory,
    summary,
    setSummary,
    description,
    setDescription,
    attachedPhotoName,
    setAttachedPhotoName,
    complaintFilter,
    setComplaintFilter,
    submitting,
    deletingTicketId,
    handleCreateComplaint,
    handleDeleteComplaint,
    rsvpPending,
    handleRsvp,
    feedbackSubmitting,
    feedbackRating,
    setFeedbackRating,
    feedbackReview,
    setFeedbackReview,
    handleFeedback,
    profileRequests,
    profileLoading,
    setProfileLoading,
    hasProfileCache: Boolean(readSwrCache(`profile_requests_${uid}`)),
    profileSubmitting,
    profileError,
    setProfileError,
    profileRetry,
    setProfileRetry,
    profileDraft,
    setProfileDraft,
    profileIsDayScholar,
    profileHostelOptions,
    profileWings,
    profileSelectedWing,
    handleProfileRequest,
  };
}
