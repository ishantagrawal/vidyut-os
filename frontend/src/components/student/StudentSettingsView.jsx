import React from 'react';
import { ShieldCheck } from 'lucide-react';
import { Button } from '../ui/DesignSystem';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  ThemeSwitcher,
} from '../ui/primitives';
import { formatWingLabel } from './StudentOverflowMenu';

export function StudentSettingsView({
  hasLocalDeviceKey,
  deviceBindingVerified,
  resyncingDeviceBinding,
  deviceBindingError,
  onResyncDeviceBinding,
  openDeviceSetup,
  onLogout,
}) {
  const needsServerSync = hasLocalDeviceKey && !deviceBindingVerified;
  return (
    <div className="flex flex-col gap-3 pt-1">
      <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
        <h2 className="text-sm font-semibold text-[var(--text-primary)]">Appearance</h2>
        <p className="mt-1 mb-3 text-xs text-[var(--text-secondary)]">Choose your preferred theme.</p>
        <ThemeSwitcher className="w-full grid-cols-3" />
      </section>

      <section className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
        <div className="flex min-w-0 items-center gap-3">
          <ShieldCheck className="h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" strokeWidth={1.75} />
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">Device Status</h2>
            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
              {deviceBindingVerified
                ? 'Verified and bound to this phone'
                : needsServerSync
                  ? 'Pending server verification — tap to complete binding'
                  : 'This phone is not bound yet'}
            </p>
          </div>
        </div>
        <button
          type="button"
          className="min-h-9 shrink-0 rounded-full bg-[var(--bg-elevated)] px-3 text-xs font-semibold text-[var(--text-primary)] disabled:opacity-60"
          disabled={resyncingDeviceBinding}
          onClick={needsServerSync ? onResyncDeviceBinding : openDeviceSetup}
        >
          {resyncingDeviceBinding
            ? 'Syncing…'
            : needsServerSync
              ? 'Complete binding'
              : deviceBindingVerified
                ? 'Details'
                : 'Set up'}
        </button>
      </section>
      {deviceBindingError && (
        <p className="text-xs text-red-600 dark:text-red-400" role="alert">{deviceBindingError}</p>
      )}

      <button
        type="button"
        className="w-full min-h-11 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 text-left text-sm font-medium text-[var(--text-primary)]"
        onClick={onLogout}
      >
        Sign out
      </button>
    </div>
  );
}

export function StudentNotificationsDrawer({
  open,
  onOpenChange,
  openClassSessions,
  notices,
  onOpenClassroomBle,
  onSelectNotice,
}) {
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>Notifications &amp; Campus Alerts</DrawerTitle>
          <DrawerDescription>Live attendance sessions, pass updates, and hostel notices.</DrawerDescription>
        </DrawerHeader>
        <div className="flex flex-col gap-2.5">
          {openClassSessions.map((session) => (
            <button
              key={session.id}
              type="button"
              onClick={() => { onOpenChange(false); onOpenClassroomBle(); }}
              className="w-full text-left p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
            >
              <div className="flex justify-between text-xs font-semibold text-[var(--text-primary)]">
                <span>{session.course_code || 'Live Class'} Beacon Active</span>
                <span className="text-[10px] font-mono text-emerald-600 dark:text-emerald-400">Live Now</span>
              </div>
              <p className="text-[11px] text-[var(--text-secondary)] mt-1">
                {session.faculty_name || 'Faculty'} opened BLE check-in ({session.beacon?.name || 'Classroom'}).
              </p>
            </button>
          ))}
          {notices.slice(0, 4).map((n) => (
            <button
              key={n.notice_id}
              type="button"
              onClick={() => { onOpenChange(false); onSelectNotice(n); }}
              className="w-full text-left p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)]"
            >
              <div className="flex justify-between text-xs font-semibold text-[var(--text-primary)]">
                <span className="truncate">{n.title}</span>
                <span className="text-[10px] font-mono text-[var(--text-secondary)] shrink-0 ml-2">{n.created_at}</span>
              </div>
              <p className="text-[11px] text-[var(--text-secondary)] mt-1 line-clamp-2">{n.message}</p>
            </button>
          ))}
          {openClassSessions.length === 0 && notices.length === 0 && (
            <p className="text-xs text-[var(--text-secondary)] py-2">All caught up — no unread alerts.</p>
          )}
          <DrawerClose asChild>
            <Button type="button" variant="secondary">Done</Button>
          </DrawerClose>
        </div>
      </DrawerContent>
    </Drawer>
  );
}

export function StudentDeviceCertificateDrawer({ open, onOpenChange, safeUser }) {
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>Device Attestation Certificate</DrawerTitle>
          <DrawerDescription>Hardware-backed Vidyut OS identity verification</DrawerDescription>
        </DrawerHeader>
        <div className="flex flex-col gap-3">
          <div className="p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] space-y-2 text-[11px]">
            <div className="flex justify-between gap-2">
              <span className="text-[var(--text-secondary)]">Student Identity</span>
              <span className="font-mono font-semibold tabular-nums text-[var(--text-primary)]">{safeUser.user_id} · {safeUser.full_name}</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-[var(--text-secondary)]">Hostel / Wing</span>
              <span className="font-mono font-semibold text-[var(--text-primary)]">
                {safeUser.hostel_block || 'Campus'}{safeUser.wing ? ` · ${formatWingLabel(safeUser.wing)}` : ''}
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-[var(--text-secondary)]">Binding Status</span>
              <span className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                {safeUser.biometric_status === 'Locked' ? 'Hardware Bound' : (safeUser.biometric_status || 'Unenrolled')}
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-[var(--text-secondary)]">Signing Standard</span>
              <span className="font-mono font-semibold text-[var(--text-primary)]">ECDSA-P256 / WebAuthn</span>
            </div>
          </div>
          <DrawerClose asChild>
            <button
              type="button"
              className="w-full min-h-[var(--ctl-md)] rounded-[var(--radius-md)] bg-[var(--vidyut-primary)] text-[var(--accent-primary-ink)] font-semibold text-xs"
            >
              Done
            </button>
          </DrawerClose>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
