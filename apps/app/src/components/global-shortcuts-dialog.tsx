// SPDX-License-Identifier: AGPL-3.0-only
// Global keyboard shortcuts cheat-sheet modal (#13835): lists only real shell-level shortcuts
// wired in OrgLayout without duplicating route-specific shortcut maps.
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

export interface GlobalShortcutsLegendProps {
  isMac?: boolean | undefined;
  notesEnabled?: boolean | undefined;
  hasSecondary?: boolean | undefined;
  vyEnabled?: boolean | undefined;
  gmName?: string | undefined;
}

export interface GlobalShortcutsDialogProps extends GlobalShortcutsLegendProps {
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

/** Pure legend body exported separately for SSR unit testing. */
export function GlobalShortcutsLegend({
  isMac = false,
  notesEnabled = true,
  hasSecondary = true,
  vyEnabled = true,
  gmName = 'Vy',
}: GlobalShortcutsLegendProps) {
  const t = useTranslations('nav.shortcutsDialog');
  const modKey = isMac ? '⌘' : 'Ctrl';

  const navigationRows: ShortcutRow[] = [
    { keys: [modKey, 'K'], label: t('commandPalette') },
    ...(vyEnabled ? [{ keys: [modKey, 'J'], label: t('toggleVy', { name: gmName }) }] : []),
    ...(hasSecondary ? [{ keys: ['['], label: t('toggleSidebar') }] : []),
    { keys: ['?'], label: t('toggleDialog') },
  ];

  const actionRows: ShortcutRow[] = notesEnabled
    ? [{ keys: ['Alt', 'Q'], label: t('quickCapture') }]
    : [];

  return (
    <div className="space-y-4" data-testid="global-shortcuts-legend">
      <ShortcutGroup heading={t('groupNavigation')} rows={navigationRows} />
      {actionRows.length > 0 && <ShortcutGroup heading={t('groupActions')} rows={actionRows} />}
    </div>
  );
}

export function GlobalShortcutsDialog({
  open,
  onOpenChange,
  ...legendProps
}: GlobalShortcutsDialogProps) {
  const t = useTranslations('nav.shortcutsDialog');
  const tc = useTranslations('common');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[85vh] overflow-y-auto sm:max-w-md"
        data-testid="global-shortcuts-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <GlobalShortcutsLegend {...legendProps} />
      </DialogContent>
    </Dialog>
  );
}
