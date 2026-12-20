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
import { StatusPill } from '../ui/DesignSystem';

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
            <h1 className="ptm-page-title tabular-nums">Pending Event Requisitions ({pendingEvents.length})</h1>
            <p className="ptm-page-sub">Inspect event requisitions and time-clash audits.</p>
          </div>

          <div className="ptm-card">
            {pendingEvents.length === 0 ? (
              <div className="ptm-list-sub p-6 text-center">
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
                        <div className="ptm-list-sub flex items-center gap-2 flex-wrap tabular-nums">
                          <strong>{ev.club_id}</strong>
                          <span className="inline-flex items-center gap-1"><MapPin size={13} /> {ev.venue}</span>
                          <span className="inline-flex items-center gap-1"><Calendar size={13} /> {ev.date} ({ev.start_time} - {ev.end_time})</span>
                        </div>
                        <StatusPill tone={audit.clash ? 'warning' : 'success'} className="mt-1 inline-flex items-center gap-1">
                          {audit.clash ? <><AlertCircle size={12} /> Time Overlap Detected</> : <><CheckCircle2 size={12} /> Slot Clear</>}
                        </StatusPill>
                      </div>
                      <StatusPill tone="warning">Open Dossier ›</StatusPill>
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
                      <div className="ptm-list-sub flex items-center gap-2 flex-wrap tabular-nums">
                        <span>{ev.club_id}</span>
                        <span className="inline-flex items-center gap-1"><MapPin size={13} /> {ev.venue}</span>
                        <span className="inline-flex items-center gap-1"><Calendar size={13} /> {ev.date}</span>
                        <span className="inline-flex items-center gap-1"><Users size={13} /> {ev.rsvps?.length || 0} Attending</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="ptm-btn-danger !w-auto px-3 py-1.5 text-[11px] mr-2 inline-flex items-center gap-1"
                      onClick={(e) => handleDeleteEvent(ev.event_id, e)}
                    >
                      <Trash2 size={13} /> Delete
                    </button>
                    {ev.status === 'Approved' ? (
                      <StatusPill tone="success">{ev.status} ›</StatusPill>
                    ) : (
                      <span className="ptm-status-badge bg-[var(--status-danger-bg)] text-[var(--status-danger-text)] border border-[var(--status-danger-border)]">
                        {ev.status} ›
                      </span>
                    )}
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
            <span className="ptm-tag-pill tabular-nums">{selectedEvent.event_id} • {selectedEvent.status}</span>
            <h1 className="ptm-page-title">{selectedEvent.title}</h1>
            <p className="ptm-page-sub">Submitted by {selectedEvent.club_id}</p>
          </div>

          {selectedEvent.image_url && (
            <div className="ptm-card p-3 overflow-hidden">
              <img
                src={selectedEvent.image_url}
                alt={selectedEvent.title}
                className="w-full max-h-80 object-cover rounded-[var(--radius-md)]"
                onError={(e) => {
                  e.target.style.display = 'none';
                }}
              />
            </div>
          )}

          <div className="ptm-card">
            <div className="ptm-section-title">Event Requisition Dossier</div>
            <p className="whitespace-pre-line text-[var(--vidyut-ink)] mb-3.5 leading-relaxed">
              {selectedEvent.description}
            </p>

            {(() => {
              const audit = checkTimeClash(selectedEvent);
              return (
                <div
                  className={`px-3.5 py-3 rounded-[var(--radius-md)] border font-bold text-[13px] mb-4 ${
                    audit.clash
                      ? 'bg-[var(--status-warn-bg)] border-[var(--status-warn-border)] text-[var(--status-warn-text)]'
                      : 'bg-[var(--status-ok-bg)] border-[var(--status-ok-border)] text-[var(--status-ok-text)]'
                  }`}
                >
                  {audit.text}
                </div>
              );
            })()}

            <div className="ptm-list">
              <div className="ptm-list-row">
                <div className="ptm-list-main">
                  <div className="ptm-list-title flex items-center gap-1.5"><MapPin size={15} className="text-[var(--vidyut-accent-text)]" /> Venue</div>
                  <div className="ptm-list-sub">{selectedEvent.venue}</div>
                </div>
              </div>
              <div className="ptm-list-row">
                <div className="ptm-list-main">
                  <div className="ptm-list-title flex items-center gap-1.5"><Calendar size={15} className="text-[var(--vidyut-accent-text)]" /> Date &amp; Timing</div>
                  <div className="ptm-list-sub tabular-nums">
                    {selectedEvent.date} ({selectedEvent.start_time} to {selectedEvent.end_time})
                  </div>
                </div>
              </div>
              <div className="ptm-list-row">
                <div className="ptm-list-main">
                  <div className="ptm-list-title flex items-center gap-1.5"><Wallet size={15} className="text-[var(--vidyut-accent-text)]" /> Estimated Budget &amp; Funding</div>
                  <div className="ptm-list-sub tabular-nums">
                    Budget: {selectedEvent.budget || 'Not Specified'} • Source: {selectedEvent.funding_source || 'Institute / Self'}
                  </div>
                </div>
              </div>
              <div className="ptm-list-row">
                <div className="ptm-list-main">
                  <div className="ptm-list-title flex items-center gap-1.5"><Mic size={15} className="text-[var(--vidyut-accent-text)]" /> Chief Guest / Speakers</div>
                  <div className="ptm-list-sub">{selectedEvent.chief_guest || 'None'}</div>
                </div>
              </div>
              <div className="ptm-list-row">
                <div className="ptm-list-main">
                  <div className="ptm-list-title flex items-center gap-1.5"><Users size={15} className="text-[var(--vidyut-accent-text)]" /> Expected Crowd &amp; Live RSVPs</div>
                  <div className="ptm-list-sub tabular-nums">
                    Expected: {selectedEvent.expected_attendance || '100+'} • Confirmed Student RSVPs: {selectedEvent.rsvps?.length || 0}
                  </div>
                </div>
              </div>
              <div className="ptm-list-row">
                <div className="ptm-list-main">
                  <div className="ptm-list-title flex items-center gap-1.5"><Wrench size={15} className="text-[var(--vidyut-accent-text)]" /> Logistics &amp; Permissions Needed</div>
                  <div className="ptm-list-sub">{selectedEvent.logistics_needs || selectedEvent.logistics || 'Standard Venue Setup'}</div>
                </div>
              </div>
            </div>

            <div className="ptm-form-stack mt-3.5">
              {safeExternalUrl(selectedEvent.image_url) && (
                <a
                  href={safeExternalUrl(selectedEvent.image_url)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ptm-btn-secondary inline-flex items-center justify-center gap-1.5 no-underline"
                >
                  <Image size={15} /> Open Event Poster / Google Drive Attachment <ExternalLink size={14} />
                </a>
              )}
              {safeExternalUrl(selectedEvent.registration_link) && (
                <a
                  href={safeExternalUrl(selectedEvent.registration_link)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ptm-btn-secondary inline-flex items-center justify-center gap-1.5 no-underline"
                >
                  <ExternalLink size={15} /> View Registration / Google Form Link
                </a>
              )}
            </div>

            <div className="ptm-grid-2 mt-[18px]">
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
              className="ptm-btn-danger mt-2.5 inline-flex items-center justify-center gap-1.5"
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
            <h1 className="ptm-page-title tabular-nums">Campus Notice Approvals ({pendingNotices.length} Pending)</h1>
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
                      className="ptm-btn-primary !w-auto px-3.5 py-1.5 text-xs"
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
            <div className="ptm-section-title tabular-nums">Published Campus Notices ({notices.length})</div>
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
                    <div className="ptm-list-sub tabular-nums">
                      {n.club_id} • {n.status} • {n.created_at}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="ptm-btn-danger !w-auto px-3 py-1.5 text-[11px]"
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
            <p className="whitespace-pre-line mb-3.5">{selectedNotice.message}</p>
            <div className="ptm-list-sub mb-3.5">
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
