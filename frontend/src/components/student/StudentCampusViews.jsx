import React from 'react';
import {
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Image,
  Info,
  MapPin,
  Megaphone,
  ShieldCheck,
  Target,
  Ticket,
  Users,
} from 'lucide-react';
import { isEventCompleted } from '../../eventUtils';
import { ListRowSkeleton } from '../SkeletonLoader';
import { safeExternalUrl } from '../../utils/html';
import { formatWingLabel } from './StudentOverflowMenu';

export function StudentEventsAndClubsViews({
  showEvents,
  page,
  setPage,
  dataLoading,
  clubs,
  selectedClub,
  setSelectedClub,
  clubSubView,
  setClubSubView,
  visibleEvents,
  selectedEvent,
  setSelectedEvent,
  notices,
  selectedNotice,
  setSelectedNotice,
  safeUser,
  rsvpPending,
  handleRsvp,
  feedbackSubmitting,
  feedbackRating,
  setFeedbackRating,
  feedbackReview,
  setFeedbackReview,
  handleFeedback,
  monthNames,
  calMonth,
  calYear,
  changeMonth,
  firstDay,
  daysNum,
  eventsByDate,
  selectedDateStr,
  setSelectedDateStr,
  selectedDateEvents,
}) {
  return (
    <>
      {showEvents && page === 'clubs_list' && (
        <div>
          <div className="ptm-card">
            {dataLoading && clubs.length === 0 ? (
              <ListRowSkeleton count={4} />
            ) : clubs.length === 0 ? (
              <div className="ptm-list-sub">No clubs registered yet.</div>
            ) : (
              <div className="ptm-list">
                {clubs.map((c) => (
                  <div key={c.club_id} className="ptm-list-row" onClick={() => { setSelectedClub(c); setClubSubView('hub'); setPage('club_detail'); }}>
                    <div className="ptm-avatar-pastel bg-sky-500/15 text-sky-700 dark:text-sky-400">{c.club_id.slice(0, 2)}</div>
                    <div className="ptm-list-main">
                      <div className="ptm-list-title">{c.name}</div>
                      <div className="ptm-list-sub">{c.mission}</div>
                      <span className="ptm-tag-pill">Faculty Advisor: {c.faculty_advisor}</span>
                    </div>
                    <ChevronRight size={18} strokeWidth={1.75} aria-hidden="true" />
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {showEvents && page === 'club_detail' && selectedClub && (
        <div>
          <p className="ptm-page-sub mb-3">{selectedClub.mission}</p>
          <div className="ptm-card">
            <div className="ptm-icon-grid">
              <button className="ptm-icon-tile" onClick={() => setClubSubView('hub')}><div className="ptm-icon-circle"><Ticket size={20} /></div><span className="ptm-icon-label">Club Events</span></button>
              <button className="ptm-icon-tile" onClick={() => setClubSubView('members')}><div className="ptm-icon-circle"><Users size={20} /></div><span className="ptm-icon-label">Members ({selectedClub.members?.length || 0})</span></button>
              <button className="ptm-icon-tile" onClick={() => setClubSubView('gallery')}><div className="ptm-icon-circle"><Image size={20} /></div><span className="ptm-icon-label">Gallery Links</span></button>
              <button className="ptm-icon-tile" onClick={() => setClubSubView('info')}><div className="ptm-icon-circle"><Info size={20} /></div><span className="ptm-icon-label">Club Info</span></button>
            </div>
          </div>

          {clubSubView === 'hub' && (
            <div className="ptm-card">
              <div className="ptm-section-title">Events by {selectedClub.club_id}</div>
              <div className="ptm-list">
                {visibleEvents.filter((e) => e.club_id.toUpperCase() === selectedClub.club_id.toUpperCase()).length === 0 ? (
                  <div className="ptm-list-sub">No events published by this club yet.</div>
                ) : (
                  visibleEvents.filter((e) => e.club_id.toUpperCase() === selectedClub.club_id.toUpperCase()).map((ev) => (
                    <div key={ev.event_id} className="ptm-list-row" onClick={() => { setSelectedEvent(ev); setPage('event_detail'); }}>
                      <div className="ptm-avatar-pastel"><Ticket size={18} /></div>
                      <div className="ptm-list-main">
                        <div className="ptm-list-title">{ev.title}</div>
                        <div className="ptm-list-sub" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><MapPin size={13} /> {ev.venue}</span>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><Calendar size={13} /> {ev.date}</span>
                        </div>
                      </div>
                      <ChevronRight size={18} strokeWidth={1.75} aria-hidden="true" />
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {clubSubView === 'members' && (
            <div className="ptm-card">
              <div className="ptm-section-title">Committee Members</div>
              <div className="ptm-list">
                {selectedClub.members?.map((m, i) => (
                  <div key={i} className="ptm-list-row">
                    <div className="ptm-avatar-pastel">{(m.name || 'MB').slice(0, 2)}</div>
                    <div className="ptm-list-main"><div className="ptm-list-title">{m.name}</div><div className="ptm-list-sub">{m.roll}</div></div>
                    <span className="ptm-tag-pill">{m.position}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {clubSubView === 'gallery' && (
            <div className="ptm-card">
              <div className="ptm-section-title">Club Media &amp; Drive Links</div>
              <div className="ptm-list">
                {selectedClub.gallery?.map((g, i) => {
                  const safeMediaUrl = safeExternalUrl(g.media_url);
                  return (
                    <div key={i} className="ptm-list-row">
                      <div className="ptm-avatar-pastel"><Image size={18} /></div>
                      <div className="ptm-list-main">
                        <div className="ptm-list-title">{g.caption}</div>
                        <div className="ptm-list-sub">{g.timestamp}</div>
                      </div>
                      {safeMediaUrl && (
                        <a href={safeMediaUrl} target="_blank" rel="noopener noreferrer" className="ptm-btn-secondary" style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          Open Link <ExternalLink size={13} />
                        </a>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {clubSubView === 'info' && (
            <div className="ptm-card">
              <div className="ptm-list-title">Faculty Advisor: {selectedClub.faculty_advisor}</div>
              <div className="ptm-list-sub" style={{ marginTop: '6px' }}>Head Coordinator: {selectedClub.head_coordinator}</div>
              {selectedClub.extra_dean_info && (
                <div className="ptm-list-sub" style={{ marginTop: '6px' }}>Highlights: {selectedClub.extra_dean_info}</div>
              )}
            </div>
          )}
        </div>
      )}

      {showEvents && page === 'events_list' && (
        <div>
          <div className="ptm-card">
            {dataLoading && visibleEvents.length === 0 ? (
              <ListRowSkeleton count={4} />
            ) : visibleEvents.length === 0 ? (
              <div className="ptm-list-sub">No upcoming events right now.</div>
            ) : (
              <div className="ptm-list">
                {visibleEvents.map((ev) => (
                  <div key={ev.event_id} className="ptm-list-row" onClick={() => { setSelectedEvent(ev); setPage('event_detail'); }}>
                    <div className="ptm-avatar-pastel"><Ticket size={18} /></div>
                    <div className="ptm-list-main">
                      <div className="ptm-list-title">{ev.title}</div>
                      <div className="ptm-list-sub" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span>{ev.club_id}</span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><MapPin size={13} /> {ev.venue}</span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><Calendar size={13} /> {ev.date}</span>
                      </div>
                      <span className="ptm-tag-pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <Users size={12} /> {ev.rsvps?.length || 0} Attending
                      </span>
                    </div>
                    <ChevronRight size={18} strokeWidth={1.75} aria-hidden="true" />
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {showEvents && page === 'event_detail' && selectedEvent && (
        <div>
          <div className="mb-3">
            <span className="ptm-tag-pill">{selectedEvent.club_id}</span>
          </div>
          <div className="ptm-card">
            <div className="ptm-section-title">Important Event Information</div>
            <p className="whitespace-pre-line text-[var(--text-primary)] mb-4">{selectedEvent.description}</p>
            <div className="ptm-list">
              <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MapPin size={15} className="text-emerald-600 dark:text-emerald-400" /> Venue &amp; Timing</div><div className="ptm-list-sub">{selectedEvent.venue} • {selectedEvent.date} ({selectedEvent.start_time} - {selectedEvent.end_time})</div></div></div>
              <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Users size={15} className="text-emerald-600 dark:text-emerald-400" /> Confirmed Student Attendance</div><div className="ptm-list-sub">{selectedEvent.rsvps?.length || 0} Students Attending</div></div></div>
            </div>

            <div className="ptm-form-stack" style={{ marginTop: '14px' }}>
              {safeExternalUrl(selectedEvent.image_url) && (
                <a href={safeExternalUrl(selectedEvent.image_url)} target="_blank" rel="noopener noreferrer" className="ptm-btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, textDecoration: 'none' }}>
                  <Image size={15} /> View Event Poster / Google Drive Attachment <ExternalLink size={14} />
                </a>
              )}
              {safeExternalUrl(selectedEvent.registration_link) && (
                <a href={safeExternalUrl(selectedEvent.registration_link)} target="_blank" rel="noopener noreferrer" className="ptm-btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, textDecoration: 'none' }}>
                  <ExternalLink size={15} /> Open Registration / Google Form
                </a>
              )}
            </div>

            {selectedEvent.photo_albums?.length > 0 && (
              <div className="ptm-card">
                <div className="ptm-section-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Image size={16} className="text-emerald-600 dark:text-emerald-400" /> Event photos
                </div>
                <div className="ptm-list">
                  {selectedEvent.photo_albums.map((album) => {
                    const safeAlbumUrl = safeExternalUrl(album.album_url);
                    return (
                      <div key={album.album_id} className="ptm-list-row">
                        <div className="ptm-avatar-pastel"><Image size={18} /></div>
                        <div className="ptm-list-main">
                          <div className="ptm-list-title">{album.caption}</div>
                          <div className="ptm-list-sub">Shared by the event organizers</div>
                        </div>
                        {safeAlbumUrl && (
                          <a href={safeAlbumUrl} target="_blank" rel="noopener noreferrer" className="ptm-btn-secondary" style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            View album <ExternalLink size={13} />
                          </a>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {!isEventCompleted(selectedEvent) ? (
              <button className="ptm-btn-primary" style={{ marginTop: '14px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8 }} onClick={() => handleRsvp(selectedEvent.event_id)} disabled={rsvpPending}>
                {rsvpPending ? (
                  'Updating RSVP…'
                ) : selectedEvent.rsvps?.includes(safeUser.user_id) ? (
                  <><CheckCircle2 size={16} /> You Are Attending (Tap to Cancel)</>
                ) : (
                  <><Ticket size={16} /> Yes, I Am Attending (RSVP)</>
                )}
              </button>
            ) : selectedEvent.feedback_submitted ? (
              <div className="ptm-sync-note" role="status">Thanks — your feedback was submitted anonymously.</div>
            ) : (
              <form onSubmit={(e) => handleFeedback(e, selectedEvent.event_id)} className="ptm-form-stack" style={{ marginTop: '16px' }}>
                <div>
                  <div className="ptm-section-title">Share feedback anonymously</div>
                  <p className="ptm-list-sub">Tell the organizers what worked and what they can improve.</p>
                </div>
                <select className="ptm-input" value={feedbackRating} onChange={(e) => setFeedbackRating(Number(e.target.value))}>
                  <option value={5}>5 / 5 - Excellent</option>
                  <option value={4}>4 / 5 - Very good</option>
                  <option value={3}>3 / 5 - Good</option>
                  <option value={2}>2 / 5 - Needs improvement</option>
                  <option value={1}>1 / 5 - Poor</option>
                </select>
                <textarea rows="3" maxLength={2000} className="ptm-input" placeholder="What went well? What could be improved next time?" value={feedbackReview} onChange={(e) => setFeedbackReview(e.target.value)} required />
                <button type="submit" className="ptm-btn-primary" disabled={feedbackSubmitting}>
                  {feedbackSubmitting ? 'Submitting…' : 'Submit Feedback'}
                </button>
              </form>
            )}
          </div>
        </div>
      )}

      {showEvents && page === 'notices' && (
        <div>
          <div className="ptm-card">
            {dataLoading && notices.length === 0 ? (
              <ListRowSkeleton count={4} />
            ) : notices.length === 0 ? (
              <div className="ptm-list-sub">No official notices published yet.</div>
            ) : (
              <div className="ptm-list">
                {notices.map((n) => (
                  <div key={n.notice_id} className="ptm-list-row" onClick={() => { setSelectedNotice(n); setPage('notice_detail'); }}>
                    <div className="ptm-avatar-pastel"><Megaphone size={18} /></div>
                    <div className="ptm-list-main">
                      <div className="ptm-list-title">{n.title}</div>
                      <div className="ptm-list-sub">{n.club_id} • For: {n.target_year} ({n.target_branch})</div>
                    </div>
                    <ChevronRight size={18} strokeWidth={1.75} aria-hidden="true" />
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {showEvents && page === 'notice_detail' && selectedNotice && (
        <div>
          <div className="mb-3">
            <span className="ptm-tag-pill">{selectedNotice.club_id} · {selectedNotice.created_at}</span>
          </div>
          <div className="ptm-card">
            <div className="ptm-section-title">Important Notice Details</div>
            <p className="whitespace-pre-line text-[var(--text-primary)] mb-3.5">{selectedNotice.message}</p>
            <div className="ptm-list-sub" style={{ marginBottom: '16px', display: 'flex', alignItems: 'center', gap: 6 }}>
              <Target size={15} className="text-emerald-600 dark:text-emerald-400" />
              <strong>Target Audience:</strong> {selectedNotice.target_year} • {selectedNotice.target_branch}
            </div>

            <div className="ptm-form-stack">
              {safeExternalUrl(selectedNotice.image_url) && (
                <a href={safeExternalUrl(selectedNotice.image_url)} target="_blank" rel="noopener noreferrer" className="ptm-btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, textDecoration: 'none' }}>
                  <Image size={15} /> View Attached Poster / Google Drive Image <ExternalLink size={14} />
                </a>
              )}
              {safeExternalUrl(selectedNotice.registration_link) && (
                <a href={safeExternalUrl(selectedNotice.registration_link)} target="_blank" rel="noopener noreferrer" className="ptm-btn-primary" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, textDecoration: 'none' }}>
                  <ExternalLink size={15} /> Open Official Form / Registration Link
                </a>
              )}
            </div>
          </div>
        </div>
      )}

      {showEvents && page === 'calendar' && (
        <div>
          <div className="ptm-card">
            <div className="ptm-row-between" style={{ marginBottom: '14px' }}>
              <button className="ptm-btn-secondary" aria-label="Previous month" onClick={() => changeMonth(-1)}><ChevronLeft size={16} /></button>
              <h3 style={{ margin: 0 }}>{monthNames[calMonth]} {calYear}</h3>
              <button className="ptm-btn-secondary" aria-label="Next month" onClick={() => changeMonth(1)}><ChevronRight size={16} /></button>
            </div>
            <div className="ptm-cal-grid">
              {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => <div key={d} className="ptm-cal-weekday">{d}</div>)}
              {Array.from({ length: firstDay }).map((_, i) => <div key={`e-${i}`} className="ptm-cal-cell empty" />)}
              {Array.from({ length: daysNum }).map((_, i) => {
                const dayNum = i + 1;
                const dateStr = `${calYear}-${String(calMonth + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
                const dayEvents = eventsByDate.get(dateStr) || [];
                return (
                  <button
                    key={dateStr}
                    type="button"
                    className={`ptm-cal-cell ${selectedDateStr === dateStr ? 'selected' : ''}`}
                    aria-label={`${dateStr}${dayEvents.length ? `, ${dayEvents.length} event${dayEvents.length === 1 ? '' : 's'}` : ''}`}
                    aria-pressed={selectedDateStr === dateStr}
                    onClick={() => setSelectedDateStr(dateStr)}
                  >
                    <span className="ptm-cal-daynum">{dayNum}</span>
                    {dayEvents.length > 0 && <div className="ptm-cal-event-chip">{dayEvents[0].title}</div>}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="ptm-card">
            <div className="ptm-section-title">Events on {selectedDateStr}</div>
            {selectedDateEvents.length === 0 ? (
              <div className="ptm-list-sub">No events on this date.</div>
            ) : (
              selectedDateEvents.map((ev) => (
                <div key={ev.event_id} className="ptm-list-row" onClick={() => { setSelectedEvent(ev); setPage('event_detail'); }}>
                  <div className="ptm-avatar-pastel"><Ticket size={18} /></div>
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">{ev.title}</div>
                    <div className="ptm-list-sub" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <MapPin size={13} /> {ev.venue}
                    </div>
                  </div>
                  <ChevronRight size={18} strokeWidth={1.75} aria-hidden="true" />
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </>
  );
}

export function StudentCampusProfileView({
  page,
  setPage,
  campusTab,
  setCampusTab,
  notices,
  clubs,
  upcomingEvents,
  safeUser,
  isDayScholar,
  rsvpPending,
  handleRsvp,
  setSelectedNotice,
  setSelectedClub,
  setClubSubView,
  setSelectedEvent,
  openDeviceSetup,
  profileError,
  profileLoading,
  setProfileLoading,
  setProfileError,
  setProfileRetry,
  handleProfileRequest,
  profileDraft,
  setProfileDraft,
  profileHostelOptions,
  profileIsDayScholar,
  profileSelectedWing,
  profileWings,
  profileSubmitting,
  profileRequests,
}) {
  if (page !== 'campus' && page !== 'profile') return null;

  return (
    <div className="flex flex-col gap-4 pt-1">
      {page === 'campus' && campusTab !== 'profile' && (
        <div
          className="grid grid-cols-2 gap-1 rounded-2xl border border-[#E2E8F0] bg-[#F1F5F9] p-1 dark:border-[#1E293B] dark:bg-[#1E293B]"
          role="tablist"
          aria-label="Campus sections"
        >
          <button
            type="button"
            role="tab"
            aria-selected={campusTab === 'notices'}
            onClick={() => { setCampusTab('notices'); setPage('campus'); }}
            className={`min-h-10 rounded-xl text-xs transition-all ${
              campusTab === 'notices'
                ? 'border border-[#E2E8F0] bg-white font-semibold text-[#0F172A] dark:border-[#1E293B] dark:bg-[#111827] dark:text-[#F8FAFC]'
                : 'font-medium text-[var(--text-secondary)]'
            }`}
          >
            Notices
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={campusTab === 'clubs'}
            onClick={() => { setCampusTab('clubs'); setPage('campus'); }}
            className={`min-h-10 rounded-xl text-xs transition-all ${
              campusTab === 'clubs'
                ? 'border border-[#E2E8F0] bg-white font-semibold text-[#0F172A] dark:border-[#1E293B] dark:bg-[#111827] dark:text-[#F8FAFC]'
                : 'font-medium text-[var(--text-secondary)]'
            }`}
          >
            Clubs &amp; Events
          </button>
        </div>
      )}

      {page === 'campus' && campusTab === 'notices' && (
        <div className="flex flex-col gap-3" role="tabpanel" aria-label="Notices">
          {notices.length > 0 ? notices.map((notice) => (
            <button
              key={notice.notice_id}
              type="button"
              onClick={() => { setSelectedNotice(notice); setPage('notice_detail'); }}
              className="flex flex-col gap-2 rounded-2xl border border-[#E2E8F0] bg-white p-3.5 text-left transition hover:border-emerald-500/40 dark:border-[#1E293B] dark:bg-[#111827]"
            >
              <span className="self-start rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-400">
                {notice.club_id || 'Notice'}
              </span>
              <span className="text-sm font-semibold leading-snug text-[var(--text-primary)]">{notice.title}</span>
              <span className="text-[11px] text-[var(--text-secondary)]">
                For {notice.target_year} · {notice.target_branch}
              </span>
            </button>
          )) : (
            <div className="rounded-2xl border border-[#E2E8F0] bg-white p-3.5 text-sm text-[var(--text-secondary)] dark:border-[#1E293B] dark:bg-[#111827]">
              No notices posted yet
            </div>
          )}
        </div>
      )}

      {/* TAB A: CLUBS & EVENTS */}
      {page === 'campus' && campusTab === 'clubs' && (
        <div className="flex flex-col gap-4">
          {/* Student Clubs Horizontal Scroll Cards */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">Student Clubs</h3>
              <button type="button" onClick={() => setPage('clubs_list')} className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                All Clubs ({clubs.length}) <ChevronRight size={14} strokeWidth={1.75} />
              </button>
            </div>
            {clubs.length > 0 ? (
              <div className="flex gap-3 overflow-x-auto no-scrollbar pb-1">
                {clubs.map((c) => (
                  <div
                    key={c.club_id}
                    className="w-[175px] shrink-0 rounded-2xl border border-[#E2E8F0] bg-white p-3.5 flex flex-col justify-between gap-3 dark:border-[#1E293B] dark:bg-[#111827]"
                  >
                    <div>
                      <span className="px-2 py-0.5 rounded-md bg-[#F1F5F9] dark:bg-[#1E293B] text-[10px] font-medium text-[var(--text-secondary)]">
                        {c.club_id}
                      </span>
                      <h4 className="mt-2 text-xs font-bold text-[var(--text-primary)] leading-snug">{c.name}</h4>
                      <p className="text-[10px] text-[var(--text-secondary)] mt-0.5 tabular-nums">
                        {c.member_count || (c.members || []).length || 0} members
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => { setSelectedClub(c); setClubSubView('hub'); setPage('club_detail'); }}
                      className="w-full h-8 rounded-xl text-[11px] font-semibold bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 transition-all active:scale-95"
                    >
                      Open Hub
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="rounded-2xl border border-[#E2E8F0] bg-white p-3.5 text-sm text-[var(--text-secondary)] dark:border-[#1E293B] dark:bg-[#111827]">
                No clubs published yet
              </div>
            )}
          </div>

          {/* Upcoming Campus Events List */}
          <div className="flex flex-col gap-2.5">
            <div className="flex items-center">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">Upcoming Campus Events</h3>
            </div>
            {upcomingEvents.length > 0 ? upcomingEvents.map((ev) => {
              const isGoing = (ev.rsvps || []).includes(safeUser.user_id);
              return (
                <div
                  key={ev.event_id}
                  className="rounded-2xl border border-[#E2E8F0] bg-white p-3.5 flex items-center justify-between gap-3 dark:border-[#1E293B] dark:bg-[#111827]"
                >
                  <button
                    type="button"
                    onClick={() => { setSelectedEvent(ev); setPage('event_detail'); }}
                    className="min-w-0 text-left flex-1"
                  >
                    <h4 className="text-xs font-semibold text-[var(--text-primary)] truncate">{ev.title}</h4>
                    <p className="text-[11px] text-[var(--text-secondary)] mt-0.5 tabular-nums truncate">
                      {ev.date} · {ev.venue}
                    </p>
                  </button>
                  <button
                    type="button"
                    disabled={rsvpPending}
                    onClick={() => handleRsvp(ev.event_id)}
                    className={`shrink-0 px-3 py-1.5 rounded-xl text-[11px] font-semibold transition-all active:scale-95 ${
                      isGoing
                        ? 'bg-emerald-500/10 border border-emerald-500/25 text-emerald-700 dark:text-emerald-400'
                        : 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                    }`}
                  >
                    {isGoing ? 'Going' : 'RSVP'}
                  </button>
                </div>
              );
            }) : (
              <div className="rounded-2xl border border-[#E2E8F0] bg-white p-3.5 text-sm text-[var(--text-secondary)] dark:border-[#1E293B] dark:bg-[#111827]">
                No upcoming events right now.
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB B: PROFILE & SECURITY */}
      {(page === 'profile' || campusTab === 'profile') && (
        <div className="flex flex-col gap-4">
          {/* Student Identity Card */}
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 flex items-center gap-3.5">
            <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-emerald-500 via-teal-600 to-slate-900 p-[2px] shrink-0">
              <div className="w-full h-full rounded-[14px] bg-[var(--bg-surface)] flex items-center justify-center">
                <span className="text-base font-bold text-[var(--text-primary)]">
                  {(safeUser.full_name || 'ST').split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase()}
                </span>
              </div>
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <h1 className="text-[15px] font-bold text-[var(--text-primary)] truncate">
                  {safeUser.full_name || 'Resident Profile'}
                </h1>
                <span className="px-2 py-0.5 rounded-md bg-[var(--bg-elevated)] font-mono text-[11px] font-semibold text-[var(--text-primary)] shrink-0">
                  {safeUser.user_id}
                </span>
              </div>
              <p className="text-xs text-[var(--text-secondary)] mt-0.5 truncate">
                {safeUser.department || 'Academic'} · {safeUser.year || 'Student'}
              </p>
              <p className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400 mt-1 truncate">
                {isDayScholar
                  ? 'Day Scholar (Non-Hosteller)'
                  : `${safeUser.hostel_block || 'Hostel'} · ${formatWingLabel(safeUser.wing, 'Wing')} · Room ${safeUser.room || '-'}`}
              </p>
            </div>
          </div>

          {/* Device Lock Security Card */}
          <div className="rounded-2xl bg-white dark:bg-[#111827] border border-[#E2E8F0] dark:border-[#1E293B] p-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h2 className="text-xs font-semibold text-[var(--text-primary)]">
                  {safeUser.biometric_status === 'Locked' ? 'Device Verified' : 'Device setup needed'}
                </h2>
                <p className="text-[10px] text-[var(--text-secondary)]">
                  {safeUser.biometric_status === 'Locked' ? 'Bound to this phone' : 'Not bound to this phone'}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={openDeviceSetup}
              className="h-9 shrink-0 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] px-3 text-xs font-semibold text-[var(--text-primary)] transition active:scale-[0.98] dark:border-[#1E293B] dark:bg-[#1E293B]"
            >
              Details
            </button>
          </div>

          {/* Profile Correction Request (Warden Approved) */}
          <div className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4">
            <h3 className="text-sm font-bold text-[var(--text-primary)] mb-1">My Resident Profile · Corrections</h3>
            <p className="text-xs text-[var(--text-secondary)] mb-3">
              Profile changes are sent to your hostel warden for approval. Your current details stay active until approved.
            </p>
            {profileError && (
              <div className="ptm-alert-error ptm-profile-error-row" role="alert">
                <span>{profileError}</span>
                <button
                  type="button"
                  className="ptm-btn-secondary"
                  onClick={() => {
                    setProfileLoading(true);
                    setProfileError('');
                    setProfileRetry((value) => value + 1);
                  }}
                >
                  Retry
                </button>
              </div>
            )}
            {profileLoading ? (
              <ListRowSkeleton count={3} />
            ) : (
              <>
                <form onSubmit={handleProfileRequest} className="ptm-form-stack">
                  <label className="ptm-label">Residence / hostel
                    <select className="ptm-input" value={profileDraft.hostel_block} onChange={(e) => setProfileDraft((current) => ({ ...current, hostel_block: e.target.value, wing: '', room: '' }))} required>
                      {profileHostelOptions.map((hostel) => <option key={hostel.hostel_id} value={hostel.name}>{hostel.name}</option>)}
                      <option value="Day Scholar">Day Scholar</option>
                    </select>
                  </label>
                  {!profileIsDayScholar && (
                    <div className="ptm-grid-2">
                      <label className="ptm-label">Wing
                        <select className="ptm-input" value={profileSelectedWing} onChange={(e) => setProfileDraft((current) => ({ ...current, wing: e.target.value }))} required>
                          {profileWings.map((wing) => <option key={wing} value={wing}>{wing}</option>)}
                        </select>
                      </label>
                      <label className="ptm-label">Room number
                        <input className="ptm-input" value={profileDraft.room} onChange={(e) => setProfileDraft((current) => ({ ...current, room: e.target.value }))} maxLength={20} required />
                      </label>
                    </div>
                  )}
                  <label className="ptm-label">Mobile number
                    <input className="ptm-input" type="tel" autoComplete="tel" value={profileDraft.phone} onChange={(e) => setProfileDraft((current) => ({ ...current, phone: e.target.value }))} required />
                  </label>
                  <p className="text-xs text-[var(--text-secondary)]">Hostel, room, and wing changes require Warden approval. Your parent/guardian number ({safeUser.guardian_phone || 'Not provided'}) is managed by your Warden.</p>
                  <button type="submit" className="w-full min-h-[44px] rounded-xl bg-[#0F172A] dark:bg-emerald-500 text-white dark:text-slate-950 font-semibold text-xs" disabled={profileSubmitting || profileRequests.some((item) => item.status === 'Pending')}>
                    {profileSubmitting ? 'Sending request…' : profileRequests.some((item) => item.status === 'Pending') ? 'Request pending warden approval' : 'Send request to warden'}
                  </button>
                </form>
                <div className="ptm-section-title mt-5">Request history</div>
                {profileRequests.length === 0 ? (
                  <div className="text-xs text-[var(--text-secondary)]">No profile change requests yet.</div>
                ) : (
                  <div className="ptm-list">
                    {profileRequests.map((item) => (
                      <div className="ptm-list-row" key={item.request_id}>
                        <div className="ptm-list-main">
                          <div className="ptm-list-title">{item.status} · {new Date(item.created_at).toLocaleDateString()}</div>
                          <div className="ptm-list-sub">
                            {Object.entries(item.requested_changes || {}).map(([field, value]) => `${field}: ${value}`).join(' · ')}
                          </div>
                          {item.review_remark && <div className="ptm-list-sub">Warden note: {item.review_remark}</div>}
                        </div>
                        <span className="ptm-status-badge">{item.status}</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>

        </div>
      )}
    </div>
  );
}
