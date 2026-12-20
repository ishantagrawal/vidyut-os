import React from 'react';
import { AttendanceCheckIn } from './attendance-only/AttendanceCheckInModal';
import { StudentEnrollmentWindowPrompt } from './attendance-only/DeviceEnrollmentModal';
import { StudentAttendance } from './attendance-only/StudentAttendanceView';
import { BeaconManagerPortal } from './attendance-only/BeaconManagerPanel';
import { FacultyAttendance } from './attendance-only/FacultyAttendanceView';
import { FacultyAttendanceReports, DeanAttendanceOverview } from './attendance-only/DailyReportsPanel';
import { WardenAttendance, DeanAttendance } from './attendance-only/WardenAttendanceView';

export default function AttendanceOnlyPortals({ apiUrl, user, modules = {}, onFacultySelectionChange }) {
  if (user?.role === 'Student') return <StudentAttendance apiUrl={apiUrl} modules={modules} user={user} />;
  if (user?.role === 'Faculty') return <FacultyAttendance apiUrl={apiUrl} user={user} onSelectionChange={onFacultySelectionChange} />;
  if (user?.role === 'Warden') return <WardenAttendance apiUrl={apiUrl} modules={modules} user={user} />;
  if (user?.role === 'Dean') return <DeanAttendance apiUrl={apiUrl} user={user} />;
  if (user?.role === 'BeaconManager') return <BeaconManagerPortal apiUrl={apiUrl} modules={modules} />;
  return <div className="av-root"><p className="av-empty">Attendance tools are not available for this account.</p></div>;
}

export {
  StudentEnrollmentWindowPrompt,
  AttendanceCheckIn,
  StudentAttendance,
  FacultyAttendanceReports,
  DeanAttendanceOverview,
  WardenAttendance,
};
