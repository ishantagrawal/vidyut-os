import React from 'react';
import {
  Bell,
  BluetoothConnected,
  Calendar,
  ChevronRight,
  Megaphone,
  RefreshCw,
  Users,
} from 'lucide-react';
import { safeExternalUrl } from '../../utils/html';
import { getLiveSessionSnapshot, subscribeToLiveSession } from '../../utils/liveSessionStore';
import { StudentOverflowMenu, formatWingLabel } from './StudentOverflowMenu';

export default function StudentHomeView({
  safeUser,
  collegeName,
  greeting,
  studentName,
  hasUnreadNotifications,
  onOpenNotifications,
  moreMenuOpen,
  onToggleMoreMenu,
  onOverflowNavigate,
  onOpenProfileInCampus,
  heroModePref,
  onToggleHeroMode,
  latestHomeSession,
  classAttendancePercent,
  latestHostelStatus,
  homeHostelHistory,
  openComplaintsCount,
  approvedPassesCount,
  leavePassesCount,
  isDayScholar,
  showOutpass,
  showAttendance,
  showAttendanceV2,
  showEvents,
  ads,
  upcomingEvents,
  notices,
  onNavigatePage,
  onSelectEvent,
  onSelectNotice,
}) {
  const liveSnapshot = React.useSyncExternalStore(
    subscribeToLiveSession,
    getLiveSessionSnapshot,
    getLiveSessionSnapshot,
  );
  const sharedSession = liveSnapshot.isInitialized ? liveSnapshot.activeSession : latestHomeSession;
  const sharedClassSessions = sharedSession ? [sharedSession] : [];
  const sharedPresent = liveSnapshot.subjects.reduce((total, course) => total + Number(course.present_count || 0), 0);
  const sharedHeld = liveSnapshot.subjects.reduce((total, course) => total + Number(course.total_sessions || 0), 0);
  const sharedAttendancePercent = liveSnapshot.isInitialized
    ? (liveSnapshot.overallPercentage ?? (sharedHeld ? Math.round((sharedPresent / sharedHeld) * 100) : null))
    : classAttendancePercent;
  const sharedSessionTime = sharedSession?.created_at
    ? new Date(sharedSession.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : '';
  return (
    <div className="flex flex-col gap-4 pt-1">
      {/* Top Header */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onOpenProfileInCampus}
            aria-label="Open profile"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[var(--vidyut-border)] bg-[var(--vidyut-subtle)] text-xs font-bold tracking-tight text-[var(--vidyut-ink)] transition-transform active:scale-95"
          >
            {(safeUser.full_name || 'ST').split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase()}
          </button>
          <div className="min-w-0">
            <p className="text-[11px] font-medium text-[var(--text-secondary)] leading-tight">{greeting},</p>
            <h1 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)] leading-tight mt-0.5 truncate">
              {safeUser.full_name || studentName}
            </h1>
            <div className="mt-1 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[var(--vidyut-subtle)] border border-[var(--vidyut-border)]">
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
            onClick={onOpenNotifications}
            className="relative w-10 h-10 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] active:scale-95 transition-all"
          >
            <Bell className="w-[21px] h-[21px]" strokeWidth={1.75} />
            {hasUnreadNotifications && (
              <span className="absolute top-2 right-2 w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-[var(--bg-surface)]" />
            )}
          </button>
          <StudentOverflowMenu
            open={moreMenuOpen}
            onToggle={onToggleMoreMenu}
            onNavigate={onOverflowNavigate}
          />
        </div>
      </div>

      {/* Hero Attendance Action Card */}
      <section className="ptm-attendance-hero rounded-[var(--radius-lg)] bg-[var(--vidyut-surface)] border border-[var(--vidyut-border)] p-4">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onToggleHeroMode}
            title="Toggle Online vs Offline BLE Mode"
            className={`inline-flex items-center gap-2 px-2.5 py-1 rounded-full border text-[11px] font-medium active:scale-95 transition-all ${
              heroModePref === 'offline'
                ? 'bg-[var(--status-warn-bg)] border-[var(--status-warn-border)] text-[var(--status-warn-text)]'
                : 'bg-[var(--status-ok-bg)] border-[var(--status-ok-border)] text-[var(--status-ok-text)]'
            }`}
          >
            <span className="relative flex h-2 w-2">
              {heroModePref !== 'offline' && (
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              )}
              <span className={`relative inline-flex rounded-full h-2 w-2 ${heroModePref === 'offline' ? 'bg-amber-500' : 'bg-emerald-500'}`} />
            </span>
            <span>{heroModePref === 'offline' ? 'Offline BLE Mode' : (sharedSession ? 'Live Class Now' : 'Online · BLE Ready')}</span>
            <RefreshCw className="w-3 h-3 opacity-70" />
          </button>

        </div>

        <div className="mt-1">
          <p className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            {sharedSession ? 'Detected Nearby Session' : 'Classroom Check-In'}
          </p>
          <h2 className="mt-1 text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
            {sharedSession?.course_title || sharedSession?.course_code || (sharedSession ? 'Hostel roll call' : 'Your attendance')}
          </h2>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)] tabular-nums">
            {heroModePref === 'offline'
              ? 'Offline check-in is ready'
              : sharedSession
              ? `${sharedSession.beacon?.name || sharedSession.nearbyBeacon?.room_id || sharedSession.wing_name || 'Classroom'}${sharedSessionTime ? ` · ${sharedSessionTime}` : ''}`
              : 'Tap to verify your classroom BLE beacon'}
          </p>
        </div>

        <div className="flex flex-wrap gap-2.5">
          <button
            type="button"
            onClick={() => onNavigatePage('classroom_ble')}
            className="flex-[1.6_1_190px] min-h-[var(--ctl-md)] rounded-[var(--radius-md)] bg-[var(--vidyut-primary)] text-[var(--accent-primary-ink)] font-semibold text-xs flex items-center justify-center gap-2 hover:opacity-95 active:scale-[0.98] transition-all px-3 whitespace-nowrap"
          >
            <BluetoothConnected className="w-4 h-4 shrink-0" />
            <span>Classroom Check-In (BLE)</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigatePage(showAttendanceV2 ? 'attendance_v2' : showAttendance ? 'attendance' : 'classroom_ble')}
            className="flex-[1_1_108px] min-h-[var(--ctl-md)] rounded-[var(--radius-md)] bg-[var(--vidyut-subtle)] border border-[var(--vidyut-border)] text-[var(--vidyut-ink)] font-medium text-xs flex items-center justify-center hover:opacity-90 active:scale-[0.98] transition-all px-3 whitespace-nowrap"
          >
            View History
          </button>
        </div>
      </section>

      {/* 3-Column Summary Metric Cards (Responsive Grid) */}
      <div className="grid grid-cols-2 min-[380px]:grid-cols-3 gap-2.5">
        <button
          type="button"
          onClick={() => onNavigatePage('classroom_ble')}
          className="min-w-0 text-left rounded-[var(--radius-lg)] bg-[var(--vidyut-surface)] border border-[var(--vidyut-border)] p-3 flex flex-col justify-between min-h-[100px] hover:border-[var(--vidyut-border-input)] active:scale-[0.98] transition-all"
        >
          <span className="text-[11px] font-medium text-[var(--text-secondary)] leading-tight">Class</span>
          <span className="text-lg font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
            {sharedAttendancePercent === null ? '—' : `${sharedAttendancePercent}%`}
          </span>
          <span className={`inline-flex items-center self-start max-w-full px-1.5 py-0.5 rounded-md text-[10px] font-semibold tabular-nums whitespace-normal break-words leading-tight ${
            sharedClassSessions.length > 0 || (sharedAttendancePercent !== null && sharedAttendancePercent >= 75)
              ? 'bg-[var(--status-ok-bg)] text-[var(--status-ok-text)]'
              : sharedAttendancePercent !== null
              ? 'bg-[var(--status-danger-bg)] text-[var(--status-danger-text)]'
              : 'bg-[var(--vidyut-subtle)] text-[var(--text-secondary)]'
          }`}>
            {sharedClassSessions.length > 0
              ? `${sharedClassSessions[0].course_code || sharedClassSessions[0].course_title || 'Class'} live now`
              : sharedAttendancePercent !== null
              ? (sharedAttendancePercent >= 75 ? 'Safe · ≥75%' : 'Below 75%')
              : 'No sessions'}
          </span>
        </button>

        <div className="min-w-0 rounded-[var(--radius-lg)] bg-[var(--vidyut-surface)] border border-[var(--vidyut-border)] p-3 flex flex-col justify-between min-h-[100px]">
          <span className="text-[11px] font-medium text-[var(--text-secondary)] leading-tight">Hostel</span>
          <span className="text-lg font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
            {latestHostelStatus === 'PRESENT' ? 'In' : '—'}
          </span>
          <span className="inline-flex items-center self-start px-1.5 py-0.5 rounded-md bg-[var(--status-info-bg)] text-[var(--status-info-text)] text-[10px] font-semibold truncate max-w-full">
            {homeHostelHistory?.wing_name || formatWingLabel(safeUser.wing, 'Not assigned')}
          </span>
        </div>

        <button
          type="button"
          onClick={() => onNavigatePage(showOutpass && !isDayScholar ? 'leave_pass' : 'my_complaints')}
          className="col-span-2 min-[380px]:col-span-1 min-w-0 text-left rounded-[var(--radius-lg)] bg-[var(--vidyut-surface)] border border-[var(--vidyut-border)] p-3 flex flex-col justify-between min-h-[100px] hover:border-[var(--vidyut-border-input)] active:scale-[0.98] transition-all"
        >
          <span className="text-[11px] font-medium text-[var(--text-secondary)] leading-tight">Requests</span>
          <span className="text-lg font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
            {openComplaintsCount + approvedPassesCount} active
          </span>
          <span className="text-[10px] font-medium text-[var(--text-secondary)] truncate tabular-nums">
            {leavePassesCount} Pass · {openComplaintsCount} Fix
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
                  onClick={() => onSelectEvent(event)}
                  className="text-left rounded-[var(--radius-lg)] bg-[var(--vidyut-surface)] border border-[var(--vidyut-border)] p-3.5 flex flex-col gap-2 hover:border-[var(--vidyut-border-input)] active:scale-[0.99] transition-all"
                >
                  <div className="w-full flex items-center justify-between gap-2">
                    <span className="px-2 py-0.5 rounded-full bg-[var(--status-info-bg)] text-[var(--status-info-text)] text-[10px] font-semibold">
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
                    <span className="inline-flex items-center gap-1 font-medium text-[var(--status-ok-text)]">
                      Details <ChevronRight size={14} strokeWidth={1.75} />
                    </span>
                  </div>
                </button>
              ))}
              {notices.slice(0, 2).map((notice) => (
                <button
                  key={notice.notice_id}
                  type="button"
                  onClick={() => onSelectNotice(notice)}
                  className="text-left rounded-[var(--radius-lg)] bg-[var(--vidyut-surface)] border border-[var(--vidyut-border)] p-3.5 flex flex-col gap-2 hover:border-[var(--vidyut-border-input)] active:scale-[0.99] transition-all"
                >
                  <span className="self-start px-2 py-0.5 rounded-full bg-[var(--status-warn-bg)] text-[var(--status-warn-text)] text-[10px] font-semibold">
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
            <div className="rounded-[var(--radius-lg)] bg-[var(--vidyut-surface)] border border-[var(--vidyut-border)] p-3.5 text-xs text-[var(--text-secondary)]">
              No upcoming events are published yet.
            </div>
          )}

          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              onClick={() => onNavigatePage('notices')}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-[var(--radius-md)] bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--text-primary)] tabular-nums"
            >
              <Megaphone className="w-3.5 h-3.5 text-amber-500" />
              <span>Notice board ({notices.length})</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigatePage('calendar')}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--text-primary)]"
            >
              <Calendar className="w-3.5 h-3.5 text-indigo-500" />
              <span>Event calendar</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
