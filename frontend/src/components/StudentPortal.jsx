import React, { lazy, Suspense, useState, useCallback, useMemo } from 'react';
import { ArrowLeft, Bell, BluetoothConnected } from 'lucide-react';
import { switchToNextApiRoute } from '../api';
import { isEventCompleted } from '../eventUtils';
import { ListRowSkeleton } from './SkeletonLoader';
import { StudentAttendance as StudentAttendanceV2 } from './AttendanceOnlyPortals';
import StudentClassroomAttendance from './StudentClassroomAttendance';
import usePortalBackNavigation from '../hooks/usePortalBackNavigation';
import { ProgressBar, Sidebar, TabBar } from './ui/DesignSystem';
import {
  StudentOverflowMenu,
  formatWingLabel,
  getPassNavigationIntent,
} from './student/StudentOverflowMenu';
import useStudentPortalData from './student/useStudentPortalData';
import StudentHomeView from './student/StudentHomeView';
import {
  StudentComplaintsSection,
  StudentTicketDrawer,
} from './student/StudentComplaintsView';
import {
  StudentCampusProfileView,
  StudentEventsAndClubsViews,
} from './student/StudentCampusViews';
import {
  StudentDeviceCertificateDrawer,
  StudentNotificationsDrawer,
  StudentSettingsView,
} from './student/StudentSettingsView';

const StudentBiometricAttendancePanel = lazy(() =>
  import('./StudentSecurityServices').then((module) => ({ default: module.StudentBiometricAttendancePanel }))
);
const StudentLeavePassPanel = lazy(() =>
  import('./StudentSecurityServices').then((module) => ({ default: module.StudentLeavePassPanel }))
);

