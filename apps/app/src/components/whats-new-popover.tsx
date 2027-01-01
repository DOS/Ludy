// SPDX-License-Identifier: AGPL-3.0-only
// Compact top-right What's New & Help popover (#14200): shows concise VI/EN release highlights,
// clears the unread dot on open (fail-safe localStorage), and links to Keyboard Shortcuts (?) and Settings About.
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { buttonVariants } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import {
  WHATS_NEW_ENTRIES,
  getLatestWhatsNewId,
  markWhatsNewSeen,
  readSeenWhatsNewId,
  type WhatsNewEntry,
} from '../lib/whats-new.ts';

export interface WhatsNewPopoverContentProps {
  slug: string;
  entries?: readonly WhatsNewEntry[] | undefined;
  onOpenShortcuts?: (() => void) | undefined;
  onClose?: (() => void) | undefined;
}

export function WhatsNewPopoverContent({
  slug,
  entries = WHATS_NEW_ENTRIES,
  onOpenShortcuts,
  onClose,
}: WhatsNewPopoverContentProps) {
  const t = useTranslations('nav.whatsNew');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const latestVersion = entries[0]?.version ?? null;

  return (
    <div
      data-testid="whats-new-popover-content"
      className="flex max-h-[min(30rem,var(--available-height,calc(100dvh-6rem)))] flex-col"
    >
      <div className="flex items-start justify-between gap-2 border-b border-border px-3.5 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <PopoverTitle className="truncate text-sm font-semibold text-foreground">
              {t('title')}
            </PopoverTitle>
            {latestVersion && (
              <Badge variant="brand" className="font-mono" data-testid="whats-new-latest-badge">
                {latestVersion}
              </Badge>
            )}
          </div>
          <p className="mt-0.5 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-2.5" data-testid="whats-new-scroll">
        <ol className="space-y-4">
          {entries.map((entry, index) => (
            <li key={entry.id} data-testid={`whats-new-entry-${entry.id}`} className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-xs font-semibold text-foreground">{entry.version}</span>
                  {index === 0 && (
                    <Badge variant="outline" className="text-xs font-medium text-muted-foreground">
                      {t('latest')}
                    </Badge>
                  )}
                </div>
                <time dateTime={entry.date} className="text-xs text-subtle-foreground tabular-nums">
                  {entry.date}
                </time>
              </div>
              <p className="text-xs font-semibold text-foreground">{entry.title[locale]}</p>
              <ul className="space-y-1 pl-3.5 text-xs leading-snug text-muted-foreground list-disc">
                {entry.highlights.map((item) => (
                  <li key={item.en}>{item[locale]}</li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
      </div>

      <div className="space-y-0.5 border-t border-border px-2 py-2">
        {onOpenShortcuts && (
          <button
            type="button"
            data-testid="whats-new-shortcuts-btn"
            onClick={() => {
              onClose?.();
              onOpenShortcuts();
            }}
            className={cn(
              buttonVariants({ variant: 'ghost', size: 'sm' }),
              'w-full justify-between text-xs text-foreground hover:bg-muted',
              PHONE_TARGET,
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <NavIcon name="settingsAbout" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{t('keyboardShortcuts')}</span>
            </span>
            <kbd className="inline-flex min-w-5 shrink-0 items-center justify-center rounded border border-border bg-background px-1 py-0.5 font-mono text-xs leading-none text-muted-foreground">
              ?
            </kbd>
          </button>
        )}
        <Link
          to="/$slug/settings/about"
          params={{ slug }}
          onClick={onClose}
          data-testid="whats-new-about-link"
          className={cn(
            buttonVariants({ variant: 'ghost', size: 'sm' }),
            'w-full justify-between text-xs text-muted-foreground hover:text-foreground',
            PHONE_TARGET,
          )}
        >
          <span className="flex min-w-0 items-center gap-2">
            <NavIcon name="info" className="size-3.5 shrink-0" />
            <span className="truncate">{t('aboutLink')}</span>
          </span>
          <NavIcon name="chevronRight" className="size-3.5 shrink-0" />
        </Link>
      </div>
    </div>
  );
}

export interface WhatsNewPopoverProps {
  slug: string;
  entries?: readonly WhatsNewEntry[] | undefined;
  onOpenShortcuts?: (() => void) | undefined;
  triggerClassName?: string | undefined;
}

export function WhatsNewPopover({
  slug,
  entries = WHATS_NEW_ENTRIES,
  onOpenShortcuts,
  triggerClassName,
}: WhatsNewPopoverProps) {
  const t = useTranslations('nav.whatsNew');
  const [open, setOpen] = useState(false);
  // Start false so SSR and initial client hydration always match; check localStorage on mount.
  const [unseen, setUnseen] = useState(false);
  const latestId = getLatestWhatsNewId(entries);

  useEffect(() => {
    setUnseen(latestId !== null && readSeenWhatsNewId() !== latestId);
  }, [latestId]);

  // Close cleanly when switching orgs.
  useEffect(() => {
    setOpen(false);
  }, [slug]);

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen && latestId) {
      markWhatsNewSeen(latestId);
      setUnseen(false);
    }
  };

  const triggerLabel = unseen ? t('triggerUnread') : t('trigger');

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <button
                  type="button"
                  aria-label={triggerLabel}
                  data-testid="topbar-whats-new-btn"
                  data-unseen={unseen ? 'true' : 'false'}
                  className={cn(
                    'relative inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11 max-md:min-w-11 data-popup-open:bg-sidebar-accent data-popup-open:text-foreground',
                    triggerClassName,
                  )}
                />
              }
            />
          }
        >
          <NavIcon name="helpCenter" className="size-4 shrink-0" />
          {unseen && (
            <span
              aria-hidden="true"
              data-testid="whats-new-unread-dot"
              className="absolute top-1 right-1 size-2 rounded-full bg-primary ring-2 ring-sidebar"
            />
          )}
        </TooltipTrigger>
        <TooltipContent side="bottom" align="end">
          {t('trigger')}
        </TooltipContent>
      </Tooltip>

      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={6}
        className="w-80 overflow-hidden p-0 sm:w-96"
        data-testid="whats-new-popover"
      >
        {open && (
          <WhatsNewPopoverContent
            slug={slug}
            entries={entries}
            onOpenShortcuts={onOpenShortcuts}
            onClose={() => setOpen(false)}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}
