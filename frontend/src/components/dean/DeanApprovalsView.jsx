import React from 'react';
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  Clock,
  ExternalLink,
  Image,
  MapPin,
  Megaphone,
  Mic,
  Ticket,
  Trash2,
  Users,
  Wallet,
  Wrench,
} from 'lucide-react';
import { safeExternalUrl } from '../../utils/html';

export default function DeanApprovalsView({
  showCampusLife,
  page,
  setPage,
  previousPage,
  events,
  pendingEvents,
  selectedEvent,
  notices,
  pendingNotices,
  selectedNotice,
  setSelectedNotice,
  checkTimeClash,
  openEventPage,
  handleApproveEvent,
  handleDeleteEvent,
  handleApproveNotice,
  handleDeleteNotice,
}) {
  if (!showCampusLife) return null;

  return (
    <>
      {/* ==========================================
          4. APPROVE EVENTS QUEUE
          ========================================== */}
      {page === 'event_approvals' && (
        <div>
          <div className="ptm-drill-header">
            <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
            <h1 className="ptm-page-title">Pending Event Requisitions ({pendingEvents.length})</h1>
            <p className="ptm-page-sub">Click any event to inspect its full requisition dossier and automated time-clash audit.</p>
          </div>

          <div className="ptm-card">
            {pendingEvents.length === 0 ? (
              <div className="ptm-list-sub" style={{ textAlign: 'center', padding: '24px' }}>
                All pending club event proposals have been reviewed.
              </div>
            ) : (
              <div className="ptm-list">
                {pendingEvents.map((ev) => {
                  const audit = checkTimeClash(ev);
                  return (
                    <div key={ev.event_id} className="ptm-list-row" onClick={() => openEventPage(ev, 'event_approvals')}>
                      <div className="ptm-avatar-pastel"><Clock size={18} /></div>
                      <div className="ptm-list-main">
                        <div className="ptm-list-title">{ev.title}</div>
                        <div className="ptm-list-sub" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong>{ev.club_id}</strong>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><MapPin size={13} /> {ev.venue}</span>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><Calendar size={13} /> {ev.date} ({ev.start_time} - {ev.end_time})</span>
                        </div>
                        <span
                          className="ptm-tag-pill"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            background: audit.clash ? '#FEF3C7' : '#DCFCE7',
                            color: audit.clash ? '#92400E' : '#166534'
                          }}
                        >
                          {audit.clash ? <><AlertCircle size={12} /> Time Overlap Detected</> : <><CheckCircle2 size={12} /> Slot Clear</>}
                        </span>
                      </div>
                      <span className="ptm-status-badge" style={{ background: '#FEF3C7', color: '#B45309' }}>
                        Open Dossier ›
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="ptm-card">
            <div className="ptm-section-title">Recently Approved / Active Campus Events</div>
            <div className="ptm-list">
              {events
                .filter((e) => e.status !== 'Pending Dean Approval')
                .map((ev) => (
                  <div key={ev.event_id} className="ptm-list-row" onClick={() => openEventPage(ev, 'event_approvals')}>
                    <div className="ptm-avatar-pastel"><Ticket size={18} /></div>
                    <div className="ptm-list-main">
                      <div className="ptm-list-title">{ev.title}</div>
                      <div className="ptm-list-sub" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span>{ev.club_id}</span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><MapPin size={13} /> {ev.venue}</span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><Calendar size={13} /> {ev.date}</span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><Users size={13} /> {ev.rsvps?.length || 0} Attending</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="ptm-btn-danger"
                      style={{ width: 'auto', padding: '6px 12px', fontSize: '11px', marginRight: '8px', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                      onClick={(e) => handleDeleteEvent(ev.event_id, e)}
                    >
                      <Trash2 size={13} /> Delete
                    </button>
                    <span
                      className="ptm-status-badge"
                      style={{
                        background: ev.status === 'Approved' ? '#DCFCE7' : '#FEE2E2',
                        color: ev.status === 'Approved' ? '#15803D' : '#B91C1C'
                      }}
                    >
                      {ev.status} ›
                    </span>
                  </div>
                ))}
            </div>
          </div>
        </div>
      )}

      {/* ==========================================
          5. FULL EVENT REQUISITION DOSSIER (DARPAN VIEW)
          ========================================== */}
      {page === 'event_detail' && selectedEvent && (
        <div>
          <div className="ptm-drill-header">
            <button className="ptm-back-btn" onClick={() => setPage(previousPage || 'event_approvals')}>←</button>
            <span className="ptm-tag-pill">{selectedEvent.event_id} • {selectedEvent.status}</span>
            <h1 className="ptm-page-title">{selectedEvent.title}</h1>
            <p className="ptm-page-sub">Submitted by {selectedEvent.club_id}</p>
          </div>

          {selectedEvent.image_url && (
            <div className="ptm-card" style={{ padding: '12px', overflow: 'hidden' }}>
              <img
                src={selectedEvent.image_url}
                alt={selectedEvent.title}
                style={{ width: '100%', maxHeight: '320px', objectFit: 'cover', borderRadius: '12px' }}
                onError={(e) => {
                  e.target.style.display = 'none';
                }}
              />
            </div>
          )}

          <div className="ptm-card">
            <div className="ptm-section-title">Event Requisition Dossier</div>
            <p style={{ whiteSpace: 'pre-line', color: '#1F2937', marginBottom: '14px', lineHeight: 1.55 }}>
              {selectedEvent.description}
            </p>

            {(() => {
              const audit = checkTimeClash(selectedEvent);
              return (
                <div
                  style={{
                    background: audit.clash ? '#FEF3C7' : '#DCFCE7',
                    border: `1px solid ${audit.clash ? '#FCD34D' : '#86EFAC'}`,
                    color: audit.clash ? '#92400E' : '#166534',
                    padding: '12px 14px',
                    borderRadius: '10px',
                    fontWeight: 700,
                    fontSize: '13px',
                    marginBottom: '16px'
                  }}
                >
                  {audit.text}
                </div>
              );
            })()}

            <div className="ptm-list">
              <div className="ptm-list-row">
                <div className="ptm-list-main">
                  <div className="ptm-list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><MapPin size={15} color="#002970" /> Venue</div>
                  <div className="ptm-list-sub">{selectedEvent.venue}</div>
                </div>
              </div>
              <div className="ptm-list-row">
                <div className="ptm-list-main">
                  <div className="ptm-list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Calendar size={15} color="#002970" /> Date &amp; Timing</div>
                  <div className="ptm-list-sub">
                    {selectedEvent.date} ({selectedEvent.start_time} to {selectedEvent.end_time})
                  </div>
                </div>
              </div>
              <div className="ptm-list-row">
                <div className="ptm-list-main">
                  <div className="ptm-list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Wallet size={15} color="#002970" /> Estimated Budget &amp; Funding</div>
                  <div className="ptm-list-sub">
                    Budget: {selectedEvent.budget || 'Not Specified'} • Source: {selectedEvent.funding_source || 'Institute / Self'}
                  </div>
                </div>
              </div>
              <div className="ptm-list-row">
                <div className="ptm-list-main">
                  <div className="ptm-list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Mic size={15} color="#002970" /> Chief Guest / Speakers</div>
                  <div className="ptm-list-sub">{selectedEvent.chief_guest || 'None'}</div>
                </div>
              </div>
              <div className="ptm-list-row">
                <div className="ptm-list-main">
                  <div className="ptm-list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Users size={15} color="#002970" /> Expected Crowd &amp; Live RSVPs</div>
                  <div className="ptm-list-sub">
                    Expected: {selectedEvent.expected_attendance || '100+'} • Confirmed Student RSVPs: {selectedEvent.rsvps?.length || 0}
                  </div>
                </div>
              </div>
              <div className="ptm-list-row">
                <div className="ptm-list-main">
                  <div className="ptm-list-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Wrench size={15} color="#002970" /> Logistics &amp; Permissions Needed</div>
                  <div className="ptm-list-sub">{selectedEvent.logistics_needs || selectedEvent.logistics || 'Standard Venue Setup'}</div>
                </div>
              </div>
            </div>

            <div className="ptm-form-stack" style={{ marginTop: '14px' }}>
              {safeExternalUrl(selectedEvent.image_url) && (
                <a
                  href={safeExternalUrl(selectedEvent.image_url)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ptm-btn-secondary"
                  style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, textDecoration: 'none' }}
                >
                  <Image size={15} /> Open Event Poster / Google Drive Attachment <ExternalLink size={14} />
                </a>
              )}
              {safeExternalUrl(selectedEvent.registration_link) && (
                <a
                  href={safeExternalUrl(selectedEvent.registration_link)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ptm-btn-secondary"
                  style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, textDecoration: 'none' }}
                >
                  <ExternalLink size={15} /> View Registration / Google Form Link
                </a>
              )}
            </div>

            <div className="ptm-grid-2" style={{ marginTop: '18px' }}>
              <button
                className="ptm-btn-primary"
                onClick={() => handleApproveEvent(selectedEvent.event_id, 'Approved')}
              >
                Approve Event Proposal
              </button>
              <button
                className="ptm-btn-danger"
                onClick={() => handleApproveEvent(selectedEvent.event_id, 'Disapproved')}
              >
                Disapprove Request
              </button>
            </div>

            <button
              type="button"
              className="ptm-btn-danger"
              style={{ marginTop: '10px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}
              onClick={(e) => handleDeleteEvent(selectedEvent.event_id, e)}
            >
              <Trash2 size={15} /> Permanently Delete Event from Portal
            </button>
          </div>
        </div>
      )}

      {/* ==========================================
          6. APPROVE NOTICES QUEUE & DETAIL VIEW
          ========================================== */}
      {page === 'notice_approvals' && (
        <div>
          <div className="ptm-drill-header">
            <button className="ptm-back-btn" onClick={() => setPage('home')}>←</button>
            <h1 className="ptm-page-title">Campus Notice Approvals ({pendingNotices.length} Pending)</h1>
          </div>

          <div className="ptm-card">
            <div className="ptm-section-title">Pending Dean Approval</div>
            {pendingNotices.length === 0 ? (
              <div className="ptm-list-sub">No pending notices waiting for approval.</div>
            ) : (
              <div className="ptm-list">
                {pendingNotices.map((n) => (
                  <div
                    key={n.notice_id}
                    className="ptm-list-row"
                    onClick={() => {
                      setSelectedNotice(n);
                      setPage('notice_detail');
                    }}
                  >
                    <div className="ptm-avatar-pastel"><Megaphone size={18} /></div>
                    <div className="ptm-list-main">
                      <div className="ptm-list-title">{n.title}</div>
                      <div className="ptm-list-sub">
                        {n.club_id} • Target: {n.target_year} ({n.target_branch})
                      </div>
                    </div>
                    <button
                      type="button"
                      className="ptm-btn-primary"
                      style={{ width: 'auto', padding: '6px 14px', fontSize: '12px' }}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleApproveNotice(n.notice_id, 'Approved');
                      }}
                    >
                      ✓ Approve
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="ptm-card">
            <div className="ptm-section-title">Published Campus Notices ({notices.length})</div>
            <div className="ptm-list">
              {notices.map((n) => (
                <div
                  key={n.notice_id}
                  className="ptm-list-row"
                  onClick={() => {
                    setSelectedNotice(n);
                    setPage('notice_detail');
                  }}
                >
                  <div className="ptm-avatar-pastel"><Megaphone size={18} /></div>
                  <div className="ptm-list-main">
                    <div className="ptm-list-title">{n.title}</div>
                    <div className="ptm-list-sub">
                      {n.club_id} • {n.status} • {n.created_at}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="ptm-btn-danger"
                    style={{ width: 'auto', padding: '6px 12px', fontSize: '11px' }}
                    onClick={(e) => handleDeleteNotice(n.notice_id, e)}
                  >
                    🗑️ Delete
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {page === 'notice_detail' && selectedNotice && (
        <div>
          <div className="ptm-drill-header">
            <button className="ptm-back-btn" onClick={() => setPage('notice_approvals')}>←</button>
            <span className="ptm-tag-pill">{selectedNotice.club_id} • {selectedNotice.status}</span>
            <h1 className="ptm-page-title">{selectedNotice.title}</h1>
          </div>
          <div className="ptm-card">
            <p style={{ whiteSpace: 'pre-line', marginBottom: '14px' }}>{selectedNotice.message}</p>
            <div className="ptm-list-sub" style={{ marginBottom: '14px' }}>
              🎯 <strong>Target Audience:</strong> {selectedNotice.target_year} • {selectedNotice.target_branch}
            </div>
            <div className="ptm-grid-2">
              <button className="ptm-btn-primary" onClick={() => handleApproveNotice(selectedNotice.notice_id, 'Approved')}>
                ✓ Approve Notice
              </button>
              <button className="ptm-btn-danger" onClick={() => handleApproveNotice(selectedNotice.notice_id, 'Disapproved')}>
                ✕ Disapprove
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