export default function StudentPortal({ user, apiUrl, onUserUpdate, onLogout, modules, collegeName, collegeLogo }) {
  const safeUser = user || {};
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
  const [campusTab, setCampusTab] = useState('clubs');
  const [heroModePref, setHeroModePref] = useState(() => (typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'online'));
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [settingsReturnPage, setSettingsReturnPage] = useState('home');
  const [deviceEnrollmentRequested, setDeviceEnrollmentRequested] = useState(false);

  const [calYear, setCalYear] = useState(() => new Date().getFullYear());
  const [calMonth, setCalMonth] = useState(() => new Date().getMonth());
  const [selectedDateStr, setSelectedDateStr] = useState(() => {
    const today = new Date();
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  });

  const data = useStudentPortalData({
    apiUrl,
    safeUser,
    modules,
    onUserUpdate,
    page,
    setPage,
    selectedEvent,
    setSelectedEvent,
    setMsg,
  });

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

  const isDayScholar = (safeUser.hostel_block || '').toLowerCase() === 'day scholar';
  const showGrievances = modules?.grievances === true;
  const showEvents = modules?.event_radar === true;
  const showAttendance = modules?.attendance === true;
  const showAttendanceV2 = modules?.class_attendance === true || modules?.hostel_attendance === true;
  const showOutpass = modules?.gate_outpass === true;

  const visibleEvents = useMemo(
    () => data.events.filter((event) => event.status === 'Approved' || event.status === 'Completed'),
    [data.events]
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
  const classSessionsTotal = data.homeClassSummary.reduce((total, course) => total + Number(course.total_sessions || 0), 0);
  const classPresentTotal = data.homeClassSummary.reduce((total, course) => total + Number(course.present_count || 0), 0);
  const classAttendancePercent = classSessionsTotal
    ? Math.round((classPresentTotal / classSessionsTotal) * 100)
    : null;
  const openClassSessions = useMemo(
    () => (data.homeOpenSessions || []).filter((session) => session.scope === 'CLASS'),
    [data.homeOpenSessions]
  );
  const latestHomeSession = openClassSessions[0] || data.homeOpenSessions[0] || null;
  const hostelRecords = data.homeHostelHistory?.records || [];
  const latestHostelStatus = hostelRecords.length ? hostelRecords[hostelRecords.length - 1].status : '';
  const homeSessionTime = latestHomeSession?.created_at
    ? new Date(latestHomeSession.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';

  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const firstDay = new Date(calYear, calMonth, 1).getDay();
  const daysNum = new Date(calYear, calMonth + 1, 0).getDate();
  const approvedPassesCount = useMemo(
    () => (data.leavePasses || []).filter((p) => p.status === 'Approved').length,
    [data.leavePasses]
  );
  const openComplaintsCount = useMemo(
    () => (data.complaints || []).filter((c) => c.status !== 'Completed').length,
    [data.complaints]
  );
  const hasUnreadNotifications = data.notices.length > 0 || openClassSessions.length > 0 || approvedPassesCount > 0;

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

  const openProfile = () => {
    if (page === 'profile') return;
    data.setProfileLoading(!data.hasProfileCache);
    data.setProfileError('');
    setPage('profile');
  };
  const openProfileInCampus = () => {
    setCampusTab('profile');
    setPage('campus');
    if (data.profileRequests.length === 0 && !data.profileLoading) {
      data.setProfileRetry((count) => count + 1);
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
        {data.dataLoading && (
          <div className="ptm-sync-progress" role="status" aria-label="Syncing campus updates">
            <span>Syncing campus updates</span>
            <strong>{data.syncProgress}%</strong>
            <ProgressBar value={data.syncProgress} label="Campus sync progress" />
          </div>
        )}
        {data.syncError && !data.offlineCached && (
          <div className="ptm-sync-note error ptm-sync-note--stack" role="status">
            <span className="ptm-sync-note__text">{data.syncError}</span>
            <div className="ptm-sync-note__actions">
              <button
                type="button"
                className="ptm-sync-retry"
                onClick={() => {
                  switchToNextApiRoute();
                  void data.loadStudentData({ manualRetry: true });
                }}
              >
                Switch Route &amp; Retry
              </button>
              <button
                type="button"
                className="ptm-sync-retry"
                onClick={() => void data.loadStudentData({ manualRetry: true })}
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
            <StudentHomeView
              safeUser={safeUser}
              collegeName={collegeName}
              greeting={greeting}
              studentName={studentName}
              hasUnreadNotifications={hasUnreadNotifications}
              onOpenNotifications={() => setNotificationsDrawerOpen(true)}
              moreMenuOpen={moreMenuOpen}
              onToggleMoreMenu={() => setMoreMenuOpen((open) => !open)}
              onOverflowNavigate={handleOverflowNavigation}
              onOpenProfileInCampus={openProfileInCampus}
              heroModePref={heroModePref}
              onToggleHeroMode={() => setHeroModePref((m) => (m === 'online' ? 'offline' : 'online'))}
              latestHomeSession={latestHomeSession}
              homeSessionTime={homeSessionTime}
              classAttendancePercent={classAttendancePercent}
              openClassSessions={openClassSessions}
              latestHostelStatus={latestHostelStatus}
              homeHostelHistory={data.homeHostelHistory}
              openComplaintsCount={openComplaintsCount}
              approvedPassesCount={approvedPassesCount}
              leavePassesCount={data.leavePasses.length}
              isDayScholar={isDayScholar}
              showOutpass={showOutpass}
              showAttendance={showAttendance}
              showAttendanceV2={showAttendanceV2}
              showEvents={showEvents}
              ads={data.ads}
              upcomingEvents={upcomingEvents}
              notices={data.notices}
              onNavigatePage={setPage}
              onSelectEvent={(event) => { setSelectedEvent(event); setPage('event_detail'); }}
              onSelectNotice={(notice) => { setSelectedNotice(notice); setPage('notice_detail'); }}
            />
          )}

          <StudentComplaintsSection
            page={page}
            setPage={setPage}
            dataLoading={data.dataLoading}
            complaints={data.complaints}
            departments={data.departments}
            category={data.category}
            setCategory={data.setCategory}
            summary={data.summary}
            setSummary={data.setSummary}
            description={data.description}
            setDescription={data.setDescription}
            attachedPhotoName={data.attachedPhotoName}
            setAttachedPhotoName={data.setAttachedPhotoName}
            submitting={data.submitting}
            deletingTicketId={data.deletingTicketId}
            complaintFilter={data.complaintFilter}
            setComplaintFilter={data.setComplaintFilter}
            handleCreateComplaint={data.handleCreateComplaint}
            handleDeleteComplaint={data.handleDeleteComplaint}
            onOpenTicketDrawer={setTicketDrawerItem}
            selectedTicket={selectedTicket}
            showGrievances={showGrievances}
            isDayScholar={isDayScholar}
          />

          <StudentEventsAndClubsViews
            showEvents={showEvents}
            page={page}
            setPage={setPage}
            dataLoading={data.dataLoading}
            clubs={data.clubs}
            selectedClub={selectedClub}
            setSelectedClub={setSelectedClub}
            clubSubView={clubSubView}
            setClubSubView={setClubSubView}
            visibleEvents={visibleEvents}
            selectedEvent={selectedEvent}
            setSelectedEvent={setSelectedEvent}
            notices={data.notices}
            selectedNotice={selectedNotice}
            setSelectedNotice={setSelectedNotice}
            safeUser={safeUser}
            rsvpPending={data.rsvpPending}
            handleRsvp={data.handleRsvp}
            feedbackSubmitting={data.feedbackSubmitting}
            feedbackRating={data.feedbackRating}
            setFeedbackRating={data.setFeedbackRating}
            feedbackReview={data.feedbackReview}
            setFeedbackReview={data.setFeedbackReview}
            handleFeedback={data.handleFeedback}
            monthNames={monthNames}
            calMonth={calMonth}
            calYear={calYear}
            changeMonth={changeMonth}
            firstDay={firstDay}
            daysNum={daysNum}
            eventsByDate={eventsByDate}
            selectedDateStr={selectedDateStr}
            setSelectedDateStr={setSelectedDateStr}
            selectedDateEvents={selectedDateEvents}
          />

          {showAttendance && page === 'attendance' && (
            <Suspense fallback={<ListRowSkeleton count={3} />}>
              <StudentBiometricAttendancePanel
                apiUrl={apiUrl}
                user={safeUser}
                hostels={data.hostelConfig}
                initialLogs={data.attendanceLogs}
                onLogsChange={(next) => data.updateAttendanceLogs(next, true)}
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
              classSummary={data.homeClassSummary}
              onOpenDailyReport={showAttendanceV2 ? () => setPage('attendance_v2') : null}
            />
          )}
          {showOutpass && page === 'leave_pass' && !isDayScholar && (
            <Suspense fallback={<ListRowSkeleton count={3} />}>
              <StudentLeavePassPanel
                apiUrl={apiUrl}
                user={safeUser}
                hostels={data.hostelConfig}
                initialMode={initialPassMode}
                hideHeader
                initialPasses={data.leavePasses}
                onPassesChange={(next) => data.updateLeavePasses(next, true)}
                onMessageWarden={() => setPage(showGrievances ? 'my_complaints' : 'campus')}
                onOpenProfile={openProfileInCampus}
              />
            </Suspense>
          )}

          {page === 'settings' && (
            <StudentSettingsView
              safeUser={safeUser}
              openDeviceSetup={openDeviceSetup}
              onLogout={onLogout}
            />
          )}

          <StudentCampusProfileView
            page={page}
            setPage={setPage}
            campusTab={campusTab}
            setCampusTab={setCampusTab}
            notices={data.notices}
            clubs={data.clubs}
            upcomingEvents={upcomingEvents}
            safeUser={safeUser}
            isDayScholar={isDayScholar}
            rsvpPending={data.rsvpPending}
            handleRsvp={data.handleRsvp}
            setSelectedNotice={setSelectedNotice}
            setSelectedClub={setSelectedClub}
            setClubSubView={setClubSubView}
            setSelectedEvent={setSelectedEvent}
            openDeviceSetup={openDeviceSetup}
            profileError={data.profileError}
            profileLoading={data.profileLoading}
            setProfileLoading={data.setProfileLoading}
            setProfileError={data.setProfileError}
            setProfileRetry={data.setProfileRetry}
            handleProfileRequest={data.handleProfileRequest}
            profileDraft={data.profileDraft}
            setProfileDraft={data.setProfileDraft}
            profileHostelOptions={data.profileHostelOptions}
            profileIsDayScholar={data.profileIsDayScholar}
            profileSelectedWing={data.profileSelectedWing}
            profileWings={data.profileWings}
            profileSubmitting={data.profileSubmitting}
            profileRequests={data.profileRequests}
          />
        </>
      </div>

      <StudentNotificationsDrawer
        open={notificationsDrawerOpen}
        onOpenChange={setNotificationsDrawerOpen}
        openClassSessions={openClassSessions}
        notices={data.notices}
        onOpenClassroomBle={() => setPage('classroom_ble')}
        onSelectNotice={(notice) => { setSelectedNotice(notice); setPage('notice_detail'); }}
      />

      <StudentTicketDrawer
        ticketDrawerItem={ticketDrawerItem}
        safeUser={safeUser}
        onClose={() => setTicketDrawerItem(null)}
        onOpenFullTicket={(ticket) => { setSelectedTicket(ticket); setTicketDrawerItem(null); setPage('ticket_detail'); }}
      />

      <StudentDeviceCertificateDrawer
        open={deviceCertOpen}
        onOpenChange={setDeviceCertOpen}
        safeUser={safeUser}
      />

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
