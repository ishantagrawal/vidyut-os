import React from 'react';
import {
  Compass,
  Megaphone,
  MoreVertical,
  Settings,
  UserRound,
} from 'lucide-react';

export function getPassNavigationIntent() {
  const params = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
  const values = ['mode', 'type', 'pass', 'tab', 'screen']
    .map((key) => params.get(key)?.toLowerCase().replace(/[_-]+/g, ' '))
    .filter(Boolean);
  const leaveIntent = params.has('leave')
    || values.some((value) => ['leave', 'leave pass', 'home leave', 'hostel leave'].includes(value));
  const outpassIntent = params.has('outpass')
    || values.some((value) => ['outpass', 'day out', 'day outpass', 'day out pass'].includes(value));
  return {
    opensPasses: leaveIntent || outpassIntent,
    mode: leaveIntent ? 'Home Leave' : 'Day Outpass'
  };
}

export function formatWingLabel(wing, fallback = '') {
  const value = String(wing || '').trim();
  if (!value) return fallback;
  return /^wing\b/i.test(value) ? value : `Wing ${value}`;
}

export function StudentOverflowMenu({ open, onToggle, onNavigate }) {
  const items = [
    { id: 'clubs', label: 'Campus & Clubs', Icon: Compass },
    { id: 'notices', label: 'Notice Board', Icon: Megaphone },
    { id: 'profile', label: 'My Profile', Icon: UserRound },
    { id: 'settings', label: 'Settings', Icon: Settings },
  ];

  return (
    <div className="relative">
      <button
        type="button"
        aria-label="More options"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={onToggle}
        className="inline-flex h-10 w-10 items-center justify-center rounded-full text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        <MoreVertical size={21} strokeWidth={1.75} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-[calc(100%+8px)] z-[230] min-w-[190px] rounded-2xl border border-[#E2E8F0] bg-white py-1.5 shadow-lg dark:border-[#1E293B] dark:bg-[#111827]"
        >
          {items.map(({ id, label, Icon: ItemIcon }) => (
            <button
              key={id}
              type="button"
              role="menuitem"
              onClick={() => onNavigate(id)}
              className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left text-[13px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)]"
            >
              <ItemIcon size={17} strokeWidth={1.75} className="text-[var(--text-secondary)]" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
