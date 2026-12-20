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
  homeSessionTime,
  classAttendancePercent,
  openClassSessions,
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
  return (
    <div className="flex flex-col gap-4 pt-1">
      {/* Top Header */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onOpenProfileInCampus}
            aria-label="Open profile"
            className="w-10 h-10 rounded-full bg-gradient-to-br from-emerald-500 via-teal-600 to-slate-900 p-[1.5px] shadow-xs shrink-0 active:scale-95 transition-transform"
          >
            <div className="w-full h-full rounded-full bg-white dark:bg-[#111827] flex items-center justify-center">
              <span className="text-xs font-bold tracking-tight text-[var(--text-primary)]">
                {(safeUser.full_name || 'ST').split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase()}
              </span>
            </div>
          </button>
          <div className="min-w-0">
            <p className="text-[11px] font-medium text-[var(--text-secondary)] leading-tight">{greeting},</p>
            <h1 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)] leading-tight mt-0.5 truncate">
              {safeUser.full_name || studentName}
            </h1>
            <div className="mt-1 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#F1F5F9] dark:bg-[#1E293B] border border-[#E2E8F0] dark:border-[#1E293B]">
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
      <section className="ptm-attendance-hero relative overflow-hidden rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-4">
        <div
          className={`pointer-events-none absolute -top-12 -right-12 w-40 h-40 rounded-full blur-2xl transition-colors duration-300 ${
            heroModePref === 'offline' ? 'bg-amber-500/10 dark:bg-amber-500/15' : 'bg-emerald-500/10 dark:bg-emerald-500/15'
          }`}
        />
        <div className="flex items-center justify-between gap-2 relative z-10">
          <button
            type="button"
            onClick={onToggleHeroMode}
            title="Toggle Online vs Offline BLE Mode"
            className={`inline-flex items-center gap-2 px-2.5 py-1 rounded-full border text-[11px] font-medium active:scale-95 transition-all ${
              heroModePref === 'offline'
                ? 'bg-amber-500/10 border-amber-500/25 text-amber-700 dark:text-amber-400'
                : 'bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-400'
            }`}
          >
            <span className="relative flex h-2 w-2">
              {heroModePref !== 'offline' && (
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              )}
              <span className={`relative inline-flex rounded-full h-2 w-2 ${heroModePref === 'offline' ? 'bg-amber-500' : 'bg-emerald-500'}`} />
            </span>
            <span>{heroModePref === 'offline' ? 'Offline BLE Mode' : (latestHomeSession ? 'Live Class Now' : 'Online · BLE Ready')}</span>
            <RefreshCw className="w-3 h-3 opacity-70" />
          </button>

        </div>

        <div className="mt-1 relative z-10">
          <p className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            {latestHomeSession ? 'Detected Nearby Session' : 'Classroom Check-In'}
          </p>
          <h2 className="mt-1 text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
            {latestHomeSession?.course_title || latestHomeSession?.course_code || (latestHomeSession ? 'Hostel roll call' : 'Your attendance')}
          </h2>
          <p className="mt-0.5 text-xs text-[var(--text-secondary)] tabular-nums">
            {heroModePref === 'offline'
              ? 'Offline check-in is ready'
              : latestHomeSession
              ? `${latestHomeSession.beacon?.name || latestHomeSession.wing_name || 'Classroom'}${homeSessionTime ? ` · ${homeSessionTime}` : ''}`
              : 'Tap to verify your classroom BLE beacon'}
          </p>
        </div>

        <div className="grid grid-cols-12 gap-2.5 relative z-10">
          <button
            type="button"
            onClick={() => onNavigatePage('classroom_ble')}
            className="col-span-8 h-11 rounded-xl bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 font-semibold text-xs flex items-center justify-center gap-2 shadow-xs hover:opacity-95 active:scale-[0.98] transition-all px-2"
          >
            <BluetoothConnected className="w-4 h-4 shrink-0" />
            <span>Classroom Check-In (BLE)</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigatePage(showAttendanceV2 ? 'attendance_v2' : showAttendance ? 'attendance' : 'classroom_ble')}
            className="col-span-4 h-11 rounded-xl bg-[#F1F5F9] dark:bg-[#1E293B] border border-[#E2E8F0] dark:border-[#1E293B] text-[#0F172A] dark:text-[#F8FAFC] font-medium text-xs flex items-center justify-center hover:opacity-90 active:scale-[0.98] transition-all px-2"
          >
            View History
          </button>
        </div>
      </section>

      {/* 3-Column Summary Metric Cards (Symmetric Equal-Height Grid) */}
      <div className="grid grid-cols-3 gap-3">
        <button
          type="button"
          onClick={() => onNavigatePage('classroom_ble')}
          className="text-left rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3 flex flex-col justify-between h-[104px] hover:border-slate-300 dark:hover:border-slate-700 active:scale-[0.98] transition-all"
        >
          <span className="text-[11px] font-medium text-[var(--text-secondary)] leading-tight">Class</span>
          <span className="text-lg font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
            {classAttendancePercent === null ? '—' : `${classAttendancePercent}%`}
          </span>
          <span className={`inline-flex items-center self-start max-w-full px-1.5 py-0.5 rounded-md text-[10px] font-semibold tabular-nums whitespace-normal break-words leading-tight ${
            openClassSessions.length > 0 || (classAttendancePercent !== null && classAttendancePercent >= 75)
              ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
              : classAttendancePercent !== null
              ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
              : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
          }`}>
            {openClassSessions.length > 0
              ? `${openClassSessions[0].course_code || openClassSessions[0].course_title || 'Class'} live now`
              : classAttendancePercent !== null
              ? (classAttendancePercent >= 75 ? 'Safe · ≥75%' : 'Below 75%')
              : 'No sessions'}
          </span>
        </button>

        <div className="rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3 flex flex-col justify-between h-[104px]">
          <span className="text-[11px] font-medium text-[var(--text-secondary)] leading-tight">Hostel</span>
          <span className="text-lg font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
            {latestHostelStatus === 'PRESENT' ? 'In' : '—'}
          </span>
          <span className="inline-flex items-center self-start px-1.5 py-0.5 rounded-md bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 text-[10px] font-semibold truncate max-w-full">
            {homeHostelHistory?.wing_name || formatWingLabel(safeUser.wing, 'Not assigned')}
          </span>
        </div>

        <button
          type="button"
          onClick={() => onNavigatePage(showOutpass && !isDayScholar ? 'leave_pass' : 'my_complaints')}
          className="text-left rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3 flex flex-col justify-between h-[104px] hover:border-slate-300 dark:hover:border-slate-700 active:scale-[0.98] transition-all"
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
                  className="text-left rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3.5 flex flex-col gap-2 hover:border-slate-300 dark:hover:border-slate-700 active:scale-[0.99] transition-all"
                >
                  <div className="w-full flex items-center justify-between gap-2">
                    <span className="px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 text-[10px] font-semibold">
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
                    <span className="inline-flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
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
                  className="text-left rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3.5 flex flex-col gap-2 hover:border-slate-300 dark:hover:border-slate-700 active:scale-[0.99] transition-all"
                >
                  <span className="self-start px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-700 dark:text-amber-400 text-[10px] font-semibold">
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
            <div className="rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3.5 text-xs text-[var(--text-secondary)]">
              No upcoming events are published yet.
            </div>
          )}

          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              onClick={() => onNavigatePage('notices')}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--text-primary)]"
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
