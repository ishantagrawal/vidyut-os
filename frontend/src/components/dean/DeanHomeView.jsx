import React from 'react';
import { Button, Icon, StatTile, StatusPill } from '../ui/DesignSystem';

export default function DeanHomeView({
  currentDate,
  user,
  tenantName,
  clubSearch,
  setClubSearch,
  setPage,
  showAttendance,
  attendanceToday,
  showCampusLife,
  pendingEvents,
  pendingNotices,
  showGrievances,
  complaints,
  eventsThisMonth,
  monthNames,
  handleApproveEvent,
  handleApproveNotice,
  fundRows,
  maxApprovedFunds,
}) {
  return (
    <div className="ptm-dean-dashboard">
      <header className="ptm-dean-welcome">
        <div>
          <span className="ptm-dashboard-kicker">{currentDate.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</span>
          <h1>Good morning, {user?.full_name || 'Dean'}</h1>
          <p>Here’s what’s happening across {tenantName} today.</p>
        </div>
        <div className="ptm-dean-header-tools">
          <form className="ptm-dean-dashboard-search" onSubmit={(event) => { event.preventDefault(); setPage('clubs_list'); }}>
            <input aria-label="Search clubs, staff, and events" placeholder="Search clubs, staff, events..." value={clubSearch} onChange={(event) => setClubSearch(event.target.value)} />
            <button type="submit">Search</button>
          </form>
          <Button type="button" onClick={() => setPage('staff_accounts')}><Icon name="users" /> Create account</Button>
        </div>
      </header>

      <div className="ptm-dean-stats ptm-dean-reference-stats">
        {showAttendance && <StatTile label="Attendance today" value={attendanceToday || '—'} detail={attendanceToday ? 'Across today’s attendance sessions' : 'No attendance sessions recorded today'} />}
        {showCampusLife && <StatTile label="Pending approvals" value={pendingEvents.length + pendingNotices.length} detail="Events and notices" tone={pendingEvents.length + pendingNotices.length ? 'warning' : 'success'} />}
        {showGrievances && <StatTile label="Open complaints" value={complaints.filter((ticket) => !['Completed', 'Closed'].includes(ticket.status)).length} detail="Needs staff follow-up" />}
        {showCampusLife && <StatTile label="Events this month" value={eventsThisMonth.length} detail={`${monthNames[currentDate.getMonth()]} ${currentDate.getFullYear()}`} />}
      </div>

      <div className="ptm-dean-home-grid">
        {showCampusLife && (
          <section className="ptm-card ptm-dean-approval-panel">
            <div className="ptm-row-between">
              <div>
                <div className="ptm-section-title">Pending approvals</div>
                <p className="ptm-list-sub">Review event and notice requests from campus groups.</p>
              </div>
              <button className="ptm-text-action" onClick={() => setPage('event_approvals')}>View all <Icon name="arrow" size={16} /></button>
            </div>
            {pendingEvents.slice(0, 2).map((event) => (
              <div className="ptm-approval-row" key={`event-${event.event_id}`}>
                <span className="ptm-approval-icon"><Icon name="calendar" /></span>
                <div className="ptm-approval-copy">
                  <StatusPill tone="neutral">EVENT · {event.club_id}</StatusPill>
                  <strong>{event.title}</strong>
                  <small>{event.date || 'Date not set'} · {event.venue || 'Venue not set'}</small>
                </div>
                <div className="ptm-approval-actions">
                  <Button variant="outline" type="button" onClick={() => handleApproveEvent(event.event_id, 'Disapproved')}>Decline</Button>
                  <Button type="button" onClick={() => handleApproveEvent(event.event_id, 'Approved')}>Approve</Button>
                </div>
              </div>
            ))}
            {pendingNotices.slice(0, 2).map((notice) => (
              <div className="ptm-approval-row" key={`notice-${notice.notice_id}`}>
                <span className="ptm-approval-icon"><Icon name="file" /></span>
                <div className="ptm-approval-copy">
                  <StatusPill tone="neutral">NOTICE · {notice.club_id}</StatusPill>
                  <strong>{notice.title}</strong>
                  <small>Target: {notice.target_year || 'All years'} · {notice.target_branch || 'All departments'}</small>
                </div>
                <div className="ptm-approval-actions">
                  <Button variant="outline" type="button" onClick={() => handleApproveNotice(notice.notice_id, 'Disapproved')}>Decline</Button>
                  <Button type="button" onClick={() => handleApproveNotice(notice.notice_id, 'Approved')}>Approve</Button>
                </div>
              </div>
            ))}
            {!pendingEvents.length && !pendingNotices.length && <p className="ptm-empty-state">All caught up. There are no pending approvals.</p>}
          </section>
        )}

        {showCampusLife && (
          <section className="ptm-card ptm-dean-funds-card">
            <div className="ptm-row-between">
              <div><div className="ptm-section-title">Funds by club</div><p className="ptm-list-sub">Approved event budgets</p></div>
              <button className="ptm-text-action" onClick={() => setPage('reports')}>Reports <Icon name="arrow" size={16} /></button>
            </div>
            {fundRows.length ? fundRows.map((row) => (
              <div className="ptm-dean-fund-row" key={row.clubId}>
                <div className="ptm-row-between"><strong>{row.clubName}</strong><span className="tabular-nums">₹{row.amount.toLocaleString('en-IN')}</span></div>
                <div className="ptm-dean-fund-track"><span style={{ width: `${(row.amount / maxApprovedFunds) * 100}%` }} /></div>
              </div>
            )) : <p className="ptm-empty-state">No approved event budgets recorded yet.</p>}
          </section>
        )}
      </div>

      <section className="ptm-card">
        <div className="ptm-section-title">Quick access</div>
        <div className="ptm-icon-grid ptm-student-action-grid">
          {showCampusLife && <button className="ptm-icon-tile" onClick={() => setPage('clubs_list')}><span className="ptm-icon-circle"><Icon name="users" /></span><span className="ptm-icon-label">Clubs & chapters</span></button>}
          {showCampusLife && <button className="ptm-icon-tile" onClick={() => setPage('calendar')}><span className="ptm-icon-circle"><Icon name="calendar" /></span><span className="ptm-icon-label">Event calendar</span></button>}
          <button className="ptm-icon-tile" onClick={() => setPage('wardens')}><span className="ptm-icon-circle"><Icon name="users" /></span><span className="ptm-icon-label">Hostel wardens</span></button>
          <button className="ptm-icon-tile" onClick={() => setPage('student_onboarding')}><span className="ptm-icon-circle"><Icon name="users" /></span><span className="ptm-icon-label">Students &amp; CSV</span></button>
          <button className="ptm-icon-tile" onClick={() => setPage('academic_setup')}><span className="ptm-icon-circle"><Icon name="building" /></span><span className="ptm-icon-label">Academic setup</span></button>
          <button className="ptm-icon-tile" onClick={() => setPage('staff_accounts')}><span className="ptm-icon-circle"><Icon name="lock" /></span><span className="ptm-icon-label">Staff accounts</span></button>
          {showAttendance && <button className="ptm-icon-tile" onClick={() => setPage('attendance_reports')}><span className="ptm-icon-circle"><Icon name="attendance" /></span><span className="ptm-icon-label">Attendance reports</span></button>}
          {(showGrievances || showCampusLife) && <button className="ptm-icon-tile" onClick={() => setPage('reports')}><span className="ptm-icon-circle"><Icon name="file" /></span><span className="ptm-icon-label">Audit reports</span></button>}
        </div>
      </section>
    </div>
  );
}
