import React from 'react';
import './attendanceApi';

export function applyOptimisticOverride(sessionsList, sessionId, studentId, nextStatus) {
  return (sessionsList || []).map((sessionItem) => {
    if (sessionItem.id !== sessionId) return sessionItem;
    const updatedStudents = (sessionItem.students || []).map((student) => (
      student.student_id === studentId
        ? { ...student, status: nextStatus, method: 'MANUAL_OVERRIDE' }
        : student
    ));
    const presentCount = updatedStudents.filter((student) => student.status === 'PRESENT').length;
    return {
      ...sessionItem,
      students: updatedStudents,
      present_count: presentCount,
    };
  });
}

export function applyOptimisticSessionClose(sessionsList, sessionId) {
  return (sessionsList || []).filter((sessionItem) => sessionItem.id !== sessionId);
}

export function AttendanceShell({ title, tabs, tab, setTab, children, error, message, setMessage, bottomTabs = false, onHome, onRetry }) {
  return (
    <div className="av-root mx-auto grid w-full max-w-2xl gap-4 px-4">
      <header className="av-heading">
        <span className="av-brand-mark">VO</span>
        <div><p className="av-kicker">VIDYUT OS</p><h1>{title}</h1></div>
        {onHome && <button type="button" className="av-home-button" onClick={onHome}>← Home</button>}
      </header>
      {tabs.length > 1 && <nav className={`av-tabs ${bottomTabs ? 'av-bottom-tabs' : ''}`} aria-label="Attendance sections">{tabs.map((item) => <button key={item.id} className={tab === item.id ? 'is-active' : ''} onClick={() => setTab(item.id)}>{item.label}</button>)}</nav>}
      {error && (
        <div className="av-error av-inline-error" role="alert">
          <span>{error}</span>
          {typeof onRetry === 'function' && (
            <button type="button" className="av-secondary" onClick={() => void onRetry()}>Retry</button>
          )}
        </div>
      )}
      {message && <button className="av-message" onClick={() => setMessage('')}>{message} ×</button>}
      {children}
    </div>
  );
}
