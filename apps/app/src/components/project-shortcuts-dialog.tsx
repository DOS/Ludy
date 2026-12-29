// SPDX-License-Identifier: AGPL-3.0-only
// Compact keyboard shortcuts legend dialog for Project Board and List views (Wave 16B Slice 3, #7977).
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

export interface ProjectShortcutsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function ShortcutRowList({ heading, rows }: { heading: string; rows: readonly ShortcutRow[] }) {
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

export function ProjectShortcutsDialog({ open, onOpenChange }: ProjectShortcutsDialogProps) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');

  const navigationRows: ShortcutRow[] = [
    { keys: ['j'], label: t('shortcuts.nextTask') },
    { keys: ['k'], label: t('shortcuts.prevTask') },
    { keys: ['/'], label: t('shortcuts.focusSearch') },
    { keys: ['?'], label: t('shortcuts.toggleLegend') },
  ];

  const actionRows: ShortcutRow[] = [
    { keys: ['c'], label: t('shortcuts.newTask') },
    { keys: ['Enter', 'e'], label: t('shortcuts.editTask') },
    { keys: ['a'], label: t('shortcuts.assignTask') },
    { keys: ['p'], label: t('shortcuts.setPriority') },
    { keys: ['s'], label: t('shortcuts.setStatus') },
    { keys: ['x'], label: t('shortcuts.toggleSelect') },
    { keys: ['[', ']'], label: t('shortcuts.moveColumn') },
    { keys: ['v'], label: t('workToolbar.shortcutVyTask') },
  ];

  const viewRows: ShortcutRow[] = [
    { keys: ['b'], label: t('shortcuts.switchBoard') },
    { keys: ['l'], label: t('shortcuts.switchList') },
    { keys: ['t'], label: t('shortcuts.switchTable') },
    { keys: ['f'], label: t('shortcuts.toggleFilter') },
    { keys: ['d'], label: t('shortcuts.toggleDisplay') },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[85vh] overflow-y-auto sm:max-w-md"
        data-testid="project-shortcuts-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('shortcuts.title')}</DialogTitle>
          <DialogDescription>{t('shortcuts.description')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <ShortcutRowList heading={t('shortcuts.groupNavigation')} rows={navigationRows} />
          <ShortcutRowList heading={t('shortcuts.groupActions')} rows={actionRows} />
          <ShortcutRowList heading={t('shortcuts.groupViews')} rows={viewRows} />
        </div>
      </DialogContent>
    </Dialog>
  );
}
