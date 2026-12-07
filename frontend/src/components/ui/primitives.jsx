import React, { forwardRef, useEffect, useState } from 'react';
import { cva } from 'class-variance-authority';
import { Monitor, Moon, Sun } from 'lucide-react';
import { Drawer as VaulDrawer } from 'vaul';
import { cn } from '../../lib/utils';
import {
  applyThemePreference,
  getStoredThemePreference,
  resolveEffectiveTheme,
} from '../../lib/theme';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 rounded-xl font-semibold transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] disabled:pointer-events-none disabled:opacity-55 active:scale-[0.98]',
  {
    variants: {
      variant: {
        primary: 'bg-[var(--accent-primary)] text-[var(--accent-primary-ink)] hover:opacity-95',
        secondary: 'border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:bg-[var(--accent-soft)]',
        outline: 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]',
        ghost: 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]',
        danger: 'bg-[var(--status-danger)] text-white hover:opacity-95',
        text: 'bg-transparent text-[var(--accent-primary)] hover:underline',
      },
      size: {
        sm: 'min-h-9 px-3 text-xs',
        md: 'min-h-11 px-4 text-sm',
        lg: 'min-h-12 px-5 text-base',
      },
    },
    defaultVariants: {
      variant: 'primary',
      size: 'md',
    },
  },
);

export const PrimitiveButton = forwardRef(function PrimitiveButton(
  { className, variant, size, type = 'button', ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
});

export function PrimitiveCard({ className, as: Component = 'section', ...props }) {
  return (
    <Component
      className={cn(
        'rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-[var(--text-primary)]',
        className,
      )}
      {...props}
    />
  );
}

export const Input = forwardRef(function Input({ className, ...props }, ref) {
  return (
    <input
      ref={ref}
      className={cn(
        'min-h-11 w-full min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:border-[var(--accent-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-soft)]',
        className,
      )}
      {...props}
    />
  );
});

export const Select = forwardRef(function Select({ className, children, ...props }, ref) {
  return (
    <select
      ref={ref}
      className={cn(
        'min-h-11 w-full min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-soft)]',
        className,
      )}
      {...props}
    >
      {children}
    </select>
  );
});

const badgeVariants = cva(
  'inline-flex min-h-6 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums',
  {
    variants: {
      tone: {
        neutral: 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]',
        accent: 'bg-[var(--accent-soft)] text-[var(--accent-primary)]',
        success: 'bg-emerald-500/15 text-[var(--status-success)]',
        warning: 'bg-amber-500/15 text-[var(--status-warning)]',
        danger: 'bg-rose-500/15 text-[var(--status-danger)]',
      },
    },
    defaultVariants: {
      tone: 'neutral',
    },
  },
);

export function Badge({ className, tone, ...props }) {
  return <span className={cn(badgeVariants({ tone }), className)} {...props} />;
}

export function ShimmerSkeleton({ className, ...props }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        'animate-pulse rounded-xl bg-[var(--bg-elevated)]',
        className,
      )}
      {...props}
    />
  );
}

export function DashboardSkeletonCards({ count = 3 }) {
  return (
    <div className="mx-auto grid w-full max-w-2xl gap-4 px-4 py-4" role="status" aria-label="Loading dashboard">
      {Array.from({ length: count }).map((_, index) => (
        <div
          key={index}
          className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
        >
          <ShimmerSkeleton className="mb-3 h-4 w-32" />
          <ShimmerSkeleton className="mb-2 h-6 w-2/3" />
          <ShimmerSkeleton className="h-4 w-1/2" />
        </div>
      ))}
    </div>
  );
}

export const Drawer = VaulDrawer.Root;
export const DrawerTrigger = VaulDrawer.Trigger;
export const DrawerClose = VaulDrawer.Close;

