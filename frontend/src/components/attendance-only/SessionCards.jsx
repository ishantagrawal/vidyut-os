import React, { useEffect, useState } from 'react';
import { extractErrorMessage } from '../../utils/errorParser.ts';
import { Button, Icon, StatusPill } from '../ui/DesignSystem';
import { ListRowSkeleton } from '../SkeletonLoader';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '../ui/primitives';
import { requestJson } from './attendanceApi';

export function formatElapsedTimer(createdAt, nowMs) {
  const startedMs = createdAt ? Date.parse(createdAt) : NaN;
  const elapsedSeconds = Number.isFinite(startedMs) ? Math.max(0, Math.floor((nowMs - startedMs) / 1000)) : 0;
  const mins = String(Math.floor(elapsedSeconds / 60)).padStart(2, '0');
  const secs = String(elapsedSeconds % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

export function shortRollTileLabel(rollNo, fallbackIndex) {
  const raw = String(rollNo || '').trim();
  if (!raw) return String(fallbackIndex + 1).padStart(2, '0');
  const trailingDigits = raw.match(/(\d+)$/);
  if (trailingDigits) {
    const parsed = Number.parseInt(trailingDigits[1], 10);
    if (Number.isFinite(parsed)) {
      if (parsed < 100) return String(parsed).padStart(2, '0');
      if (parsed <= 999) return String(parsed);
    }
    return trailingDigits[1].slice(-3);
  }
  return raw.slice(-4);
}

export function SessionCards({ apiUrl, sessions, onClose, onOverride }) {
  const [viewMode, setViewMode] = useState('grid');
  const [rosterFilter, setRosterFilter] = useState('ALL');
  const [rosterSearch, setRosterSearch] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [auditRows, setAuditRows] = useState({});
  const [auditOpen, setAuditOpen] = useState({});
  const [auditLoading, setAuditLoading] = useState({});
  const [auditErrors, setAuditErrors] = useState({});

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const loadAudit = async (session) => {
    if (auditOpen[session.id]) {
      setAuditOpen((current) => ({ ...current, [session.id]: false }));
      return;
    }
    setAuditOpen((current) => ({ ...current, [session.id]: true }));
    if (auditRows[session.id]) return;
    setAuditLoading((current) => ({ ...current, [session.id]: true }));
    setAuditErrors((current) => ({ ...current, [session.id]: '' }));
    try {
      const rows = await requestJson(apiUrl, `/sessions/${encodeURIComponent(session.id)}/audit`);
      setAuditRows((current) => ({ ...current, [session.id]: rows }));
    } catch (loadError) {
      setAuditOpen((current) => ({ ...current, [session.id]: false }));
      setAuditErrors((current) => ({ ...current, [session.id]: extractErrorMessage(loadError) }));
    } finally {
      setAuditLoading((current) => ({ ...current, [session.id]: false }));
    }
  };

  return (
    <div className="av-live-cards-wrap">
      {sessions.map((session) => {
        const students = session.students || [];
        const presentCount = session.present_count ?? students.filter((student) => student.status === 'PRESENT').length;
        const absentStudents = students.filter((student) => student.status !== 'PRESENT');
        const manualCount = students.filter((student) => student.status === 'PRESENT' && student.method === 'MANUAL_OVERRIDE').length;
        const normalizedQuery = rosterSearch.trim().toLowerCase();
        const filteredStudents = students.filter((item) => {
          const isPresent = item.status === 'PRESENT';
          if (rosterFilter === 'PRESENT' && !isPresent) return false;
          if (rosterFilter === 'ABSENT' && isPresent) return false;
          if (!normalizedQuery) return true;
          return (
            String(item.roll_no || '').toLowerCase().includes(normalizedQuery)
            || String(item.student_name || '').toLowerCase().includes(normalizedQuery)
            || String(item.student_id || '').toLowerCase().includes(normalizedQuery)
          );
        });
        const progress = students.length ? Math.round((presentCount / students.length) * 100) : 0;
        const timerText = formatElapsedTimer(session.created_at, nowMs);
        const contextLabel = [
          session.class_group || session.wing_name || session.course_code,
          session.beacon?.name || session.course_title
        ].filter(Boolean).join(' · ');

        return (
          <article className="av-live-session-shell" key={session.id}>
            {viewMode === 'list' ? (
              <>
                <header className="av-live-navy-header">
                  <div className="av-live-navy-top">
                    <div className="inline-flex rounded-full bg-white/10 p-0.5" role="group" aria-label="Session view mode">
                      <button
                        type="button"
                        className={`rounded-full px-3 py-1 text-xs font-semibold transition ${
                          viewMode === 'list' ? 'bg-white text-slate-900' : 'text-white/80'
                        }`}
                        onClick={() => setViewMode('list')}
                      >
                        Manual Grid
                      </button>
                      <button
                        type="button"
                        className={`rounded-full px-3 py-1 text-xs font-semibold transition ${
                          viewMode === 'grid' ? 'bg-white text-slate-900' : 'text-white/80'
                        }`}
                        onClick={() => setViewMode('grid')}
                        aria-label="Switch to roll-number grid view"
                      >
                        Roll Tiles
                      </button>
                    </div>
                    <span className="av-live-timer-pill">
                      <i className="av-live-timer-dot" />
                      Live · <span className="av-tabular">{timerText}</span>
                    </span>
                  </div>
                  <p className="av-live-context-label">{contextLabel || 'Live session'}</p>
                  <div className="av-live-big-counter">
                    <strong className="av-tabular">{presentCount}</strong>
                    <span>/ {students.length} present</span>
                  </div>
                  <div className="av-live-bar-track" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
                    <span style={{ width: `${progress}%` }} />
                  </div>
                </header>

                <div className="av-live-body">
                  <div className="av-live-section-row">
                    <h3>Manual Attendance Roster · <span className="av-tabular">{filteredStudents.length}</span></h3>
                    <span>Tap to mark manually</span>
                  </div>

                  <div className="mb-3 grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
                    <input
                      type="search"
                      className="box-border min-h-10 w-full rounded-xl border border-[var(--av-line)] bg-[var(--av-surface)] px-3 text-sm text-[var(--av-ink)]"
                      placeholder="Search roll number or name…"
                      value={rosterSearch}
                      onChange={(event) => setRosterSearch(event.target.value)}
                      aria-label="Filter session roster"
                    />
                    <div className="flex items-center gap-1.5" role="group" aria-label="Roster status filter">
                      {[
                        { id: 'ALL', label: `All (${students.length})` },
                        { id: 'ABSENT', label: `Absent (${absentStudents.length})` },
                        { id: 'PRESENT', label: `Present (${presentCount})` },
                      ].map((chip) => (
                        <button
                          type="button"
                          key={chip.id}
                          onClick={() => setRosterFilter(chip.id)}
                          className={`rounded-full px-3 py-1.5 text-xs font-semibold tabular-nums transition ${
                            rosterFilter === chip.id
                              ? 'bg-[var(--av-ink)] text-[var(--av-surface)]'
                              : 'border border-[var(--av-line)] bg-[var(--av-surface)] text-[var(--av-muted)]'
                          }`}
                        >
                          {chip.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="av-live-absent-card">
                    {filteredStudents.map((item) => {
                      const isPresent = item.status === 'PRESENT';
                      return (
                        <div className="av-live-absent-row" key={`${session.id}-${item.roll_no}`}>
                          <span className="av-live-roll av-tabular">{item.roll_no}</span>
                          <span className="av-live-name">
                            {item.student_name || item.student_id || 'Not linked'}
                          </span>
                          <StatusPill tone={isPresent ? 'success' : 'warning'}>
                            {isPresent ? 'PRESENT' : 'ABSENT'}
                          </StatusPill>
                          {item.student_id && (
                            <button
                              type="button"
                              className="av-mark-present-btn"
                              aria-label={isPresent
                                ? `Mark ${item.roll_no} absent`
                                : `Manual mark present ${item.roll_no}`}
                              onClick={() => onOverride(session, item)}
                            >
                              {isPresent ? 'Mark absent' : 'Mark present'}
                            </button>
                          )}
                        </div>
                      );
                    })}
                    {!filteredStudents.length && (
                      <p className="av-empty" style={{ padding: '16px' }}>No students match this filter.</p>
                    )}
                  </div>
                </div>
              </>
            ) : (
              <div className="av-live-grid-view">
                <div className="av-live-grid-top">
                  <button
                    type="button"
                    className="av-live-grid-back"
                    onClick={() => setViewMode('list')}
                    aria-label="Switch to detailed roster list view"
                  >
                    <Icon name="list" size={16} />
                  </button>
                  <span className="av-live-timer-pill is-dark">
                    <i className="av-live-timer-dot" />
                    Live <span className="av-tabular">{timerText}</span>
                  </span>
                </div>

                <p className="av-live-grid-context">{contextLabel || 'Live session'}</p>
                <div className="av-live-grid-stats">
                  <div className="av-live-grid-count">
                    <strong className="av-tabular">{presentCount}</strong>
                    <span className="av-tabular">of {students.length} present</span>
                  </div>
                  <div className="av-live-grid-pills">
                    <span className="av-pill-absent av-tabular">{absentStudents.length} absent</span>
                    <span className="av-pill-manual av-tabular">{manualCount} marked by you</span>
                  </div>
                </div>

                <div className="av-live-grid-legend">
                  <span><i className="is-present" /> Present</span>
                  <span><i className="is-absent" /> Absent</span>
                  <span><i className="is-manual" /> Manual</span>
                  <small>Tap to change</small>
                </div>

                <input
                  type="search"
                  className="box-border min-h-10 w-full rounded-xl border border-[var(--av-line)] bg-[var(--av-surface)] px-3 text-sm text-[var(--av-ink)]"
                  placeholder="Search roll number or name…"
                  value={rosterSearch}
                  onChange={(event) => setRosterSearch(event.target.value)}
                  aria-label="Search roll-number grid"
                />

                <div className="av-roll-matrix" role="grid" aria-label="Roll-number attendance matrix">
                  {filteredStudents.map((item, idx) => {
                    const isPresent = item.status === 'PRESENT';
                    const isManual = isPresent && item.method === 'MANUAL_OVERRIDE';
                    const stateClass = isManual ? 'is-manual' : isPresent ? 'is-present' : 'is-absent';
                    return (
                      <button
                        type="button"
                        key={`${session.id}-${item.roll_no}-${idx}`}
                        className={`av-roll-tile av-tabular ${stateClass}`}
                        title={`${item.roll_no} · ${item.student_name || ''}`}
                        aria-label={isPresent
                          ? `Mark ${item.roll_no} absent`
                          : `Manual mark present ${item.roll_no}`}
                        disabled={!item.student_id}
                        onClick={() => item.student_id && onOverride(session, item)}
                      >
                        {shortRollTileLabel(item.roll_no, idx)}
                      </button>
                    );
                  })}
                </div>
                {!filteredStudents.length && (
                  <p className="av-empty">No students match this search.</p>
                )}
              </div>
            )}

            <div className="av-live-audit-wrap">
              <button type="button" className="av-secondary av-audit-btn" onClick={() => void loadAudit(session)}>
                {auditOpen[session.id] ? 'Hide audit trail' : 'View audit trail'}
              </button>
              {auditErrors[session.id] && <p className="av-error" role="alert">{auditErrors[session.id]}</p>}
            </div>

            <Drawer open={Boolean(auditOpen[session.id])} onOpenChange={(open) => {
              if (!open) setAuditOpen((current) => ({ ...current, [session.id]: false }));
            }}>
              <DrawerContent>
                <DrawerHeader>
                  <DrawerTitle>Audit Trail · {contextLabel || 'Live session'}</DrawerTitle>
                  <DrawerDescription>Manual overrides and timestamps recorded for this session.</DrawerDescription>
                </DrawerHeader>
                <div className="av-history-list" aria-live="polite">
                  {auditLoading[session.id] ? (
                    <ListRowSkeleton count={3} />
                  ) : (
                    <>
                      {(auditRows[session.id] || []).map((entry) => (
                        <div className="av-history-row" key={entry.id}>
                          <span><strong>{entry.roll_no || entry.student_id}</strong> · {entry.previous_status || 'Unmarked'} → {entry.new_status}</span>
                          <span>{entry.actor_name || entry.actor_id}</span>
                          <small className="tabular-nums">{entry.reason} · {new Date(entry.created_at).toLocaleString()}</small>
                        </div>
                      ))}
                      {auditRows[session.id]?.length === 0 && <p className="av-empty">No manual attendance changes have been recorded.</p>}
                    </>
                  )}
                </div>
                <div className="mt-4">
                  <DrawerClose asChild>
                    <Button type="button" variant="secondary">Close</Button>
                  </DrawerClose>
                </div>
              </DrawerContent>
            </Drawer>

            <div className="av-live-end-dock">
              <button
                type="button"
                className="av-end-pdf-btn"
                onClick={() => onClose(session)}
              >
                <Icon name="file" size={18} />
                End and get PDF
              </button>
            </div>
          </article>
        );
      })}
      {!sessions.length && <p className="av-empty">No active session.</p>}
    </div>
  );
}
