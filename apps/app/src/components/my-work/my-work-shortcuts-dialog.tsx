// SPDX-License-Identifier: AGPL-3.0-only
// Compact keyboard shortcuts help dialog for /o/$slug/my-work (Wave 16C Slice 3, #8048, #8045).
import { useTranslations } from 'use-intl';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';

interface ShortcutRow {
  keys: readonly string[];
  label: string;
}

export interface MyWorkShortcutsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function ShortcutGroup({ heading, rows }: { heading: string; rows: readonly ShortcutRow[] }) {
  return (
    <div className="space-y-1.5">
      <h3 className="text-xs font-semibold text-muted-foreground">{heading}</h3>
      <ul className="divide-y divide-border/60 rounded-lg border border-border bg-muted/20">
        {rows.map((row) => (
          <li key={row.keys.join('+')} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
            <span className="text-foreground">{row.label}</span>
            <span className="flex shrink-0 items-center gap-1">
              {row.keys.map((k) => (
                <kbd
                  key={k}
                  className="inline-flex min-w-6 items-center justify-center rounded border border-border bg-background px-1.5 py-0.5 font-mono text-xs font-medium text-foreground"
                >
                  {k}
                </kbd>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Pure legend body exported for SSR unit testing alongside the Dialog wrapper. */
export function MyWorkShortcutsLegend() {
  const t = useTranslations('myWork');

  const navigationRows: ShortcutRow[] = [
    { keys: ['j'], label: t('shortcutsDialog.nextRow') },
    { keys: ['k'], label: t('shortcutsDialog.prevRow') },
    { keys: ['/'], label: t('shortcutsDialog.focusSearch') },
    { keys: ['?'], label: t('shortcutsDialog.toggleDialog') },
  ];

  const actionRows: ShortcutRow[] = [
    { keys: ['c', 'n'], label: t('shortcutsDialog.quickAdd') },
    { keys: ['Enter', 'e'], label: t('shortcutsDialog.openRow') },
    { keys: ['x'], label: t('shortcutsDialog.toggleComplete') },
    { keys: ['1', '2', '3', '4'], label: t('shortcutsDialog.setPriority') },
    { keys: ['Alt+Q'], label: t('shortcutsDialog.quickCapture') },
  ];

  const viewRows: ShortcutRow[] = [
    { keys: ['d'], label: t('shortcutsDialog.toggleDisplay') },
    { keys: ['v'], label: t('shortcutsDialog.toggleLayout') },
    { keys: ['s'], label: t('shortcutsDialog.toggleSplitCalendar') },
  ];

  return (
    <div className="space-y-4" data-testid="my-work-shortcuts-legend">
      <ShortcutGroup heading={t('shortcutsDialog.groupNavigation')} rows={navigationRows} />
      <ShortcutGroup heading={t('shortcutsDialog.groupActions')} rows={actionRows} />
      <ShortcutGroup heading={t('shortcutsDialog.groupViews')} rows={viewRows} />
    </div>
  );
}

export function MyWorkShortcutsDialog({ open, onOpenChange }: MyWorkShortcutsDialogProps) {
  const t = useTranslations('myWork');
  const tc = useTranslations('common');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[85vh] overflow-y-auto sm:max-w-md"
        data-testid="my-work-shortcuts-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('shortcutsDialog.title')}</DialogTitle>
          <DialogDescription>{t('shortcutsDialog.description')}</DialogDescription>
        </DialogHeader>
        <MyWorkShortcutsLegend />
      </DialogContent>
    </Dialog>
  );
}
