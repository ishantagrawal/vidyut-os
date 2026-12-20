import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../api';
import { getCached, setCached } from '../../cache';

export default function useDeanPortalData({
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
}) {
  const [dataLoading, setDataLoading] = useState(false);

  // Instant Persistent Cache Initialization
  const [clubs, setClubs] = useState(() => getCached('dean_clubs') || []);
  const [events, setEvents] = useState(() => getCached('dean_events') || []);
  const [notices, setNotices] = useState(() => getCached('dean_notices') || []);
  const [departments, setDepartments] = useState(() => getCached('dean_depts') || []);
  const [complaints, setComplaints] = useState(() => getCached('dean_complaints') || []);
  const [students, setStudents] = useState(() => getCached('dean_all_students') || []);
  const [studentsCount, setStudentsCount] = useState(() => getCached('dean_student_count') || 0);
  const [attendanceToday, setAttendanceToday] = useState(null);
  const [hostels, setHostels] = useState([]);
  const [gateSecurityStaff, setGateSecurityStaff] = useState([]);

  // Forms for Creating Clubs, Central Wings & Updating Wardens
  const [hostelForm, setHostelForm] = useState({ name: '', wings: 'Wing A, Wing B, Wing C, Wing D' });
  const [clubForm, setClubForm] = useState({
    club_id: '',
    name: '',
    email: '',
    faculty_advisor: '',
    head_coordinator: '',
    mission: ''
  });
  const [deptForm, setDeptForm] = useState({
    dept_id: '',
    name: '',
    email: '',
    icon: '⚡'
  });
  const [wardenForm, setWardenForm] = useState({
    user_id: '',
    hostel_id: '',
    hostel_block: '',
    email: '',
    phone: ''
  });
  const [gateSecurityForm, setGateSecurityForm] = useState({
    user_id: '',
    full_name: '',
    email: '',
    phone: ''
  });

  // Background SWR Data Loader (Zero Spinner if Cache Exists)
  const loadDeanData = useCallback(async () => {
    const hasCache = Boolean(getCached('dean_clubs') || getCached('dean_events'));
    if (!hasCache) {
      setDataLoading(true);
    }

    try {
      const [res, hostelRes, gateSecurityRes] = await Promise.all([
        apiFetch(`${apiUrl}/api/portal/bootstrap?role=Dean&user_id=DEAN&hostel_block=All`),
        apiFetch(`${apiUrl}/api/dean/hostels`),
        apiFetch(`${apiUrl}/api/dean/gate-security`)
      ]);
      if (hostelRes.ok) setHostels(await hostelRes.json());
      if (gateSecurityRes.ok) setGateSecurityStaff(await gateSecurityRes.json());
      if (res.ok) {
        const d = await res.json();
        setClubs(d.clubs || []);
        setCached('dean_clubs', d.clubs || []);
        setCached('clubs', d.clubs || []);

        setEvents(d.events || []);
        setCached('dean_events', d.events || []);
        setCached('events', d.events || []);

        setNotices(d.notices || []);
        setCached('dean_notices', d.notices || []);

        setDepartments(d.departments || []);
        setCached('dean_depts', d.departments || []);

        setComplaints(d.complaints || []);
        setCached('dean_complaints', d.complaints || []);

        const stArr = d.students || [];
        setStudents(stArr);
        setStudentsCount(stArr.length);
        setCached('dean_all_students', stArr);
        setCached('dean_student_count', stArr.length);
      }
      const attendanceScopes = [
        ...(modules.class_attendance ? ['CLASS'] : []),
        ...(modules.hostel_attendance ? ['HOSTEL'] : [])
      ];
      if (attendanceScopes.length) {
        try {
          const now = new Date();
          const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
          const reportsByScope = await Promise.all(attendanceScopes.map(async (scope) => {
            const response = await apiFetch(`${apiUrl}/api/attendance-v2/reports/sessions?scope=${scope}&date=${encodeURIComponent(today)}`);
            if (!response.ok) throw new Error(`Attendance summary request failed (${response.status}).`);
            return response.json();
          }));
          const totals = reportsByScope.flat().reduce((summary, report) => ({
            present: summary.present + Number(report.present || 0),
            total: summary.total + Number(report.total || 0)
          }), { present: 0, total: 0 });
          setAttendanceToday(totals.total ? `${Math.round((totals.present / totals.total) * 100)}%` : null);
        } catch (attendanceError) {
          console.error('Dean attendance summary sync error:', attendanceError);
          setAttendanceToday(null);
        }
      } else {
        setAttendanceToday(null);
      }
    } catch (e) {
      console.error('Dean background sync error:', e);
    } finally {
      setDataLoading(false);
    }
  }, [apiUrl, modules.class_attendance, modules.hostel_attendance]);

  useEffect(() => {
    loadDeanData();
  }, [loadDeanData]);

  // 1. Optimistic Event Approval / Disapproval (0ms UI Response)
  const handleApproveEvent = async (eventId, action) => {
    const updated = events.map((ev) =>
      ev.event_id === eventId ? { ...ev, status: action } : ev
    );
    setEvents(updated);
    setCached('dean_events', updated);
    setCached('events', updated);
    if (selectedEvent && selectedEvent.event_id === eventId) {
      setSelectedEvent({ ...selectedEvent, status: action });
    }
    setMsg(`✅ Event Proposal marked as ${action}!`);
    setPage(previousPage || 'event_approvals');

    try {
      await apiFetch(
        `${apiUrl}/api/unicore/events/approve?event_id=${encodeURIComponent(eventId)}&action=${encodeURIComponent(action)}`,
        { method: 'POST' }
      );
      loadDeanData();
    } catch (err) {
      setMsg('❌ Network error syncing event approval.');
      loadDeanData();
    }
  };

  // 2. Optimistic Event Deletion (0ms UI Response)
  const handleDeleteEvent = async (eventId, e) => {
    if (e) e.stopPropagation();
    if (!window.confirm('Are you sure you want to permanently delete this event from the portal?')) return;

    const updated = events.filter((ev) => ev.event_id !== eventId);
    setEvents(updated);
    setCached('dean_events', updated);
    setCached('events', updated);
    setMsg('🗑️ Event permanently deleted!');
    if (page === 'event_detail') {
      setPage(previousPage || 'home');
    }

    try {
      await apiFetch(`${apiUrl}/api/unicore/events/delete?event_id=${encodeURIComponent(eventId)}`, {
        method: 'POST'
      });
      loadDeanData();
    } catch (err) {
      setMsg('❌ Error syncing event deletion.');
      loadDeanData();
    }
  };

  // 3. Optimistic Notice Approval / Disapproval (0ms UI Response)
  const handleApproveNotice = async (noticeId, action) => {
    const updated = notices.map((n) =>
      n.notice_id === noticeId ? { ...n, status: action } : n
    );
    setNotices(updated);
    setCached('dean_notices', updated);
    setCached('notices', updated);
    if (selectedNotice && selectedNotice.notice_id === noticeId) {
      setSelectedNotice({ ...selectedNotice, status: action });
    }
    setMsg(`✅ Notice marked as ${action}!`);
    if (page === 'notice_detail') {
      setPage('notice_approvals');
    }

    try {
      await apiFetch(
        `${apiUrl}/api/notices/approve?notice_id=${encodeURIComponent(noticeId)}&action=${encodeURIComponent(action)}`,
        { method: 'POST' }
      );
      loadDeanData();
    } catch (err) {
      setMsg('❌ Error syncing notice status.');
      loadDeanData();
    }
  };

  // 4. Optimistic Notice Deletion
  const handleDeleteNotice = async (noticeId, e) => {
    if (e) e.stopPropagation();
    if (!window.confirm('Permanently delete this notice from the Campus Notice Board?')) return;

    const updated = notices.filter((n) => n.notice_id !== noticeId);
    setNotices(updated);
    setCached('dean_notices', updated);
    setCached('notices', updated);
    setMsg('🗑️ Notice deleted!');
    if (page === 'notice_detail') {
      setPage('notice_approvals');
    }

    try {
      await apiFetch(`${apiUrl}/api/notices/delete?notice_id=${encodeURIComponent(noticeId)}`, {
        method: 'POST'
      });
      loadDeanData();
    } catch (err) {
      console.error(err);
      loadDeanData();
    }
  };

  // 5. Optimistic Club Creation
  const handleCreateClub = async (e) => {
    e.preventDefault();
    const newClubObj = {
      club_id: clubForm.club_id.trim().toUpperCase(),
      name: clubForm.name.trim(),
      email: clubForm.email.trim(),
      faculty_advisor: clubForm.faculty_advisor.trim() || 'Assigned by Dean SW Office',
      head_coordinator: clubForm.head_coordinator.trim() || 'Student Convener',
      mission: clubForm.mission.trim() || `Official Student Activity Center chapter at ${tenantName}`,
      members: [],
      gallery: []
    };

    const updated = [...clubs, newClubObj];
    setClubs(updated);
    setCached('dean_clubs', updated);
    setCached('clubs', updated);
    setMsg(`✅ Club "${newClubObj.name}" created. Set its password under Staff account access.`);
    setClubForm({ club_id: '', name: '', email: '', faculty_advisor: '', head_coordinator: '', mission: '' });
    setPage('clubs_list');

    try {
      await apiFetch(`${apiUrl}/api/dean/create-club`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newClubObj)
      });
      loadDeanData();
    } catch (err) {
      setMsg('❌ Error syncing new club.');
      loadDeanData();
    }
  };

  // 6. Optimistic Central Maintenance Department Creation
  const handleCreateCentralDept = async (e) => {
    e.preventDefault();
    const newD = {
      id: deptForm.dept_id.trim().toUpperCase(),
      name: deptForm.name.trim(),
      title: deptForm.name.trim(),
      email: deptForm.email ? deptForm.email.trim() : '',
      icon: deptForm.icon || '⚡',
      type: 'Central',
      hostel_block: 'All'
    };

    const updated = [...departments, newD];
    setDepartments(updated);
    setCached('dean_depts', updated);
    setMsg(`✅ Central Maintenance Wing "${newD.title}" added!`);
    setDeptForm({ dept_id: '', name: '', email: '', icon: '⚡' });

    try {
      await apiFetch(`${apiUrl}/api/departments/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dept_id: newD.id,
          name: newD.name,
          dept_type: 'Central',
          hostel_block: 'All',
          icon: newD.icon,
          email: newD.email
        })
      });
      loadDeanData();
    } catch (err) {
      console.error(err);
      loadDeanData();
    }
  };

  // 7. Update Hostel Warden Contact / Assignment
  const handleUpdateWarden = async (e) => {
    e.preventDefault();
    if (!wardenForm.hostel_block) return;
    try {
      const res = await apiFetch(`${apiUrl}/api/dean/create-warden`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(wardenForm)
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.detail || 'Could not save this warden.');
      setMsg(`Warden account saved for ${wardenForm.hostel_block}.`);
      loadDeanData();
    } catch (err) {
      setMsg(err.message || 'Could not save this warden.');
    }
  };

  const handleSaveGateSecurity = async (e) => {
    e.preventDefault();
    try {
      const res = await apiFetch(`${apiUrl}/api/dean/gate-security`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(gateSecurityForm)
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.detail || 'Could not save this security account.');
      setMsg(data.message);
      setGateSecurityForm({ user_id: '', full_name: '', email: '', phone: '' });
      loadDeanData();
    } catch (error) {
      setMsg(error.message || 'Could not save this security account.');
    }
  };

  const handleSaveHostel = async (e) => {
    e.preventDefault();
    const wings = hostelForm.wings.split(',').map((wing) => wing.trim()).filter(Boolean);
    try {
      const res = await apiFetch(`${apiUrl}/api/dean/hostels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: hostelForm.name, wings })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.detail || 'Could not save this hostel.');
      setMsg(`Hostel configuration saved for ${data.name}.`);
      setHostelForm({ name: '', wings: 'Wing A, Wing B, Wing C, Wing D' });
      loadDeanData();
    } catch (err) {
      setMsg(err.message || 'Could not save this hostel.');
    }
  };

  // Automated Time-Slot & Venue Clash Detector
  const checkTimeClash = (candidate) => {
    if (!candidate) return { clash: false, text: '' };
    const overlapping = events.filter(
      (other) =>
        other.event_id !== candidate.event_id &&
        (other.status === 'Approved' || other.status === 'Completed') &&
        other.date === candidate.date &&
        !(candidate.end_time <= other.start_time || candidate.start_time >= other.end_time)
    );
    if (overlapping.length > 0) {
      const first = overlapping[0];
      return {
        clash: true,
        text: `⏰ Time Overlap Alert: ${first.club_id}'s "${first.title}" is already scheduled on ${first.date} (${first.start_time} - ${first.end_time}) at ${first.venue}.`
      };
    }
    return {
      clash: false,
      text: `✅ Time Slot Clear on ${candidate.date} (${candidate.start_time} - ${candidate.end_time}).`
    };
  };

  return {
    dataLoading,
    clubs,
    events,
    notices,
    departments,
    complaints,
    students,
    studentsCount,
    attendanceToday,
    hostels,
    gateSecurityStaff,
    hostelForm,
    setHostelForm,
    clubForm,
    setClubForm,
    deptForm,
    setDeptForm,
    wardenForm,
    setWardenForm,
    gateSecurityForm,
    setGateSecurityForm,
    loadDeanData,
    handleApproveEvent,
    handleDeleteEvent,
    handleApproveNotice,
    handleDeleteNotice,
    handleCreateClub,
    handleCreateCentralDept,
    handleUpdateWarden,
    handleSaveGateSecurity,
    handleSaveHostel,
    checkTimeClash,
  };
}