export function DrawerContent({ className, children, ...props }) {
  return (
    <VaulDrawer.Portal>
      <VaulDrawer.Overlay className="fixed inset-0 z-[260] bg-slate-950/55 backdrop-blur-[2px]" />
      <VaulDrawer.Content
        className={cn(
          'fixed inset-x-0 bottom-0 z-[270] mx-auto flex max-h-[88dvh] w-full max-w-2xl flex-col rounded-t-3xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 pb-[calc(20px+env(safe-area-inset-bottom))] text-[var(--text-primary)] shadow-2xl focus:outline-none',
          className,
        )}
        {...props}
      >
        <div className="mx-auto mb-4 h-1.5 w-12 shrink-0 rounded-full bg-[var(--border-subtle)]" />
        <div className="overflow-y-auto">{children}</div>
      </VaulDrawer.Content>
    </VaulDrawer.Portal>
  );
}

export function DrawerHeader({ className, ...props }) {
  return <div className={cn('mb-3 grid gap-1 text-left', className)} {...props} />;
}

export function DrawerTitle({ className, ...props }) {
  return (
    <VaulDrawer.Title
      className={cn('text-lg font-bold tracking-tight text-[var(--text-primary)]', className)}
      {...props}
    />
  );
}

export function DrawerDescription({ className, ...props }) {
  return (
    <VaulDrawer.Description
      className={cn('text-sm text-[var(--text-secondary)]', className)}
      {...props}
    />
  );
}

export function useThemePreference() {
  const [preference, setPreference] = useState(() => getStoredThemePreference());
  const [resolved, setResolved] = useState(() => resolveEffectiveTheme(getStoredThemePreference()));

  useEffect(() => {
    const sync = (event) => {
      const nextPref = event?.detail?.preference || getStoredThemePreference();
      setPreference(nextPref);
      setResolved(event?.detail?.resolved || resolveEffectiveTheme(nextPref));
    };
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    const onSystemChange = () => {
      const currentPref = getStoredThemePreference();
      if (currentPref === 'system') {
        applyThemePreference('system', { persist: false });
      }
    };
    window.addEventListener('vidyut-theme-change', sync);
    media?.addEventListener?.('change', onSystemChange);
    return () => {
      window.removeEventListener('vidyut-theme-change', sync);
      media?.removeEventListener?.('change', onSystemChange);
    };
  }, []);

  const setTheme = (next) => {
    const result = applyThemePreference(next, { persist: true });
    setPreference(result.preference);
    setResolved(result.resolved);
  };

  return { preference, resolved, setTheme };
}

const THEME_OPTIONS = [
  { id: 'light', label: 'Light', Icon: Sun },
  { id: 'dark', label: 'Dark', Icon: Moon },
  { id: 'system', label: 'Auto', Icon: Monitor },
];

export function ThemeSwitcher({ compact = false, className = '' }) {
  const { preference, resolved, setTheme } = useThemePreference();

  if (compact) {
    const nextTheme = resolved === 'dark' ? 'light' : 'dark';
    const ActiveIcon = resolved === 'dark' ? Moon : Sun;
    return (
      <button
        type="button"
        onClick={() => setTheme(nextTheme)}
        aria-label={`Switch to ${nextTheme} theme`}
        title={`Theme: ${preference} (${resolved})`}
        className={cn(
          'inline-flex h-9 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-xs font-semibold text-[var(--text-primary)] transition hover:bg-[var(--accent-soft)]',
          className,
        )}
      >
        <ActiveIcon size={14} aria-hidden="true" />
        <span className="hidden sm:inline">{resolved === 'dark' ? 'Dark' : 'Light'}</span>
      </button>
    );
  }

  return (
    <div
      role="group"
      aria-label="Theme preference"
      className={cn(
        'grid grid-cols-3 gap-1.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1',
        className,
      )}
    >
      {THEME_OPTIONS.map(({ id, label, Icon: ItemIcon }) => {
        const active = preference === id;
        return (
          <button
            key={id}
            type="button"
            aria-pressed={active}
            onClick={() => setTheme(id)}
            className={cn(
              'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-xl px-2.5 text-xs font-semibold transition',
              active
                ? 'bg-[var(--accent-primary)] text-[var(--accent-primary-ink)] shadow-sm'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            )}
          >
            <ItemIcon size={14} aria-hidden="true" />
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );
}
