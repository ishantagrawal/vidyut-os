import React from 'react';
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Clock,
  Image,
  Info,
  MapPin,
  Ticket,
  Users,
} from 'lucide-react';
import { safeExternalUrl } from '../../utils/html';

export default function DeanClubsView({
  showCampusLife,
  page,
  setPage,
  clubs,
  filteredClubs,
  clubSearch,
  setClubSearch,
  selectedClub,
  setSelectedClub,
  clubSubView,
  setClubSubView,
  events,
  openEventPage,
  clubForm,
  setClubForm,
  handleCreateClub,
  institutionEmailDomain,
  monthNames,
  calMonth,
  calYear,
  changeMonth,
  firstDay,
  daysNum,
  selectedDateStr,
  setSelectedDateStr,
}) {
  if (!showCampusLife) return null;

  return (
    <>
      {/* ==========================================
          2. OFFICIAL CLUBS DIRECTORY & DRILL-DOWN
          ========================================== */}
      {page === 'clubs_list' && (
        <div>
          <div className="ptm-drill-header">
            <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
            <div className="ptm-row-between">
              <h1 className="ptm-page-title">Official Student Clubs ({clubs.length})</h1>
              <button className="ptm-btn-secondary" onClick={() => setPage('create_club')}>+ Add Club</button>
            </div>
          </div>

          <div className="ptm-card">
            <input
              type="text"
              className="ptm-input"
              placeholder="Search club by name, code, or faculty advisor..."
              value={clubSearch}
              onChange={(e) => setClubSearch(e.target.value)}
              style={{ marginBottom: '14px', borderRadius: '999px' }}
            />

            <div className="ptm-list">
              {filteredClubs.map((c) => (
                <div
                  key={c.club_id}
                  className="ptm-list-row"
                  onClick={() => {
                    setSelectedClub(c);
                    setClubSubView('hub');
                    setPage('club_detail');
                  }}
                >
                  <div className="ptm-avatar-pastel" style={{ background: '#E0F2FE', color: '#002970' }}>
                    {(c.club_id || 'CL').slice(0, 2)}
                  </div>
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">{c.name} ({c.club_id})</div>
                    <div className="ptm-list-sub">{c.mission}</div>
                    <span className="ptm-tag-pill">Faculty Advisor: {c.faculty_advisor || 'SAC'}</span>
                  </div>
                  <span>›</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ==========================================
          3. SINGLE CLUB HUB (EVENTS, MEMBERS, GALLERY, INFO)
          ========================================== */}
      {page === 'club_detail' && selectedClub && (
        <div>
          <div className="ptm-drill-header">
            <button
              className="ptm-back-btn"
              onClick={() => (clubSubView !== 'hub' ? setClubSubView('hub') : setPage('clubs_list'))}
            >
              ←
            </button>
            <span className="ptm-tag-pill">{selectedClub.club_id} • OFFICIAL SAC CHAPTER</span>
            <h1 className="ptm-page-title">{selectedClub.name}</h1>
            <p className="ptm-page-sub">{selectedClub.mission}</p>
          </div>

          <div className="ptm-card">
            <div className="ptm-icon-grid">
              <button className="ptm-icon-tile" onClick={() => setClubSubView('hub')}>
                <div className="ptm-icon-circle"><Ticket size={20} /></div>
                <span className="ptm-icon-label">Club Events</span>
              </button>
              <button className="ptm-icon-tile" onClick={() => setClubSubView('members')}>
                <div className="ptm-icon-circle"><Users size={20} /></div>
                <span className="ptm-icon-label">Committee ({selectedClub.members?.length || 0})</span>
              </button>
              <button className="ptm-icon-tile" onClick={() => setClubSubView('gallery')}>
                <div className="ptm-icon-circle"><Image size={20} /></div>
                <span className="ptm-icon-label">Media Links ({selectedClub.gallery?.length || 0})</span>
              </button>
              <button className="ptm-icon-tile" onClick={() => setClubSubView('info')}>
                <div className="ptm-icon-circle"><Info size={20} /></div>
                <span className="ptm-icon-label">Advisor & Info</span>
              </button>
            </div>
          </div>

          {clubSubView === 'hub' && (
            <div className="ptm-card">
              <div className="ptm-section-title">All Events Submitted by {selectedClub.club_id}</div>
              <div className="ptm-list">
                {events.filter((e) => (e.club_id || '').toUpperCase() === selectedClub.club_id.toUpperCase()).length === 0 ? (
                  <div className="ptm-list-sub">No events submitted by this club yet.</div>
                ) : (
                  events
                    .filter((e) => (e.club_id || '').toUpperCase() === selectedClub.club_id.toUpperCase())
                    .map((ev) => (
                      <div key={ev.event_id} className="ptm-list-row" onClick={() => openEventPage(ev, 'club_detail')}>
                        <div className="ptm-avatar-pastel"><Calendar size={18} /></div>
                        <div className="ptm-list-main">
                          <div className="ptm-list-title">{ev.title}</div>
                          <div className="ptm-list-sub" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><MapPin size={13} /> {ev.venue}</span>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><Calendar size={13} /> {ev.date} ({ev.start_time} - {ev.end_time})</span>
                          </div>
                          <span className="ptm-tag-pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><Users size={12} /> {ev.rsvps?.length || 0} RSVPs</span>
                        </div>
                        <span
                          className="ptm-status-badge"
                          style={{
                            background: ev.status === 'Approved' ? '#DCFCE7' : '#FEF3C7',
                            color: ev.status === 'Approved' ? '#15803D' : '#B45309'
                          }}
                        >
                          {ev.status} ›
                        </span>
                      </div>
                    ))
                )}
              </div>
            </div>
          )}

          {clubSubView === 'members' && (
            <div className="ptm-card">
              <div className="ptm-section-title">Student Committee Members</div>
              {(!selectedClub.members || selectedClub.members.length === 0) ? (
                <div className="ptm-list-sub">No committee members listed yet.</div>
              ) : (
                <div className="ptm-list">
                  {selectedClub.members.map((m, idx) => (
                    <div key={idx} className="ptm-list-row">
                      <div className="ptm-avatar-pastel">{(m.name || 'MB').slice(0, 2)}</div>
                      <div className="ptm-list-main">
                        <div className="ptm-list-title">{m.name}</div>
                        <div className="ptm-list-sub">Roll No: {m.roll}</div>
                      </div>
                      <span className="ptm-tag-pill">{m.position}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {clubSubView === 'gallery' && (
            <div className="ptm-card">
              <div className="ptm-section-title">Club Media & Google Drive Archives</div>
              {(!selectedClub.gallery || selectedClub.gallery.length === 0) ? (
                <div className="ptm-list-sub">No media links uploaded yet.</div>
              ) : (
                <div className="ptm-list">
                  {selectedClub.gallery.map((g, idx) => {
                    const safeMediaUrl = safeExternalUrl(g.media_url);
                    return (
                      <div key={idx} className="ptm-list-row">
                        <div className="ptm-avatar-pastel"><Image size={18} /></div>
                        <div className="ptm-list-main">
                          <div className="ptm-list-title">{g.caption}</div>
                          <div className="ptm-list-sub">{g.timestamp}</div>
                        </div>
                        {safeMediaUrl && (
                          <a
                            href={safeMediaUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="ptm-btn-secondary"
                            style={{ textDecoration: 'none', width: 'auto', padding: '6px 12px' }}
                          >
                            Open Drive ↗
                          </a>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {clubSubView === 'info' && (
            <div className="ptm-card">
              <div className="ptm-section-title">Governance & Faculty Oversight</div>
              <div className="ptm-list">
                <div className="ptm-list-row">
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">Faculty Advisor</div>
                    <div className="ptm-list-sub">{selectedClub.faculty_advisor || 'Assigned by Dean SW'}</div>
                  </div>
                </div>
                <div className="ptm-list-row">
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">Student Head Coordinator</div>
                    <div className="ptm-list-sub">{selectedClub.head_coordinator || 'Club Secretary'}</div>
                  </div>
                </div>
                {selectedClub.extra_dean_info && (
                  <div className="ptm-list-row">
                    <div className="ptm-list-main">
                      <div className="ptm-list-title">Additional Notes for Dean SW</div>
                      <div className="ptm-list-sub">{selectedClub.extra_dean_info}</div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ==========================================
          7. CREATE NEW OFFICIAL SAC CLUB
          ========================================== */}
      {page === 'create_club' && (
        <div>
          <div className="ptm-drill-header">
            <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
            <h1 className="ptm-page-title">Register New Official Club</h1>
            <p className="ptm-page-sub">Creates an official club login & directory listing immediately.</p>
          </div>
          <div className="ptm-card">
            <form onSubmit={handleCreateClub} className="ptm-form-stack">
              <div>
                <label className="ptm-label">Club Short Code / Login ID</label>
                <input
                  type="text"
                  className="ptm-input"
                  placeholder="e.g. CHRD, CES, ACM, DRISHTI"
                  value={clubForm.club_id}
                  onChange={(e) => setClubForm({ ...clubForm, club_id: e.target.value.toUpperCase() })}
                  required
                />
              </div>
              <div>
                <label className="ptm-label">Full Official Club Name</label>
                <input
                  type="text"
                  className="ptm-input"
                  placeholder="e.g. Center for Human Resource Development"
                  value={clubForm.name}
                  onChange={(e) => setClubForm({ ...clubForm, name: e.target.value })}
                  required
                />
              </div>
              <div>
                <label className="ptm-label">Faculty Advisor Name</label>
                <input
                  type="text"
                  className="ptm-input"
                  placeholder="e.g. Dr. Shweta Shah"
                  value={clubForm.faculty_advisor}
                  onChange={(e) => setClubForm({ ...clubForm, faculty_advisor: e.target.value })}
                />
              </div>
              <div>
                <label className="ptm-label">Student Head Coordinator</label>
                <input
                  type="text"
                  className="ptm-input"
                  placeholder="e.g. Student Secretary Name"
                  value={clubForm.head_coordinator}
                  onChange={(e) => setClubForm({ ...clubForm, head_coordinator: e.target.value })}
                />
              </div>
              <div>
                <label className="ptm-label">Official Club Email</label>
                <input
                  type="email"
                  className="ptm-input"
                  placeholder={`club@${institutionEmailDomain || 'college.edu'}`}
                  value={clubForm.email}
                  onChange={(e) => setClubForm({ ...clubForm, email: e.target.value })}
                />
              </div>
              <div>
                <label className="ptm-label">Club Mission / Description</label>
                <textarea
                  rows="2"
                  className="ptm-input"
                  placeholder="Short description of club activities..."
                  value={clubForm.mission}
                  onChange={(e) => setClubForm({ ...clubForm, mission: e.target.value })}
                />
              </div>
              <button type="submit" className="ptm-btn-primary">+ Create Official Club</button>
            </form>
          </div>
        </div>
      )}

      {/* ==========================================
          10. INTERACTIVE EVENT CALENDAR
          ========================================== */}
      {page === 'calendar' && (
        <div>
          <div className="ptm-drill-header">
            <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
            <h1 className="ptm-page-title">Campus Master Event Calendar</h1>
          </div>

          <div className="ptm-card">
            <div className="ptm-row-between" style={{ marginBottom: '14px' }}>
              <button className="ptm-btn-secondary" onClick={() => changeMonth(-1)} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <ChevronLeft size={15} /> Prev
              </button>
              <h3 style={{ margin: 0 }}>{monthNames[calMonth]} {calYear}</h3>
              <button className="ptm-btn-secondary" onClick={() => changeMonth(1)} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                Next <ChevronRight size={15} />
              </button>
            </div>

            <div className="ptm-cal-grid">
              {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => (
                <div key={d} className="ptm-cal-weekday">{d}</div>
              ))}
              {Array.from({ length: firstDay }).map((_, i) => (
                <div key={`e-${i}`} className="ptm-cal-cell empty" />
              ))}
              {Array.from({ length: daysNum }).map((_, i) => {
                const dayNum = i + 1;
                const dateStr = `${calYear}-${String(calMonth + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
                const dayEvents = events.filter((e) => e.date === dateStr);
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
                    {dayEvents.length > 0 && (
                      <div className="ptm-cal-event-chip">{dayEvents[0].title}</div>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="ptm-card">
            <div className="ptm-section-title">Scheduled Events on {selectedDateStr}</div>
            {events.filter((e) => e.date === selectedDateStr).length === 0 ? (
              <div className="ptm-list-sub">No events scheduled on this date.</div>
            ) : (
              <div className="ptm-list">
                {events
                  .filter((e) => e.date === selectedDateStr)
                  .map((ev) => (
                    <div key={ev.event_id} className="ptm-list-row" onClick={() => openEventPage(ev, 'calendar')}>
                      <div className="ptm-avatar-pastel"><Ticket size={18} /></div>
                      <div className="ptm-list-main">
                        <div className="ptm-list-title">{ev.title} ({ev.club_id})</div>
                        <div className="ptm-list-sub" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><MapPin size={13} /> {ev.venue}</span>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><Clock size={13} /> {ev.start_time} - {ev.end_time}</span>
                          <span>• {ev.status}</span>
                        </div>
                      </div>
                      <span>›</span>
                    </div>
                  ))}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
