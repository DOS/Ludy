// SPDX-License-Identifier: AGPL-3.0-only
// Accessible bilingual (?) keyboard shortcuts cheat-sheet modal for Ludy eSign (Wave 41E, Slice 126, #12294).
import { useEffect } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';

interface SignShortcutRow {
  id: string;
  keys: readonly string[];
  chord?: boolean | undefined;
  label: string;
}

export interface SignShortcutsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canWriteSign?: boolean | undefined;
}

function SignShortcutGroup({
  heading,
  rows,
  chordJoinLabel,
}: {
  heading: string;
  rows: readonly SignShortcutRow[];
  chordJoinLabel: string;
}) {
  return (
    <div className="space-y-1.5">
      <h3 className="text-xs font-semibold text-muted-foreground">{heading}</h3>
      <ul className="divide-y divide-border/60 rounded-lg border border-border bg-muted/20">
        {rows.map((row) => (
          <li
            key={row.id}
            className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
            data-testid={`sign-shortcut-row-${row.id}`}
          >
            <span className="text-foreground">{row.label}</span>
            <span className="flex shrink-0 items-center gap-1">
              {row.keys.map((keyLabel, idx) => (
                <span key={`${row.id}-${keyLabel}-${idx}`} className="inline-flex items-center gap-1">
                  {idx > 0 && row.chord ? (
                    <span className="text-xs text-muted-foreground" aria-hidden="true">
                      {chordJoinLabel}
                    </span>
                  ) : null}
                  <kbd className="inline-flex min-w-6 items-center justify-center rounded border border-border bg-background px-1.5 py-0.5 font-mono text-xs font-medium text-foreground">
                    {keyLabel}
                  </kbd>
                </span>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Pure shortcut legend body exported for unit and SSR tests alongside the Dialog wrapper. */
export function SignShortcutsLegend({ canWriteSign = true }: { canWriteSign?: boolean | undefined } = {}) {
  const t = useTranslations('sign');

  const actionRows: readonly SignShortcutRow[] = [
    ...(canWriteSign ? [{ id: 'new-envelope', keys: ['N'], label: t('navShortcuts.newEnvelope') }] : []),
    { id: 'focus-search', keys: ['/'], label: t('navShortcuts.focusSearch') },
    { id: 'toggle-cheatsheet', keys: ['?'], label: t('navShortcuts.toggleCheatsheet') },
  ];

  const navigationRows: readonly SignShortcutRow[] = [
    { id: 'go-envelopes', keys: ['G', 'E'], chord: true, label: t('navShortcuts.goEnvelopes') },
    { id: 'go-templates', keys: ['G', 'T'], chord: true, label: t('navShortcuts.goTemplates') },
    { id: 'go-renewals', keys: ['G', 'R'], chord: true, label: t('navShortcuts.goRenewals') },
  ];

  return (
    <div className="space-y-4" data-testid="sign-shortcuts-legend">
      <SignShortcutGroup
        heading={t('navShortcuts.groupActions')}
        rows={actionRows}
        chordJoinLabel={t('navShortcuts.chordThen')}
      />
      <SignShortcutGroup
        heading={t('navShortcuts.groupNavigation')}
        rows={navigationRows}
        chordJoinLabel={t('navShortcuts.chordThen')}
      />
      <p className="text-xs text-muted-foreground" data-testid="sign-shortcuts-safety-note">
        {t('navShortcuts.safetyNote')}
      </p>
    </div>
  );
}

export function SignShortcutsDialog({ open, onOpenChange, canWriteSign = true }: SignShortcutsDialogProps) {
  const t = useTranslations('sign');
  const tc = useTranslations('common');

  useEffect(() => {
    if (!open || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onOpenChange(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onOpenChange]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        aria-modal="true"
        className="max-h-[85vh] overflow-y-auto sm:max-w-md"
        data-testid="sign-shortcuts-dialog"
      >
        <div className="flex items-start justify-between gap-2">
          <DialogHeader className="pr-0">
            <DialogTitle>{t('navShortcuts.title')}</DialogTitle>
            <DialogDescription>{t('navShortcuts.description')}</DialogDescription>
          </DialogHeader>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="min-h-11 min-w-11 shrink-0"
            aria-label={tc('close')}
            onClick={() => onOpenChange(false)}
            data-testid="sign-shortcuts-close-btn"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="size-4"
              aria-hidden="true"
            >
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </Button>
        </div>
        <SignShortcutsLegend canWriteSign={canWriteSign} />
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
            data-testid="sign-shortcuts-done-btn"
          >
            {tc('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
