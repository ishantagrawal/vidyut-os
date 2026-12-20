import React from 'react';
import {
  Camera,
  ChevronRight,
  Plus,
  Trash2,
} from 'lucide-react';
import { ListRowSkeleton } from '../SkeletonLoader';
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '../ui/primitives';

export function StudentComplaintsSection({
  page,
  setPage,
  dataLoading,
  complaints,
  departments,
  category,
  setCategory,
  summary,
  setSummary,
  description,
  setDescription,
  attachedPhotoName,
  setAttachedPhotoName,
  submitting,
  deletingTicketId,
  complaintFilter,
  setComplaintFilter,
  handleCreateComplaint,
  handleDeleteComplaint,
  onOpenTicketDrawer,
  selectedTicket,
  showGrievances,
  isDayScholar,
}) {
  const isResolved = (ticket) => /completed|resolved|closed/i.test(ticket.status || '');
  const isInProgress = (ticket) => /progress|assigned|awaiting/i.test(ticket.status || '');

  return (
    <>
      {showGrievances && !isDayScholar && (page === 'new_complaint' || page === 'my_complaints') && (() => {
        const filteredTickets = complaints.filter((ticket) => {
          if (complaintFilter === 'Resolved') return isResolved(ticket);
          if (complaintFilter === 'In Progress') return isInProgress(ticket);
          return !isResolved(ticket) && !isInProgress(ticket);
        });

        return (
          <div className="flex flex-col gap-4 pt-1">
            {page === 'new_complaint' ? (
              <form
                onSubmit={handleCreateComplaint}
                className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 flex flex-col gap-3"
              >
                <div>
                  <label className="block text-[13px] font-medium text-[var(--text-secondary)] mb-1.5" htmlFor="student-complaint-category">
                    Department
                  </label>
                  <select
                    id="student-complaint-category"
                    className="ptm-input w-full"
                    value={category}
                    onChange={(event) => setCategory(event.target.value)}
                  >
                    {departments.map((department) => (
                      <option key={department.id} value={department.id}>{department.title}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[13px] font-medium text-[var(--text-secondary)] mb-1.5" htmlFor="student-complaint-summary">
                    Issue title
                  </label>
                  <input
                    id="student-complaint-summary"
                    type="text"
                    className="ptm-input w-full"
                    placeholder="What needs attention?"
                    value={summary}
                    onChange={(event) => setSummary(event.target.value)}
                    required
                  />
                </div>

                <div>
                  <label className="block text-[13px] font-medium text-[var(--text-secondary)] mb-1.5" htmlFor="student-complaint-description">
                    Description
                  </label>
                  <textarea
                    id="student-complaint-description"
                    rows="3"
                    className="ptm-input w-full resize-y"
                    placeholder="Describe the issue"
                    value={description}
                    onChange={(event) => setDescription(event.target.value)}
                    required
                  />
                </div>

                {!attachedPhotoName ? (
                  <button
                    type="button"
                    onClick={() => setAttachedPhotoName(`IMG_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}_HOSTEL.jpg`)}
                    className="inline-flex min-h-10 items-center justify-center gap-2 rounded-xl border border-[var(--border-subtle)] px-3 text-[13px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)]"
                  >
                    <Camera className="h-4 w-4" strokeWidth={1.75} />
                    <span>Add photo (optional)</span>
                  </button>
                ) : (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] px-3 py-2">
                    <span className="min-w-0 truncate text-[13px] text-[var(--text-primary)]">{attachedPhotoName}</span>
                    <button
                      type="button"
                      onClick={() => setAttachedPhotoName('')}
                      aria-label="Remove attached photo"
                      className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
                    >
                      <Trash2 className="h-4 w-4" strokeWidth={1.75} />
                    </button>
                  </div>
                )}

                <button
                  type="submit"
                  className="w-full min-h-[var(--ctl-md)] rounded-[var(--radius-md)] bg-[var(--vidyut-primary)] text-[var(--accent-primary-ink)] font-semibold text-sm disabled:opacity-55"
                  disabled={submitting}
                >
                  {submitting ? 'Submitting…' : 'Submit'}
                </button>
              </form>
            ) : (
              <div className="flex flex-col gap-4">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-[var(--text-primary)]">Your complaints</h2>
                    <p className="mt-0.5 text-xs text-[var(--text-secondary)]">Track open and resolved requests</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPage('new_complaint')}
                    className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-full bg-emerald-600 px-3.5 text-[13px] font-semibold text-white transition hover:bg-emerald-700"
                  >
                    <Plus size={17} strokeWidth={1.75} />
                    <span>New</span>
                  </button>
                </div>

                <div className="grid grid-cols-3 gap-1 rounded-xl bg-[var(--bg-elevated)] p-1" role="tablist" aria-label="Complaint status">
                  {['Open', 'In Progress', 'Resolved'].map((filter) => (
                    <button
                      key={filter}
                      type="button"
                      role="tab"
                      aria-selected={complaintFilter === filter}
                      onClick={() => setComplaintFilter(filter)}
                      className={`min-w-0 rounded-lg px-1.5 py-2 text-[11px] transition ${
                        complaintFilter === filter
                          ? 'bg-[var(--bg-surface)] font-semibold text-[var(--text-primary)] shadow-sm'
                          : 'font-medium text-[var(--text-secondary)]'
                      }`}
                    >
                      {filter}
                    </button>
                  ))}
                </div>

                {dataLoading && complaints.length === 0 ? (
                  <ListRowSkeleton count={3} />
                ) : filteredTickets.length === 0 ? (
                  <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-sm text-[var(--text-secondary)]">
                    No {complaintFilter.toLowerCase()} complaints.
                  </div>
                ) : (
                  <div className="flex flex-col gap-2.5">
                    {filteredTickets.map((ticket) => {
                      const resolved = isResolved(ticket);
                      const inProgress = isInProgress(ticket);
                      const pillClass = resolved
                        ? 'bg-[var(--status-ok-bg)] text-[var(--status-ok-text)]'
                        : inProgress
                          ? 'bg-[var(--status-info-bg)] text-[var(--status-info-text)]'
                          : 'bg-[var(--status-warn-bg)] text-[var(--status-warn-text)]';

                      return (
                        <div
                          key={ticket.ticket_id}
                          role="button"
                          tabIndex={0}
                          onClick={() => onOpenTicketDrawer(ticket)}
                          onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') onOpenTicketDrawer(ticket); }}
                          className="flex cursor-pointer flex-col gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 text-left transition hover:border-slate-300 dark:hover:border-slate-700"
                        >
                          <div className="flex w-full items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1.5 truncate">
                              <span className="text-xs font-medium tabular-nums text-[var(--text-primary)]">#{ticket.ticket_id}</span>
                              <span className="truncate text-xs text-[var(--text-secondary)]">· {ticket.routed_to || ticket.category}</span>
                            </div>
                            <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${pillClass}`}>
                              {ticket.syncing ? 'Sending…' : ticket.status}
                            </span>
                          </div>
                          <p className="text-sm font-medium leading-snug text-[var(--text-primary)]">{ticket.summary}</p>
                          <div className="flex w-full items-center justify-between text-[11px] text-[var(--text-secondary)]">
                            <span className="tabular-nums">Logged {ticket.created_at}</span>
                            <div className="flex items-center gap-2">
                              {['SUBMITTED', 'Pending'].includes(ticket.status) && !ticket.syncing && (
                                <button
                                  type="button"
                                  onClick={(event) => handleDeleteComplaint(ticket.ticket_id, event)}
                                  disabled={deletingTicketId === ticket.ticket_id || submitting}
                                  className="inline-flex items-center gap-1 font-medium text-rose-600 dark:text-rose-400"
                                >
                                  <Trash2 size={14} strokeWidth={1.75} />
                                  <span>{deletingTicketId === ticket.ticket_id ? 'Deleting…' : 'Delete'}</span>
                                </button>
                              )}
                              <span className="font-medium text-emerald-700 dark:text-emerald-400">Details</span>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {showGrievances && page === 'ticket_detail' && selectedTicket && (
        <div>
          <div className="mb-3">
            <span className="ptm-tag-pill tabular-nums">#{selectedTicket.ticket_id}</span>
          </div>
          <div className="ptm-card">
            <p>{selectedTicket.description}</p>
            <div className="ptm-list">
              <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title">1. SUBMITTED</div><div className="ptm-list-sub">{selectedTicket.created_at} • Routed to {selectedTicket.routed_to}</div></div></div>
              <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title">2. IN_PROGRESS</div><div className="ptm-list-sub">{selectedTicket.staff_remark || 'Assigned to hostel maintenance wing'}</div></div></div>
              <div className="ptm-list-row"><div className="ptm-list-main"><div className="ptm-list-title">3. RESOLVED</div><div className="ptm-list-sub">Current status: {selectedTicket.status}{selectedTicket.resolved_at ? ` • ${selectedTicket.resolved_at}` : ''}</div></div></div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export function StudentTicketDrawer({
  ticketDrawerItem,
  safeUser,
  onClose,
  onOpenFullTicket,
}) {
  return (
    <Drawer open={Boolean(ticketDrawerItem)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle className="tabular-nums">#{ticketDrawerItem?.ticket_id} · {ticketDrawerItem?.routed_to || ticketDrawerItem?.category}</DrawerTitle>
          <DrawerDescription>{ticketDrawerItem?.summary}</DrawerDescription>
        </DrawerHeader>
        {ticketDrawerItem && (
          <div className="flex flex-col gap-3">
            <div className="p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] text-xs text-[var(--text-secondary)]">
              {ticketDrawerItem.description || ticketDrawerItem.summary}
            </div>
            <div className="flex flex-col gap-3 pl-3 border-l-2 border-emerald-500/40 ml-1">
              <div className="relative pl-3">
                <span className="absolute -left-[19px] top-1 w-2.5 h-2.5 rounded-full bg-emerald-500" />
                <p className="text-xs font-semibold text-[var(--text-primary)]">1. SUBMITTED by {safeUser.full_name || safeUser.user_id}</p>
                <p className="text-[10px] font-mono text-[var(--text-secondary)] mt-0.5 tabular-nums">{ticketDrawerItem.created_at}</p>
              </div>
              <div className="relative pl-3">
                <span className={`absolute -left-[19px] top-1 w-2.5 h-2.5 rounded-full ${!['SUBMITTED', 'Pending'].includes(ticketDrawerItem.status) ? 'bg-emerald-500' : 'bg-slate-400 dark:bg-slate-600'}`} />
                <p className="text-xs font-semibold text-[var(--text-primary)]">2. IN_PROGRESS · {ticketDrawerItem.routed_to || 'Hostel Maintenance'}</p>
                <p className="text-[10px] font-mono text-[var(--text-secondary)] mt-0.5">
                  {ticketDrawerItem.staff_remark || `Status: ${ticketDrawerItem.status}`}
                </p>
              </div>
              {['RESOLVED', 'Completed'].includes(ticketDrawerItem.status) && (
                <div className="relative pl-3">
                  <span className="absolute -left-[19px] top-1 w-2.5 h-2.5 rounded-full bg-emerald-500" />
                  <p className="text-xs font-semibold text-[var(--text-primary)]">3. RESOLVED</p>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => onOpenFullTicket(ticketDrawerItem)}
              className="inline-flex w-full min-h-[40px] items-center justify-center gap-1 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-primary)]"
            >
              Open Full Ticket View <ChevronRight size={14} strokeWidth={1.75} />
            </button>
          </div>
        )}
      </DrawerContent>
    </Drawer>
  );
}
