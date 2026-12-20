import React, { useState, useCallback, useMemo } from 'react';
import AcademicSetupPanel from './AcademicSetupPanel';
import DeanStaffManager from './DeanStaffManager';
import DeanStudentDirectory from './DeanStudentDirectory';
import { DeanAttendanceOverview } from './AttendanceOnlyPortals';
import FacultyAttendancePortal from './FacultyAttendancePortal';
import { GridCardSkeleton } from './SkeletonLoader';
import usePortalBackNavigation from '../hooks/usePortalBackNavigation';
import { Sidebar, TabBar } from './ui/DesignSystem';
import useDeanPortalData from './dean/useDeanPortalData';
import DeanHomeView from './dean/DeanHomeView';
import DeanApprovalsView from './dean/DeanApprovalsView';
import DeanClubsView from './dean/DeanClubsView';
import DeanOperationsView from './dean/DeanOperationsView';
import DeanAuditReportsView from './dean/DeanAuditReportsView';

export default function DeanPortal({ apiUrl, user, modules = {}, tenantName = 'Vidyut OS', institutionEmailDomain = '' }) {
  const [page, setPage] = useState('home');
  const showCampusLife = modules.event_radar === true;
  const showGrievances = modules.grievances === true;
  const showAttendance = modules.class_attendance === true || modules.hostel_attendance === true;
  const showGateSecurity = modules.gate_outpass === true;
  const reportScopes = useMemo(() => [
    ...(showCampusLife && showGrievances ? [{ id: 'All', label: 'Complete audit (clubs & grievances)' }] : []),
    ...(showCampusLife ? [{ id: 'Events', label: 'Clubs & events only' }] : []),
    ...(showGrievances ? [{ id: 'Grievances', label: 'Grievances only' }] : [])
  ], [showCampusLife, showGrievances]);

  const [currentDate] = useState(() => new Date());
  const [msg, setMsg] = useState(null);

  // Drill-down states
  const [selectedClub, setSelectedClub] = useState(null);
  const [clubSubView, setClubSubView] = useState('hub');
  const [selectedEvent, setSelectedEvent] = useState(null);
  const [selectedNotice, setSelectedNotice] = useState(null);
  const [previousPage, setPreviousPage] = useState('home');
  const [clubSearch, setClubSearch] = useState('');

  const data = useDeanPortalData({
    apiUrl,
    modules,
    tenantName,
    page,
    setPage,
    selectedEvent,
    setSelectedEvent,
    selectedNotice,
    setSelectedNotice,
    previousPage,
    setMsg,
  });

  // Interactive Event Calendar states
  const [calYear, setCalYear] = useState(2026);
  const [calMonth, setCalMonth] = useState(9);
  const [selectedDateStr, setSelectedDateStr] = useState('2026-10-28');

  // Reports & Print PDF Generator states
  const [reportYear, setReportYear] = useState(() => String(new Date().getFullYear()));
  const [reportClub, setReportClub] = useState('All');
  const [pdfScope, setPdfScope] = useState('All');
  const selectedReportScope = reportScopes.some((scope) => scope.id === pdfScope)
    ? pdfScope
    : reportScopes[0]?.id || 'All';
  const reportYears = [...new Set([
    reportYear,
    ...data.events.map((event) => (event.date || '').slice(0, 4))
  ])].filter((year) => /^\d{4}$/.test(year)).sort((left, right) => right.localeCompare(left));
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  const changeMonth = (offset) => {
    let m = calMonth + offset;
    let y = calYear;
    if (m < 0) {
      m = 11;
      y -= 1;
    } else if (m > 11) {
      m = 0;
      y += 1;
    }
    setCalMonth(m);
    setCalYear(y);
  };

  const openEventPage = (ev, fromPage) => {
    setSelectedEvent(ev);
    setPreviousPage(fromPage);
    setPage('event_detail');
  };

  const pendingEvents = data.events.filter((e) => e.status === 'Pending Dean Approval');
  const pendingNotices = data.notices.filter((n) => n.status === 'Pending Dean Approval');
  const centralDepts = data.departments.filter((d) => d.type === 'Central');
  const deanInitials = tenantName.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join('').toUpperCase();
  const eventsThisMonth = data.events.filter((event) => {
    const eventDate = new Date(event.date);
    return !Number.isNaN(eventDate.getTime())
      && eventDate.getFullYear() === currentDate.getFullYear()
      && eventDate.getMonth() === currentDate.getMonth();
  });
  const approvedFundsByClub = data.events.reduce((totals, event) => {
    if (event.status !== 'Approved') return totals;
    const amount = Number(String(event.budget || '').replace(/[^\d.]/g, ''));
    if (Number.isFinite(amount) && amount > 0) {
      totals[event.club_id] = (totals[event.club_id] || 0) + amount;
    }
    return totals;
  }, {});
  const fundRows = Object.entries(approvedFundsByClub)
    .map(([clubId, amount]) => ({
      clubId,
      clubName: data.clubs.find((club) => club.club_id === clubId)?.name || clubId,
      amount
    }))
    .sort((first, second) => second.amount - first.amount)
    .slice(0, 4);
  const maxApprovedFunds = Math.max(...fundRows.map((row) => row.amount), 1);

  const deanNavItems = [
    { id: 'home', label: 'Dashboard', icon: 'home' },
    ...(showCampusLife ? [
      { id: 'clubs_list', label: 'Clubs & chapters', icon: 'users', count: data.clubs.length },
      { id: 'event_approvals', label: 'Event approvals', icon: 'calendar', count: pendingEvents.length },
      { id: 'notice_approvals', label: 'Notice approvals', icon: 'file', count: pendingNotices.length },
      { id: 'calendar', label: 'Event calendar', icon: 'calendar' },
      { id: 'create_club', label: 'Create a club', icon: 'arrow' },
      { id: 'central_depts', label: 'Central departments', icon: 'building' }
    ] : []),
    { id: 'wardens', label: 'Hostel wardens', icon: 'users' },
    { id: 'student_onboarding', label: 'Students & CSV', icon: 'users', count: data.studentsCount },
    { id: 'academic_setup', label: 'Academic setup', icon: 'building' },
    { id: 'classroom_ble', label: 'Academics / Classroom BLE', icon: 'attendance' },
    { id: 'staff_accounts', label: 'Staff accounts', icon: 'lock' },
    ...(showGateSecurity ? [{ id: 'gate_security', label: 'Gate security', icon: 'shield' }] : []),
    ...(showAttendance ? [{ id: 'attendance_reports', label: 'Attendance reports', icon: 'attendance' }] : []),
    ...((showGrievances || showCampusLife) ? [{ id: 'reports', label: 'Audit reports', icon: 'file' }] : [])
  ];
  const deanSidebarPage = (
    page === 'event_detail' ? 'event_approvals'
      : page === 'notice_detail' ? 'notice_approvals'
        : page === 'club_detail' ? 'clubs_list'
          : page
  );
  const deanMobileItems = [
    { id: 'home', label: 'Home', icon: 'home' },
    ...(showCampusLife ? [{ id: 'event_approvals', label: 'Events', icon: 'calendar' }] : []),
    ...(showCampusLife ? [{ id: 'notice_approvals', label: 'Notices', icon: 'file' }] : []),
    { id: 'student_onboarding', label: 'Students', icon: 'users' },
    { id: 'classroom_ble', label: 'Classroom BLE', icon: 'attendance' },
    { id: 'staff_accounts', label: 'Staff', icon: 'lock' },
    ...((showGrievances || showCampusLife) ? [{ id: 'reports', label: 'Reports', icon: 'file' }] : [])
  ];
  const deanMobileActive = (
    ['notice_approvals', 'notice_detail'].includes(page) ? 'notice_approvals'
      : ['event_approvals', 'event_detail'].includes(page) ? 'event_approvals'
        : page === 'clubs_list' || page === 'club_detail' ? 'clubs_list'
          : page === 'student_onboarding' ? 'student_onboarding'
            : page === 'classroom_ble' ? 'classroom_ble'
              : ['reports', 'attendance_reports'].includes(page) ? 'reports'
                : ['staff_accounts', 'wardens'].includes(page) ? 'staff_accounts'
                  : 'home'
  );
  const handleDeanBack = useCallback(() => {
    if (page === 'classroom_ble') {
      setPage('home');
      return true;
    }
    if (page === 'club_detail' && clubSubView !== 'hub') {
      setClubSubView('hub');
      return true;
    }
    if (page === 'club_detail') {
      setPage('clubs_list');
      return true;
    }
    if (page === 'event_detail') {
      setPage(previousPage || 'event_approvals');
      return true;
    }
    if (page === 'notice_detail') {
      setPage('notice_approvals');
      return true;
    }
    return false;
  }, [page, clubSubView, previousPage]);
  usePortalBackNavigation(page, setPage, handleDeanBack);

  const filteredClubs = data.clubs.filter((c) => {
    const q = clubSearch.toLowerCase();
    return (
      (c.name || '').toLowerCase().includes(q) ||
      (c.club_id || '').toLowerCase().includes(q) ||
      (c.faculty_advisor || '').toLowerCase().includes(q)
    );
  });

  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];
  const firstDay = new Date(calYear, calMonth, 1).getDay();
  const daysNum = new Date(calYear, calMonth + 1, 0).getDate();

  return (
    <div className="ptm-shell-layout">
      <Sidebar
        title="Dean workspace"
        brand={{ name: tenantName, initials: deanInitials }}
        items={deanNavItems}
        active={deanSidebarPage}
        onChange={setPage}
        className="ptm-dean-sidebar"
      />

      {/* Main Content Area */}
      <div className="ptm-page-wrap pb-28">
        {msg && (
          <div className="ptm-toast" onClick={() => setMsg(null)}>
            {msg}
          </div>
        )}

        {data.dataLoading ? (
          <GridCardSkeleton count={4} />
        ) : (
          <>
            {page === 'classroom_ble' && (
              <FacultyAttendancePortal user={user} apiUrl={apiUrl} adminView />
            )}

            {/* ==========================================
                1. DEAN DASHBOARD HOME
                ========================================== */}
            {page === 'home' && (
              <DeanHomeView
                currentDate={currentDate}
                user={user}
                tenantName={tenantName}
                clubSearch={clubSearch}
                setClubSearch={setClubSearch}
                setPage={setPage}
                showAttendance={showAttendance}
                attendanceToday={data.attendanceToday}
                showCampusLife={showCampusLife}
                pendingEvents={pendingEvents}
                pendingNotices={pendingNotices}
                showGrievances={showGrievances}
                complaints={data.complaints}
                eventsThisMonth={eventsThisMonth}
                monthNames={monthNames}
                handleApproveEvent={data.handleApproveEvent}
                handleApproveNotice={data.handleApproveNotice}
                fundRows={fundRows}
                maxApprovedFunds={maxApprovedFunds}
              />
            )}

            <DeanClubsView
              showCampusLife={showCampusLife}
              page={page}
              setPage={setPage}
              clubs={data.clubs}
              filteredClubs={filteredClubs}
              clubSearch={clubSearch}
              setClubSearch={setClubSearch}
              selectedClub={selectedClub}
              setSelectedClub={setSelectedClub}
              clubSubView={clubSubView}
              setClubSubView={setClubSubView}
              events={data.events}
              openEventPage={openEventPage}
              clubForm={data.clubForm}
              setClubForm={data.setClubForm}
              handleCreateClub={data.handleCreateClub}
              institutionEmailDomain={institutionEmailDomain}
              monthNames={monthNames}
              calMonth={calMonth}
              calYear={calYear}
              changeMonth={changeMonth}
              firstDay={firstDay}
              daysNum={daysNum}
              selectedDateStr={selectedDateStr}
              setSelectedDateStr={setSelectedDateStr}
            />

            <DeanApprovalsView
              showCampusLife={showCampusLife}
              page={page}
              setPage={setPage}
              previousPage={previousPage}
              events={data.events}
              pendingEvents={pendingEvents}
              selectedEvent={selectedEvent}
              notices={data.notices}
              pendingNotices={pendingNotices}
              selectedNotice={selectedNotice}
              setSelectedNotice={setSelectedNotice}
              checkTimeClash={data.checkTimeClash}
              openEventPage={openEventPage}
              handleApproveEvent={data.handleApproveEvent}
              handleDeleteEvent={data.handleDeleteEvent}
              handleApproveNotice={data.handleApproveNotice}
              handleDeleteNotice={data.handleDeleteNotice}
            />

            <DeanOperationsView
              showCampusLife={showCampusLife}
              showGateSecurity={showGateSecurity}
              page={page}
              setPage={setPage}
              hostels={data.hostels}
              deptForm={data.deptForm}
              setDeptForm={data.setDeptForm}
              handleCreateCentralDept={data.handleCreateCentralDept}
              centralDepts={centralDepts}
              institutionEmailDomain={institutionEmailDomain}
              hostelForm={data.hostelForm}
              setHostelForm={data.setHostelForm}
              handleSaveHostel={data.handleSaveHostel}
              wardenForm={data.wardenForm}
              setWardenForm={data.setWardenForm}
              handleUpdateWarden={data.handleUpdateWarden}
              gateSecurityForm={data.gateSecurityForm}
              setGateSecurityForm={data.setGateSecurityForm}
              handleSaveGateSecurity={data.handleSaveGateSecurity}
              gateSecurityStaff={data.gateSecurityStaff}
            />

            {page === 'student_onboarding' && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">Students &amp; Bulk CSV Onboarding</h1>
                  <p className="ptm-page-sub">Batch import students with automatic 32-bit BLE Roll IDs or reset hardware device bindings.</p>
                </div>
                <DeanStudentDirectory apiUrl={apiUrl} onStudentsChanged={data.loadDeanData} />
              </div>
            )}

            {page === 'staff_accounts' && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">Staff & account management</h1>
                </div>
                <DeanStaffManager apiUrl={apiUrl} />
              </div>
            )}

            {page === 'academic_setup' && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">Academic setup</h1>
                </div>
                <AcademicSetupPanel apiUrl={apiUrl} />
              </div>
            )}

            {showAttendance && page === 'attendance_reports' && (
              <DeanAttendanceOverview apiUrl={apiUrl} modules={modules} />
            )}

            {/* ==========================================
                11. REPORTS & CUSTOM LANDSCAPE PDF EXPORT
                ========================================== */}
            {(showGrievances || showCampusLife) && page === 'reports' && (
              <DeanAuditReportsView
                setPage={setPage}
                selectedReportScope={selectedReportScope}
                setPdfScope={setPdfScope}
                reportScopes={reportScopes}
                showCampusLife={showCampusLife}
                showGrievances={showGrievances}
                reportClub={reportClub}
                setReportClub={setReportClub}
                clubs={data.clubs}
                reportYear={reportYear}
                setReportYear={setReportYear}
                reportYears={reportYears}
                fromDate={fromDate}
                setFromDate={setFromDate}
                toDate={toDate}
                setToDate={setToDate}
                tenantName={tenantName}
                events={data.events}
                complaints={data.complaints}
                studentsCount={data.studentsCount}
                institutionEmailDomain={institutionEmailDomain}
              />
            )}
          </>
        )}
      </div>

      <TabBar
        items={deanMobileItems}
        active={deanMobileActive}
        onChange={setPage}
        className="ptm-dean-tabbar"
      />
    </div>
  );
}
