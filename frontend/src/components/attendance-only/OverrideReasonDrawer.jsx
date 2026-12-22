import React, { useEffect, useState } from 'react';
import { Button } from '../ui/DesignSystem';
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  Input,
} from '../ui/primitives';

const QUICK_REASONS = [
  'Verified in class',
  'Late arrival',
  'Device / BLE issue',
  'Marked by mistake',
];

export function OverrideReasonDrawer({ target, onClose, onSubmit }) {
  const [reason, setReason] = useState('');
  const [validationError, setValidationError] = useState('');

  useEffect(() => {
    setReason('');
    setValidationError('');
  }, [target]);

  const item = target?.item;
  const session = target?.session;
  const nextStatus = item?.status === 'PRESENT' ? 'ABSENT' : 'PRESENT';

  const submitWithReason = (rawReason) => {
    const trimmed = String(rawReason || '').trim();
    if (trimmed.length < 3) {
      setValidationError('Enter an audit reason of at least 3 characters.');
      return;
    }
    onClose();
    void onSubmit(session, item, trimmed);
  };

  const handleConfirm = (event) => {
    event.preventDefault();
    submitWithReason(reason);
  };

  return (
    <Drawer open={Boolean(target)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle className="tabular-nums">
            {item ? `${item.roll_no || item.student_id} · Mark ${nextStatus}` : 'Manual attendance override'}
          </DrawerTitle>
          <DrawerDescription>
            {item?.student_name ? `${item.student_name} · ` : ''}Recorded in the session audit trail.
          </DrawerDescription>
        </DrawerHeader>
        <div className="mb-3 flex flex-wrap gap-1.5" role="group" aria-label="Quick preset notes">
          {QUICK_REASONS.map((preset) => (
            <button
              key={preset}
              type="button"
              className="rounded-full border border-[var(--vidyut-border)] bg-[var(--vidyut-subtle)] px-3 py-1.5 text-xs font-semibold text-[var(--vidyut-ink)] transition hover:border-[var(--vidyut-primary)]"
              onClick={() => submitWithReason(preset)}
            >
              {preset}
            </button>
          ))}
        </div>
        <form className="grid gap-3" onSubmit={handleConfirm}>
          <label className="grid gap-1.5 text-xs font-semibold text-[var(--vidyut-ink-2)]">
            Audit reason (minimum 3 characters)
            <Input
              autoFocus
              maxLength={240}
              placeholder="e.g. Verified in classroom row 2"
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                if (validationError) setValidationError('');
              }}
            />
          </label>
          {validationError && (
            <p className="text-xs font-medium text-[var(--status-danger-text)]" role="alert">
              {validationError}
            </p>
          )}
          <div className="flex gap-2 pt-1">
            <Button type="submit" className="flex-1">
              Confirm {nextStatus}
            </Button>
            <DrawerClose asChild>
              <Button type="button" variant="secondary">Cancel</Button>
            </DrawerClose>
          </div>
        </form>
      </DrawerContent>
    </Drawer>
  );
}
