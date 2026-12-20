import React, { useState, useEffect, useCallback, useRef } from 'react';
import { apiFetch } from '../api';
import { getCached, setCached } from '../cache';
import { getHostelOptions, inferHostelWing } from '../hostelOptions';
import { WardenAttendancePanel, WardenLeavePassPanel } from './CampusSecurity';
import { WardenAttendance as WardenAttendanceV2 } from './AttendanceOnlyPortals';
import { ListRowSkeleton } from './SkeletonLoader';
import usePortalBackNavigation from '../hooks/usePortalBackNavigation';
import { escapeHtml } from '../utils/html';
import { StatusPill } from './ui/DesignSystem';

async function readResponse(response, fallback = 'Request failed') {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || data.message || fallback);
  return data;
}

function WardenAttendanceWorkspace({ apiUrl, user, modules }) {
  const showNightly = modules?.attendance === true;
  const showLiveWing = modules?.hostel_attendance === true;
  const [mode, setMode] = useState(showNightly ? 'nightly' : 'live');
  const modes = [
    ...(showNightly ? [{ id: 'nightly', label: 'Nightly' }] : []),
    ...(showLiveWing ? [{ id: 'live', label: 'Live Wing' }] : [])
  ];
  const activeMode = modes.some((item) => item.id === mode) ? mode : modes[0]?.id;

  return (
    <div>
      {modes.length > 1 && (
        <nav className="av-tabs" aria-label="Hostel attendance modes">
          {modes.map((item) => (
            <button key={item.id} className={activeMode === item.id ? 'is-active' : ''} onClick={() => setMode(item.id)}>
              {item.label}
            </button>
          ))}
        </nav>
      )}
      {activeMode === 'nightly' && showNightly && <WardenAttendancePanel apiUrl={apiUrl} user={user} />}
      {activeMode === 'live' && showLiveWing && <WardenAttendanceV2 apiUrl={apiUrl} modules={modules} user={user} />}
    </div>
  );
}

export default function WardenPortal({ user, apiUrl, modules }) {
  const safeUser = user || {};
  const hostelBlock = safeUser.hostel_block || '';
  const showGrievances = modules?.grievances === true;
  const showAttendance = modules?.attendance === true;
  const showHostelAttendance = modules?.hostel_attendance === true;
  const showAttendanceV2 = modules?.class_attendance === true || modules?.hostel_attendance === true;
  const showGateOutpass = modules?.gate_outpass === true;
  const sKey = `warden_students_${hostelBlock}`;
  const cKey = `warden_complaints_${hostelBlock}`;
  const dKey = `warden_depts_${hostelBlock}`;
  const leavePassKey = `warden_leave_passes_${safeUser.college_id || 'college'}_${hostelBlock || 'hostel'}`;
  const attendanceLogKey = `warden_attendance_logs_${safeUser.college_id || 'college'}_${hostelBlock || 'hostel'}`;

  const [page, setPage] = useState('home');
  usePortalBackNavigation(page, setPage);
  const [dataLoading, setDataLoading] = useState(false);
  const [students, setStudents] = useState(() => getCached(sKey) || []);
  const [complaints, setComplaints] = useState(() => getCached(cKey) || []);
  const [departments, setDepartments] = useState(() => getCached(dKey) || []);
  const [leavePasses, setLeavePasses] = useState(() => getCached(leavePassKey) || []);
  const [attendanceLogs, setAttendanceLogs] = useState(() => getCached(attendanceLogKey) || []);
  const leavePassVersionRef = useRef(0);
  const attendanceLogVersionRef = useRef(0);
  const [hostelConfig, setHostelConfig] = useState([]);
  const [profileRequests, setProfileRequests] = useState([]);
  const [reviewingRequestId, setReviewingRequestId] = useState(null);
  const [attendanceWingFilter, setAttendanceWingFilter] = useState('All');
  const [msg, setMsg] = useState(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [editingStudent, setEditingStudent] = useState(null);
  const [resettingDeviceUserId, setResettingDeviceUserId] = useState(null);
  const [editForm, setEditForm] = useState({ hostel_block: '', wing: '', room: '', phone: '', guardian_phone: '' });

  const [newStudent, setNewStudent] = useState({
    user_id: '',
    full_name: '',
    wing: '',
    room: '',
    department: 'Civil Engineering',
    year: '1st Year',
    phone: '',
    guardian_phone: ''
  });

  const [newDept, setNewDept] = useState({ dept_id: '', name: '', email: '', icon: '🛠️' });
  const [selectedTicket, setSelectedTicket] = useState(null);
  const [wardenRemark, setWardenRemark] = useState('');

  const [regWing, setRegWing] = useState('All');
  const [regCategory, setRegCategory] = useState('All');
  const [complaintWingFilter, setComplaintWingFilter] = useState('All');
  const [complaintStatusFilter, setComplaintStatusFilter] = useState('All');
  const hostelWings = hostelConfig.find((item) => item.name === hostelBlock)?.wings || [];
  const editHostelOptions = getHostelOptions(
    hostelConfig,
    editForm.hostel_block,
    safeUser.college_id || safeUser.institute_id
  );
  const editHostelWings = editHostelOptions.find(
    (item) => item.name.toLowerCase() === editForm.hostel_block.toLowerCase()
  )?.wings || [];

  const updateLeavePasses = useCallback((next, isMutation = false) => {
    if (isMutation) leavePassVersionRef.current += 1;
    setLeavePasses(next);
    setCached(leavePassKey, next);
  }, [leavePassKey]);

  const updateAttendanceLogs = useCallback((next, isMutation = false) => {
    if (isMutation) attendanceLogVersionRef.current += 1;
    setAttendanceLogs(next);
    setCached(attendanceLogKey, next);
  }, [attendanceLogKey]);

  const loadWardenData = useCallback(async () => {
    const leaveVersion = leavePassVersionRef.current;
    const logVersion = attendanceLogVersionRef.current;
    const hasCache = Boolean(getCached(sKey) || getCached(cKey));
    if (!hasCache) {
      setDataLoading(true);
    }

    try {
      const bootstrapResponse = await apiFetch(
        `${apiUrl}/api/portal/bootstrap?hostel_block=${encodeURIComponent(hostelBlock)}`
      );
      const data = await readResponse(bootstrapResponse, 'Could not load Warden portal data.');
      const fetchedStudents = data.students || [];
      const fetchedComplaints = data.complaints || [];
      const fetchedDepartments = data.departments || [];
      setStudents(fetchedStudents);
      setCached(sKey, fetchedStudents);
      setComplaints(fetchedComplaints);
      setCached(cKey, fetchedComplaints);
      setDepartments(fetchedDepartments);
      setCached(dKey, fetchedDepartments);
      setHostelConfig(data.hostels || []);
      setProfileRequests(data.profile_requests || []);
      if (leaveVersion === leavePassVersionRef.current) updateLeavePasses(data.leave_passes || []);
      if (logVersion === attendanceLogVersionRef.current) updateAttendanceLogs(data.attendance_logs || []);
    } catch (error) {
      setMsg(error.message || 'Could not refresh Warden portal data.');
    } finally {
      setDataLoading(false);
    }
  }, [apiUrl, hostelBlock, sKey, cKey, dKey, updateLeavePasses, updateAttendanceLogs]);

  useEffect(() => {
    loadWardenData();
  }, [loadWardenData]);

  useEffect(() => {
    if (page !== 'biometric_attendance' && page !== 'leave_passes') return undefined;
    let active = true;
    let inFlight = false;
    let activeController = null;
    const timer = window.setInterval(async () => {
      if (!active || inFlight || document.hidden) return;
      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      const leaveVersion = leavePassVersionRef.current;
      const logVersion = attendanceLogVersionRef.current;
      try {
        const response = await apiFetch(`${apiUrl}/api/portal/bootstrap?hostel_block=${encodeURIComponent(hostelBlock)}`, {
          signal: controller.signal
        });
        const data = await readResponse(response, 'Could not refresh attendance logs.');
        if (!active || controller.signal.aborted) return;
        if (logVersion === attendanceLogVersionRef.current) updateAttendanceLogs(data.attendance_logs || []);
        if (leaveVersion === leavePassVersionRef.current) updateLeavePasses(data.leave_passes || []);
      } catch (error) {
        if (!active || controller.signal.aborted || error?.name === 'AbortError') return;
        setMsg(error.message || 'Could not refresh attendance logs.');
      } finally {
        if (activeController === controller) activeController = null;
        inFlight = false;
      }
    }, 30000);
    return () => {
      active = false;
      window.clearInterval(timer);
      activeController?.abort();
    };
  }, [apiUrl, hostelBlock, page, updateAttendanceLogs, updateLeavePasses]);

  const handleOpenEditStudent = (st) => {
    const currentHostel = st.hostel_block || hostelBlock;
    const wings = getHostelOptions(
      hostelConfig,
      currentHostel,
      safeUser.college_id || safeUser.institute_id
    ).find((item) => item.name.toLowerCase() === currentHostel.toLowerCase())?.wings || [];
    setEditingStudent(st);
    setEditForm({
      hostel_block: currentHostel,
      wing: inferHostelWing(st.room, wings, st.wing),
      room: st.room || '',
      phone: st.phone || '',
      guardian_phone: st.guardian_phone || ''
    });
    setPage('edit_student');
  };

  const handleSaveStudentEdit = async (e) => {
    e.preventDefault();
    if (!editingStudent) return;

    try {
      const response = await apiFetch(`${apiUrl}/api/warden/update-student`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_id: editingStudent.user_id,
          ...editForm
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) throw new Error(data.detail || 'Could not update this student.');
      setMsg(data.message || `Updated ${editingStudent.full_name}.`);
      setPage('directory');
      await loadWardenData();
    } catch (error) {
      setMsg(error.message || 'Could not update this student.');
    }
  };

  const handleResetStudentDevice = async (student) => {
    if (resettingDeviceUserId) return;
    if (!window.confirm(
      `Reset hardware device binding for ${student.full_name} (${student.user_id})? They will be able to enroll a new phone on next login.`
    )) {
      return;
    }
    setResettingDeviceUserId(student.user_id);
    try {
      const response = await apiFetch(
        `${apiUrl}/api/attendance-v2/device/reset/${encodeURIComponent(student.user_id)}`,
        { method: 'POST' }
      );
      const data = await readResponse(response, 'Could not reset device binding.');
      const nextStudents = students.map((item) => (
        item.user_id === student.user_id
          ? { ...item, biometric_status: 'Unenrolled', has_device_bound: false }
          : item
      ));
      setStudents(nextStudents);
      setCached(sKey, nextStudents);
      setMsg(data.message || `Device binding reset for ${student.full_name} (${student.user_id}).`);
    } catch (error) {
      setMsg(error.message || 'Could not reset device binding.');
    } finally {
      setResettingDeviceUserId(null);
    }
  };

  const handleReviewProfileRequest = async (profileRequest, decision) => {
    if (reviewingRequestId) return;
    setReviewingRequestId(profileRequest.request_id);
    try {
      const res = await apiFetch(`${apiUrl}/api/warden/profile-requests/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id: profileRequest.request_id, decision })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.detail || 'Could not review this profile request.');

      setProfileRequests((current) => current.filter((item) => item.request_id !== profileRequest.request_id));
      if (decision === 'approved') {
        const changes = profileRequest.requested_changes || {};
        const transferred = changes.hostel_block && changes.hostel_block.toLowerCase() !== hostelBlock.toLowerCase();
        const updatedStudents = students
          .map((student) => student.user_id.toUpperCase() === profileRequest.student_id.toUpperCase()
            ? { ...student, ...changes }
            : student)
          .filter((student) => !transferred || student.user_id.toUpperCase() !== profileRequest.student_id.toUpperCase());
        setStudents(updatedStudents);
        setCached(sKey, updatedStudents);
        await loadWardenData();
      }
      setMsg(decision === 'approved'
        ? `Approved profile changes for ${profileRequest.full_name}.`
        : `Rejected profile changes for ${profileRequest.full_name}.`);
    } catch (error) {
      setMsg(error.message || 'Could not review this profile request.');
    } finally {
      setReviewingRequestId(null);
    }
  };

  const handleAddStudent = async (e) => {
    e.preventDefault();
    const added = { ...newStudent, hostel_block: hostelBlock, role: 'Student' };
    try {
      const response = await apiFetch(`${apiUrl}/api/warden/add-student`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(added)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) throw new Error(data.detail || 'Could not add this student.');
      setMsg(data.message || `Added ${newStudent.full_name}.`);
      setNewStudent({ user_id: '', full_name: '', wing: '', room: '', department: 'Civil Engineering', year: '1st Year', phone: '', guardian_phone: '' });
      setPage('directory');
      await loadWardenData();
    } catch (error) {
      setMsg(error.message || 'Could not add this student.');
    }
  };

  const handleCreateHostelWing = async (e) => {
    e.preventDefault();
    setMsg(`✅ Maintenance Wing "${newDept.name}" created!`);
    const payload = { ...newDept, hostel_block: hostelBlock, type: 'Hostel' };
    setNewDept({ dept_id: '', name: '', email: '', icon: '🛠️' });

    try {
      await apiFetch(`${apiUrl}/api/departments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      loadWardenData();
    } catch (err) {
      console.error(err);
    }
  };

  const handleUpdateTicketStatus = async (ticketId, status) => {
    const updated = complaints.map((c) =>
      c.ticket_id === ticketId
        ? { ...c, status, staff_remark: wardenRemark || c.staff_remark }
        : c
    );
    setComplaints(updated);
    setCached(cKey, updated);
    setMsg(`✅ Ticket ${ticketId} marked as ${status}!`);
    setWardenRemark('');
    setPage('complaints');

    try {
      const response = await apiFetch(`${apiUrl}/api/hostel/complaints/${encodeURIComponent(ticketId)}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status,
          remark: wardenRemark || 'Updated by Chief Warden Office'
        })
      });
      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        setMsg(errData.detail || 'Could not update complaint status.');
      }
      loadWardenData();
    } catch (err) {
      console.error(err);
    }
  };

  const filteredStudents = students.filter((s) => {
    const q = searchQuery.toLowerCase();
    return (
      (s.full_name || '').toLowerCase().includes(q) ||
      (s.user_id || '').toLowerCase().includes(q) ||
      (s.room || '').toLowerCase().includes(q) ||
      (s.wing || '').toLowerCase().includes(q)
    );
  });

  const filteredRegister = complaints.filter((c) => {
    const wingMatch = regWing === 'All' || (c.wing || '').toLowerCase().includes(regWing.toLowerCase());
    const catMatch = regCategory === 'All' || (c.routed_to || '') === regCategory || (c.category || '') === regCategory;
    return wingMatch && catMatch;
  });

  const handlePrintRegister = () => {
    const win = window.open('', '_blank');
    if (!win) return;
    const rowsHtml = filteredRegister
      .map(
        (c) => `
        <tr>
          <td><strong>${escapeHtml(c.ticket_id)}</strong><br/><small>${escapeHtml(c.created_at || '')}</small></td>
          <td>${escapeHtml(c.wing || '-')} / ${escapeHtml(c.room || '-')}</td>
          <td>${escapeHtml(c.student_name || c.student_id || '-')}</td>
          <td>${escapeHtml(c.student_phone || '-')}</td>
          <td>${escapeHtml(c.routed_to || c.category || '-')}</td>
          <td><strong>${escapeHtml(c.summary)}</strong><br/><small>${escapeHtml(c.description || '')}</small></td>
          <td>${escapeHtml(c.status)}</td>
        </tr>`
      )
      .join('');

    win.document.write(`
      <html>
        <head>
          <title>${escapeHtml(hostelBlock)} - Official Complaint Register</title>
          <style>
            @page { size: A4 landscape; margin: 12mm; }
            body { font-family: Arial, sans-serif; color: #111; }
            h2 { margin: 0 0 4px 0; color: #002970; }
            p { margin: 0 0 12px 0; font-size: 12px; color: #555; }
            table { width: 100%; border-collapse: collapse; font-size: 11px; }
            th, td { border: 1px solid #ccc; padding: 7px 8px; text-align: left; vertical-align: top; }
            th { background: #f1f5f9; color: #002970; }
          </style>
        </head>
        <body>
          <h2>${escapeHtml(hostelBlock)} — Physical Maintenance & Grievance Register</h2>
          <p>Wing Filter: ${escapeHtml(regWing)} | Category Filter: ${escapeHtml(regCategory)} | Total Records: ${filteredRegister.length}</p>
          <table>
            <thead>
              <tr>
                <th>Ticket / Date</th>
                <th>Wing / Room</th>
                <th>Student</th>
                <th>Mobile</th>
                <th>Category</th>
                <th>Complaint / Action</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
          <script>window.onload = () => { window.print(); }</script>
        </body>
      </html>
    `);
    win.document.close();
  };

  const pendingCount = complaints.filter((c) => !['RESOLVED', 'Completed'].includes(c.status)).length;
  const profileRequestCount = profileRequests.length;
  const attendanceRoster = students.filter((student) => attendanceWingFilter === 'All' || student.wing === attendanceWingFilter);
  const attendanceByStudent = new Map(attendanceLogs.map((log) => [String(log.student_id || '').toUpperCase(), log]));
  const attendanceSummary = attendanceRoster.reduce((summary, student) => {
    const record = attendanceByStudent.get(String(student.user_id || '').toUpperCase());
    if (record?.status === 'On Approved Leave') summary.leave += 1;
    else if (record?.status?.startsWith('Present')) summary.present += 1;
    else summary.absent += 1;
    return summary;
  }, { present: 0, leave: 0, absent: 0 });
  const unavailablePages = [
    !showGrievances && ['complaints', 'ticket_detail', 'register'].includes(page),
    !showAttendance && ['biometric_attendance', 'attendance'].includes(page),
    !showAttendanceV2 && page === 'attendance_v2',
    !(showAttendance || showHostelAttendance) && page === 'attendance_workspace',
    !showGateOutpass && page === 'leave_passes',
  ];

  return (
    <div className="ptm-shell-layout">
      <aside className="ptm-sidebar-desktop">
        <button className={`ptm-side-btn ${page === 'home' ? 'active' : ''}`} onClick={() => setPage('home')}>🏠 Warden Home</button>
        <button className={`ptm-side-btn ${page === 'add_student' ? 'active' : ''}`} onClick={() => setPage('add_student')}>➕ Add / Upload Students</button>
        <button className={`ptm-side-btn ${page === 'directory' || page === 'edit_student' ? 'active' : ''}`} onClick={() => setPage('directory')}>🎓 Student Directory ({students.length})</button>
        <button className={`ptm-side-btn ${page === 'profile_requests' ? 'active' : ''}`} onClick={() => setPage('profile_requests')}>🪪 Profile Requests ({profileRequestCount})</button>
        {showGateOutpass && <button className={`ptm-side-btn ${page === 'leave_passes' ? 'active' : ''}`} onClick={() => setPage('leave_passes')}>🪪 Leave Passes</button>}
        {showAttendance && <button className={`ptm-side-btn ${page === 'biometric_attendance' ? 'active' : ''}`} onClick={() => setPage('biometric_attendance')}>🫆 Device Lock & Attendance</button>}
        {(showAttendance || showHostelAttendance) && <button className={`ptm-side-btn ${page === 'attendance_workspace' ? 'active' : ''}`} onClick={() => setPage('attendance_workspace')}>📅 Hostel Attendance</button>}
        {showAttendance && <button className={`ptm-side-btn ${page === 'attendance' ? 'active' : ''}`} onClick={() => setPage('attendance')}>🗂️ Scheduled Night Attendance (legacy)</button>}
        {showAttendanceV2 && <button className={`ptm-side-btn ${page === 'attendance_v2' ? 'active' : ''}`} onClick={() => setPage('attendance_v2')}>🗂️ Live Wing Roll Call (legacy)</button>}
        <button className={`ptm-side-btn ${page === 'wings' ? 'active' : ''}`} onClick={() => setPage('wings')}>🛠️ Hostel Maintenance Wings</button>
        {showGrievances && <button className={`ptm-side-btn ${page === 'complaints' || page === 'ticket_detail' ? 'active' : ''}`} onClick={() => setPage('complaints')}>💬 Hostel Complaints ({complaints.length})</button>}
        {showGrievances && <button className={`ptm-side-btn ${page === 'register' ? 'active' : ''}`} onClick={() => setPage('register')}>📋 Complaint Register</button>}
      </aside>

      <div className="ptm-page-wrap pb-28">
        {msg && <div className="ptm-toast" onClick={() => setMsg(null)}>{msg}</div>}

        {dataLoading ? (
          <ListRowSkeleton count={5} />
        ) : (
          <>
            {unavailablePages.some(Boolean) && (
              <div className="ptm-card" role="status">
                <div className="ptm-section-title">This service is not enabled for your college.</div>
                <div className="ptm-list-sub">Contact your college administrator if you need access.</div>
              </div>
            )}
            {showGateOutpass && page === 'leave_passes' && (
              <WardenLeavePassPanel
                apiUrl={apiUrl}
                user={safeUser}
                leavePasses={leavePasses}
                attendanceLogs={attendanceLogs}
                onLeavePassesChange={(next) => updateLeavePasses(next, true)}
                onAttendanceLogsChange={(next) => updateAttendanceLogs(next, true)}
              />
            )}
            {showAttendance && page === 'biometric_attendance' && (
              <div>
                <div className="ptm-drill-header"><h1 className="ptm-page-title">Device Lock & Attendance · {hostelBlock}</h1></div>
                <div className="ptm-card">
                  <div className="ptm-section-title">Today's live attendance summary</div>
                  <label className="ptm-label">Filter by wing
                    <select className="ptm-input" value={attendanceWingFilter} onChange={(event) => setAttendanceWingFilter(event.target.value)}>
                      <option value="All">All wings</option>
                      {hostelWings.map((wing) => <option key={wing} value={wing}>{wing}</option>)}
                    </select>
                  </label>
                  <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-[var(--vidyut-border)] rounded-[var(--radius-md)] border border-[var(--vidyut-border)] bg-[var(--vidyut-subtle)]">
                    <div className="p-3">
                      <div className="ptm-list-sub">Present</div>
                      <div className="ptm-list-title tabular-nums mt-0.5">{attendanceSummary.present}</div>
                    </div>
                    <div className="p-3">
                      <div className="ptm-list-sub">On Approved Leave</div>
                      <div className="ptm-list-title tabular-nums mt-0.5">{attendanceSummary.leave}</div>
                    </div>
                    <div className="p-3">
                      <div className="ptm-list-sub">Absent / Not marked</div>
                      <div className="ptm-list-title tabular-nums mt-0.5">{attendanceSummary.absent}</div>
                    </div>
                  </div>
                  <p className="ptm-list-sub mt-2.5">Refreshes every 30 seconds while open.</p>
                </div>
              </div>
            )}
            {showAttendance && page === 'attendance' && <WardenAttendancePanel apiUrl={apiUrl} user={safeUser} />}
            {showAttendanceV2 && page === 'attendance_v2' && <WardenAttendanceV2 apiUrl={apiUrl} modules={modules} user={safeUser} />}
            {(showAttendance || showHostelAttendance) && page === 'attendance_workspace' && (
              <WardenAttendanceWorkspace apiUrl={apiUrl} user={safeUser} modules={modules} />
            )}

            {page === 'home' && (
              <div>
                <div className="ptm-mini-grid">
                  <div className="ptm-mini-card" onClick={() => setPage('directory')}>
                    <div className="ptm-row-between">
                      <span className="text-[11.5px] font-bold text-[var(--vidyut-muted)]">{hostelBlock} Residents</span>
                      <span>🎓</span>
                    </div>
                    <div className="mt-1 text-[22px] font-extrabold tabular-nums text-[var(--vidyut-accent-text)]">{students.length} Students</div>
                    <button className="ptm-mini-btn">Manage Directory →</button>
                  </div>

                  {showGrievances && (
                    <>
                      <div className="ptm-mini-card" onClick={() => setPage('complaints')}>
                        <div className="ptm-row-between">
                          <span className="text-[11.5px] font-bold text-[var(--vidyut-muted)]">Active Grievances</span>
                          <span>🛠️</span>
                        </div>
                        <div className="mt-1 text-[22px] font-extrabold tabular-nums text-[var(--status-warn-text)]">{pendingCount} Open</div>
                        <button className="ptm-mini-btn tabular-nums">View All ({complaints.length}) →</button>
                      </div>

                      <div className="ptm-mini-card" onClick={() => setPage('register')}>
                        <div className="ptm-row-between">
                          <span className="text-[11.5px] font-bold text-[var(--vidyut-muted)]">Physical Audit PDF</span>
                          <span>📋</span>
                        </div>
                        <div className="mt-1 text-[20px] font-extrabold text-[var(--vidyut-ink)]">Print Register</div>
                        <button className="ptm-mini-btn">Export Landscape PDF →</button>
                      </div>
                    </>
                  )}
                  <div className="ptm-mini-card" onClick={() => setPage('profile_requests')}>
                    <div className="ptm-row-between">
                      <span className="text-[11.5px] font-bold text-[var(--vidyut-muted)]">Profile Changes</span>
                      <span>🪪</span>
                    </div>
                    <div className={`mt-1 text-[22px] font-extrabold tabular-nums ${profileRequestCount ? 'text-[var(--status-warn-text)]' : 'text-[var(--vidyut-accent-text)]'}`}>{profileRequestCount} Pending</div>
                    <button className="ptm-mini-btn">Review student requests →</button>
                  </div>
                </div>

                <div className="ptm-card">
                  <div className="ptm-section-title">{hostelBlock} Chief Warden Controls</div>
                  <div className="ptm-icon-grid">
                    <button className="ptm-icon-tile" onClick={() => setPage('directory')}>
                      <div className="ptm-icon-circle">🎓</div>
                      <span className="ptm-icon-label">Student Directory</span>
                    </button>
                    {showGrievances && (
                      <>
                        <button className="ptm-icon-tile" onClick={() => setPage('complaints')}>
                          <div className="ptm-icon-circle">💬</div>
                          <span className="ptm-icon-label">Hostel Complaints</span>
                        </button>
                        <button className="ptm-icon-tile" onClick={() => setPage('register')}>
                          <div className="ptm-icon-circle">📋</div>
                          <span className="ptm-icon-label">Complaint Register</span>
                        </button>
                      </>
                    )}
                    <button className="ptm-icon-tile" onClick={() => setPage('wings')}>
                      <div className="ptm-icon-circle">🛠️</div>
                      <span className="ptm-icon-label">Maintenance Wings</span>
                    </button>
                    <button className="ptm-icon-tile" onClick={() => setPage('profile_requests')}>
                      <div className="ptm-icon-circle">
                        🪪
                        {profileRequestCount > 0 && <span className="ptm-tile-badge">{profileRequestCount}</span>}
                      </div>
                      <span className="ptm-icon-label">Profile Requests</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {page === 'profile_requests' && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">Student Profile Requests</h1>
                  <p className="ptm-page-sub">{hostelBlock} · {profileRequestCount} awaiting review</p>
                </div>
                <div className="ptm-card">
                  {profileRequestCount === 0 ? (
                    <div className="ptm-list-sub">No profile change requests are waiting for review.</div>
                  ) : (
                    <div className="ptm-list">
                      {profileRequests.map((item) => {
                        const fieldLabels = { hostel_block: 'Hostel', room: 'Room', wing: 'Wing', phone: 'Mobile' };
                        const currentValues = { hostel_block: item.hostel_block, room: item.current_room, wing: item.current_wing, phone: item.current_phone };
                        return (
                          <article className="ptm-profile-request" key={item.request_id}>
                            <div className="ptm-list-title">{item.full_name} ({item.student_id})</div>
                            <div className="ptm-list-sub">{item.hostel_block} · Requested {new Date(item.created_at).toLocaleString()}</div>
                            <div className="ptm-profile-request-changes">
                              {Object.entries(item.requested_changes || {}).map(([field, value]) => (
                                <div className="ptm-profile-request-change" key={field}>
                                  <span>{fieldLabels[field] || field}</span>
                                  <span>{currentValues[field] || 'Not set'} → <strong>{value}</strong></span>
                                </div>
                              ))}
                            </div>
                            <div className="ptm-profile-request-actions">
                              <button type="button" className="ptm-btn-primary" onClick={() => handleReviewProfileRequest(item, 'approved')} disabled={reviewingRequestId === item.request_id}>
                                {reviewingRequestId === item.request_id ? 'Saving…' : 'Approve changes'}
                              </button>
                              <button type="button" className="ptm-btn-danger" onClick={() => handleReviewProfileRequest(item, 'rejected')} disabled={reviewingRequestId === item.request_id}>
                                Reject
                              </button>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}

            {page === 'directory' && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">{hostelBlock} Student Directory</h1>
                  <p className="ptm-page-sub">Select Edit to update room, wing, or hostel assignment.</p>
                </div>

                <div className="ptm-card">
                  <input
                    type="text"
                    className="ptm-input mb-3.5 rounded-full"
                    placeholder="🔍 Search by Roll No, Name, or Room..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />

                  {filteredStudents.length === 0 ? (
                    <div className="ptm-list-sub p-5 text-center">No matching students found.</div>
                  ) : (
                    <div className="ptm-list">
                      {filteredStudents.map((st) => (
                        <div key={st.user_id} className="ptm-list-row">
                          <div className="ptm-avatar-pastel bg-[var(--status-info-bg)] text-[var(--status-info-text)]">
                            {(st.full_name || 'ST').slice(0, 2).toUpperCase()}
                          </div>
                          <div className="ptm-list-main">
                            <div className="ptm-list-title tabular-nums">{st.full_name} ({st.user_id})</div>
                            <div className="ptm-list-sub tabular-nums">
                              🚪 {st.wing || 'Wing'} • Room {st.room || '-'} • {st.year || '1st Year'} • {st.department || 'Department not set'} • 📞 {st.phone || 'N/A'}
                            </div>
                            <div className="ptm-list-sub">
                              {st.biometric_status === 'Locked' || st.has_device_bound
                                ? 'Device token enrolled'
                                : `Status: ${st.biometric_status || 'Unenrolled'}`}
                            </div>
                          </div>
                          <div className="flex flex-wrap gap-2 justify-end max-w-full">
                            <button
                              type="button"
                              className="ptm-btn-secondary !w-auto px-3.5 py-[7px] text-xs"
                              onClick={() => handleResetStudentDevice(st)}
                              disabled={resettingDeviceUserId === st.user_id}
                            >
                              {resettingDeviceUserId === st.user_id ? 'Resetting…' : 'Reset Device Binding'}
                            </button>
                            <button type="button" className="ptm-btn-secondary !w-auto px-3.5 py-[7px] text-xs" onClick={() => handleOpenEditStudent(st)}>Edit</button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {page === 'edit_student' && editingStudent && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('directory')}>←</button>
                  <h1 className="ptm-page-title">Edit / Transfer Resident</h1>
                  <p className="ptm-page-sub">{editingStudent.full_name} ({editingStudent.user_id})</p>
                </div>
                <div className="ptm-card">
                  <form onSubmit={handleSaveStudentEdit} className="ptm-form-stack">
                    <div>
                      <label className="ptm-label">Hostel
                        <select
                          className="ptm-input"
                          value={editForm.hostel_block}
                          onChange={(e) => setEditForm((current) => ({ ...current, hostel_block: e.target.value, wing: '', room: '' }))}
                          required
                        >
                          {editHostelOptions.map((item) => <option key={item.hostel_id} value={item.name}>{item.name}</option>)}
                          <option value="Day Scholar">Day Scholar</option>
                        </select>
                      </label>
                    </div>
                    {editForm.hostel_block !== 'Day Scholar' && <div>
                      <label className="ptm-label">Hostel Wing</label>
                      <select
                        className="ptm-input"
                        value={editForm.wing}
                        onChange={(e) => setEditForm({ ...editForm, wing: e.target.value })}
                        required
                      >
                        <option value="">Choose a wing</option>
                        {editHostelWings.map((wing) => <option key={wing} value={wing}>{wing}</option>)}
                      </select>
                    </div>
                    }
                    {editForm.hostel_block !== 'Day Scholar' && <div>
                      <label className="ptm-label">Room Number</label>
                      <input
                        type="text"
                        className="ptm-input"
                        value={editForm.room}
                        onChange={(e) => setEditForm({ ...editForm, room: e.target.value })}
                        required
                      />
                    </div>
                    }
                    <div>
                      <label className="ptm-label">Mobile Number</label>
                      <input
                        type="text"
                        className="ptm-input"
                        value={editForm.phone}
                        onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })}
                      />
                    </div>
                    <div>
                      <label className="ptm-label">Parent / guardian number (managed by Warden)</label>
                      <input
                        type="tel"
                        className="ptm-input"
                        value={editForm.guardian_phone}
                        onChange={(e) => setEditForm((current) => ({ ...current, guardian_phone: e.target.value }))}
                        placeholder="+91 98765 43210"
                      />
                    </div>
                    <button type="submit" className="ptm-btn-primary">💾 Save Changes & Route Student</button>
                  </form>
                </div>
              </div>
            )}

            {page === 'add_student' && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">Add Resident to {hostelBlock}</h1>
                </div>
                <div className="ptm-card">
                  <form onSubmit={handleAddStudent} className="ptm-form-stack">
                    <input type="text" className="ptm-input" placeholder="College student ID" value={newStudent.user_id} onChange={(e) => setNewStudent({ ...newStudent, user_id: e.target.value.toUpperCase() })} required />
                    <input type="text" className="ptm-input" placeholder="Student Full Name" value={newStudent.full_name} onChange={(e) => setNewStudent({ ...newStudent, full_name: e.target.value })} required />
                    <select className="ptm-input" value={newStudent.wing} onChange={(e) => setNewStudent({ ...newStudent, wing: e.target.value })} required>
                      <option value="">Choose a wing</option>
                      {hostelWings.map((wing) => <option key={wing} value={wing}>{wing}</option>)}
                    </select>
                    <input type="text" className="ptm-input" placeholder="Room Number (e.g. D-315)" value={newStudent.room} onChange={(e) => setNewStudent({ ...newStudent, room: e.target.value })} required />
                    <input type="text" className="ptm-input" placeholder="Mobile Number" value={newStudent.phone} onChange={(e) => setNewStudent({ ...newStudent, phone: e.target.value })} />
                    <input type="tel" className="ptm-input" placeholder="Parent / guardian number (optional)" value={newStudent.guardian_phone} onChange={(e) => setNewStudent({ ...newStudent, guardian_phone: e.target.value })} />
                    <button type="submit" className="ptm-btn-primary">+ Add Resident</button>
                  </form>
                </div>
              </div>
            )}

            {page === 'wings' && (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title">{hostelBlock} Maintenance Wings</h1>
                </div>
                <div className="ptm-card">
                  <form onSubmit={handleCreateHostelWing} className="ptm-form-stack">
                    <input type="text" className="ptm-input" placeholder="Wing Code (e.g. MESS_GAJJAR)" value={newDept.dept_id} onChange={(e) => setNewDept({ ...newDept, dept_id: e.target.value.toUpperCase() })} required />
                    <input type="text" className="ptm-input" placeholder="Wing Title (e.g. Gajjar Mess & Water Committee)" value={newDept.name} onChange={(e) => setNewDept({ ...newDept, name: e.target.value })} required />
                    <input type="email" className="ptm-input" placeholder="Supervisor Email" value={newDept.email} onChange={(e) => setNewDept({ ...newDept, email: e.target.value })} />
                    <button type="submit" className="ptm-btn-primary">+ Add Hostel Wing</button>
                  </form>
                </div>
                <div className="ptm-card">
                  <div className="ptm-section-title">Active Maintenance Departments</div>
                  <div className="ptm-list">
                    {departments.map((d) => (
                      <div key={d.id} className="ptm-list-row">
                        <div className="ptm-avatar-pastel">{d.icon || '🛠️'}</div>
                        <div className="ptm-list-main">
                          <div className="ptm-list-title">{d.title}</div>
                          <div className="ptm-list-sub">ID: {d.id} • Scope: {d.type || 'Hostel'}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {showGrievances && page === 'complaints' && (() => {
              const availableWings = Array.from(new Set([
                ...hostelWings,
                ...complaints.map((c) => c.wing).filter(Boolean),
              ]));
              const visibleComplaints = complaints.filter((c) => {
                const wingOk = complaintWingFilter === 'All'
                  || String(c.wing || '').trim().toLowerCase() === complaintWingFilter.trim().toLowerCase();
                const statusUpper = String(c.status || 'SUBMITTED').trim().toUpperCase();
                const normalizedStatus = statusUpper === 'COMPLETED' ? 'RESOLVED'
                  : (statusUpper === 'IN PROGRESS' || statusUpper === 'AWAITING CONFIRMATION') ? 'IN_PROGRESS'
                  : (statusUpper === 'PENDING' || statusUpper === 'REOPENED') ? 'SUBMITTED'
                  : statusUpper;
                const statusOk = complaintStatusFilter === 'All' || normalizedStatus === complaintStatusFilter;
                return wingOk && statusOk;
              });
              return (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
                  <h1 className="ptm-page-title tabular-nums">{hostelBlock} Grievances ({visibleComplaints.length})</h1>
                </div>
                <div className="ptm-card mb-3">
                  <div className="ptm-grid-2">
                    <div>
                      <label className="ptm-label">Filter by Wing</label>
                      <select
                        className="ptm-input"
                        value={complaintWingFilter}
                        onChange={(e) => setComplaintWingFilter(e.target.value)}
                      >
                        <option value="All">All Wings</option>
                        {availableWings.map((w) => (
                          <option key={w} value={w}>{w}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="ptm-label">Status</label>
                      <select
                        className="ptm-input"
                        value={complaintStatusFilter}
                        onChange={(e) => setComplaintStatusFilter(e.target.value)}
                      >
                        <option value="All">All Statuses</option>
                        <option value="SUBMITTED">SUBMITTED</option>
                        <option value="IN_PROGRESS">IN_PROGRESS</option>
                        <option value="RESOLVED">RESOLVED</option>
                      </select>
                    </div>
                  </div>
                </div>
                <div className="ptm-card">
                  {visibleComplaints.length === 0 ? (
                    <div className="ptm-list-sub">No complaints found for {hostelBlock}.</div>
                  ) : (
                    <div className="ptm-list">
                      {visibleComplaints.map((c) => {
                        const isDone = ['RESOLVED', 'Completed'].includes(c.status);
                        const isWorking = ['IN_PROGRESS', 'In Progress', 'Awaiting Confirmation'].includes(c.status);
                        return (
                        <div key={c.ticket_id} className="ptm-list-row" onClick={() => { setSelectedTicket(c); setPage('ticket_detail'); }}>
                          <div className="ptm-avatar-pastel">🛠️</div>
                          <div className="ptm-list-main">
                            <div className="ptm-list-title">{c.summary}</div>
                            <div className="ptm-list-sub tabular-nums">
                              {c.ticket_id} • {c.wing || 'Wing N/A'} Room {c.room} • {c.student_name || c.student_id}
                            </div>
                            <span className="ptm-tag-pill tabular-nums">{c.routed_to} • {c.created_at}</span>
                          </div>
                          {isDone ? (
                            <StatusPill tone="success">{c.status} ›</StatusPill>
                          ) : isWorking ? (
                            <span className="ptm-status-badge bg-[var(--status-info-bg)] text-[var(--status-info-text)] border border-[var(--status-info-border)]">
                              {c.status} ›
                            </span>
                          ) : (
                            <StatusPill tone="warning">{c.status} ›</StatusPill>
                          )}
                        </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
              );
            })()}

            {showGrievances && page === 'ticket_detail' && selectedTicket && (() => {
              const currentStatus = String(selectedTicket.status || 'SUBMITTED').toUpperCase();
              const isResolvedTicket = currentStatus === 'RESOLVED' || currentStatus === 'COMPLETED';
              const isInProgressTicket = currentStatus === 'IN_PROGRESS' || currentStatus === 'IN PROGRESS' || currentStatus === 'AWAITING CONFIRMATION';
              return (
              <div>
                <div className="ptm-drill-header">
                  <button className="ptm-back-btn" onClick={() => setPage('complaints')}>←</button>
                  <span className="ptm-tag-pill tabular-nums">{selectedTicket.ticket_id} • {selectedTicket.wing} Room {selectedTicket.room}</span>
                  <h1 className="ptm-page-title">{selectedTicket.summary}</h1>
                </div>
                <div className="ptm-card">
                  <p className="mb-3">{selectedTicket.description}</p>
                  <div className="ptm-list-sub mb-2">
                    <strong>Status:</strong> {selectedTicket.status}
                  </div>
                  <div className="ptm-list-sub mb-3.5 tabular-nums">
                    <strong>Student:</strong> {selectedTicket.student_name || selectedTicket.student_id} • 📞 {selectedTicket.student_phone || 'N/A'}
                  </div>
                  {!isResolvedTicket && (
                    <>
                      <textarea
                        rows="2"
                        className="ptm-input mb-3"
                        placeholder="Add Warden / Maintenance Supervisor action remark..."
                        value={wardenRemark}
                        onChange={(e) => setWardenRemark(e.target.value)}
                      />
                      <div className="ptm-grid-2">
                        {!isInProgressTicket && (
                          <button className="ptm-btn-secondary" onClick={() => handleUpdateTicketStatus(selectedTicket.ticket_id, 'IN_PROGRESS')}>
                            🔧 Mark In Progress
                          </button>
                        )}
                        <button className="ptm-btn-primary" onClick={() => handleUpdateTicketStatus(selectedTicket.ticket_id, 'RESOLVED')}>
                          ✅ Mark Resolved
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </div>
              );
            })()}

            {showGrievances && page === 'register' && (
              <div>
                <div className="ptm-drill-header">
                  <span className="ptm-tag-pill">{hostelBlock} • PHYSICAL REGISTER</span>
                  <h1 className="ptm-page-title">Hostel Complaint Register</h1>
                  <p className="ptm-page-sub">Filter by wing and category to export a landscape PDF.</p>
                </div>

                <div className="ptm-card">
                  <div className="ptm-grid-2 mb-3.5">
                    <div>
                      <label className="ptm-label">Wing</label>
                      <select className="ptm-input" value={regWing} onChange={(e) => setRegWing(e.target.value)}>
                        <option value="All">All Wings</option>
                        {hostelWings.map((w) => (
                          <option key={w} value={w}>{w}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="ptm-label">Category</label>
                      <select className="ptm-input" value={regCategory} onChange={(e) => setRegCategory(e.target.value)}>
                        <option value="All">All Categories</option>
                        {departments.map((d) => (
                          <option key={d.id} value={d.title}>{d.title}</option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <button className="ptm-btn-primary tabular-nums" onClick={handlePrintRegister}>
                    📥 Download Register PDF ({filteredRegister.length})
                  </button>
                </div>

                <div className="ptm-card overflow-x-auto">
                  <table className="w-full border-collapse text-[12.5px]">
                    <thead>
                      <tr className="border-b-2 border-[var(--vidyut-border)] text-left">
                        <th className="px-2 py-2.5">Ticket / Date</th>
                        <th className="px-2 py-2.5">Wing / Room</th>
                        <th className="px-2 py-2.5">Student</th>
                        <th className="px-2 py-2.5">Mobile</th>
                        <th className="px-2 py-2.5">Category</th>
                        <th className="px-2 py-2.5">Complaint / Action</th>
                        <th className="px-2 py-2.5">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredRegister.map((c) => (
                        <tr key={c.ticket_id} className="border-b border-[var(--vidyut-border)]">
                          <td className="px-2 py-2.5 tabular-nums"><strong>{c.ticket_id}</strong><br/><span className="text-[11px] text-[var(--vidyut-muted)]">{c.created_at}</span></td>
                          <td className="px-2 py-2.5 tabular-nums">{c.wing}<br/>{c.room}</td>
                          <td className="px-2 py-2.5">{c.student_name || c.student_id}</td>
                          <td className="px-2 py-2.5 tabular-nums">{c.student_phone || '-'}</td>
                          <td className="px-2 py-2.5">{c.routed_to || c.category}</td>
                          <td className="px-2 py-2.5"><strong>{c.summary}</strong><br/>{c.description}</td>
                          <td className="px-2 py-2.5">{c.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <nav className="ptm-bottom-nav">
        <button className={`ptm-bnav-btn ${page === 'home' ? 'active' : ''}`} onClick={() => setPage('home')}><span>🏠</span><span>Home</span></button>
        <button className={`ptm-bnav-btn ${page === 'directory' ? 'active' : ''}`} onClick={() => setPage('directory')}><span>🎓</span><span>Directory</span></button>
        {showGrievances && <button className={`ptm-bnav-btn ${page === 'complaints' ? 'active' : ''}`} onClick={() => setPage('complaints')}><span>💬</span><span>Tickets</span></button>}
        {showAttendance && <button className={`ptm-bnav-btn ${page === 'biometric_attendance' ? 'active' : ''}`} onClick={() => setPage('biometric_attendance')}><span>🫆</span><span>Device Lock</span></button>}
        {showAttendanceV2 && <button className={`ptm-bnav-btn ${page === 'attendance_v2' ? 'active' : ''}`} onClick={() => setPage('attendance_v2')}><span>📅</span><span>Live Roll Call</span></button>}
        {showGateOutpass && <button className={`ptm-bnav-btn ${page === 'leave_passes' ? 'active' : ''}`} onClick={() => setPage('leave_passes')}><span>🪪</span><span>Leave Pass</span></button>}
        {showGrievances && <button className={`ptm-bnav-btn ${page === 'register' ? 'active' : ''}`} onClick={() => setPage('register')}><span>📋</span><span>Register</span></button>}
      </nav>
    </div>
  );
}