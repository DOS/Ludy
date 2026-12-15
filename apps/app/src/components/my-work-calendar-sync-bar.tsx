// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15H Slice 1 (#7761): Unified Google/Microsoft/Apple CalDAV & .ics feed sync status bar
// rendered in both the My Work Calendar tab and the Split Calendar Rail header.
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { CalendarConnectionView, TodoFeedView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { BOOKING_SETTINGS_ID } from '../lib/booking.ts';

export interface MyWorkCalendarSyncBarProps {
  slug: string;
  connections: readonly CalendarConnectionView[];
  feed: TodoFeedView | null;
  loading?: boolean | undefined;
  writer: boolean;
  compact?: boolean | undefined;
  onOpenFeedDialog: () => void;
  defaultOpen?: boolean | undefined;
}

function latestSyncedTimestamp(connections: readonly CalendarConnectionView[]): string | null {
  let latestMs = -Infinity;
  let latestIso: string | null = null;
  for (const conn of connections) {
    if (!conn.lastSyncedAt) continue;
    const parsed = Date.parse(conn.lastSyncedAt);
    if (!Number.isNaN(parsed) && parsed > latestMs) {
      latestMs = parsed;
      latestIso = conn.lastSyncedAt;
    }
  }
  return latestIso;
}

export function MyWorkCalendarSyncDetails({
  slug,
  connections,
  feed,
  loading = false,
  writer,
  compact = false,
  inPopover = false,
  onOpenFeedDialog,
}: Omit<MyWorkCalendarSyncBarProps, 'defaultOpen'> & { inPopover?: boolean | undefined }) {
  const t = useTranslations('myWork.syncBar');
  const f = useFormat();

  const attentionConnections = connections.filter((c) => c.status === 'expired' || Boolean(c.statusReason));
  const twoWayTodoActive = connections.some((c) => c.status === 'active' && !c.statusReason && c.writeBackTodos);
  const lastSyncedAt = latestSyncedTimestamp(connections);
  const hasAnySync = connections.length > 0 || feed !== null;

  return (
    <div
      data-testid={inPopover ? 'calendar-sync-details-popover' : undefined}
      className={cn(
        'text-xs',
        inPopover || compact
          ? 'space-y-2.5'
          : 'flex flex-wrap items-center justify-between gap-2.5',
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <ProjectIcon name="calendar" className="size-3.5 text-subtle-foreground" />
        {loading ? (
          <span className="text-subtle-foreground" data-testid="calendar-sync-bar-loading">
            {t('loading')}
          </span>
        ) : !hasAnySync ? (
          <span className="text-subtle-foreground" data-testid="calendar-sync-bar-empty">
            {t('notConnected')}
          </span>
        ) : (
          <>
            {connections.map((conn) => {
              const broken = conn.status === 'expired' || Boolean(conn.statusReason);
              const providerLabel = t(`providers.${conn.provider}`);
              return (
                <Badge
                  key={conn.id}
                  variant={broken ? 'destructive' : 'secondary'}
                  data-testid={`calendar-sync-conn-${conn.provider}`}
                  className="max-w-full"
                >
                  <span className="truncate">
                    {compact || !conn.displayName ? providerLabel : `${providerLabel}: ${conn.displayName}`}
                  </span>
                </Badge>
              );
            })}
            {twoWayTodoActive && (
              <Badge variant="brand" data-testid="calendar-sync-two-way-badge">
                {t('twoWayTodosBadge')}
              </Badge>
            )}
            {feed !== null && (
              <Badge variant="outline" data-testid="calendar-sync-feed-badge">
                {feed.includeTitles ? t('icsFeedTitlesActive') : t('icsFeedActive')}
              </Badge>
            )}
            {attentionConnections.length > 0 && (
              <Badge variant="destructive" data-testid="calendar-sync-warning-badge">
                <ProjectIcon name="alertTriangle" className="size-3" />
                <span>{t('needsAttention', { count: attentionConnections.length })}</span>
              </Badge>
            )}
            {lastSyncedAt !== null && (
              <span className="text-subtle-foreground tabular-nums" data-testid="calendar-sync-last-synced">
                {t('lastSynced', { time: f.dateTime(lastSyncedAt) })}
              </span>
            )}
          </>
        )}
      </div>

      {writer && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Link
            to="/$slug/settings/sales"
            params={{ slug }}
            hash={BOOKING_SETTINGS_ID}
            data-testid="calendar-sync-manage-link"
            className={cn(
              buttonVariants({
                variant: attentionConnections.length > 0 ? 'destructive' : 'outline',
                size: compact || inPopover ? 'xs' : 'sm',
              }),
              'max-md:min-h-11',
            )}
          >
            {attentionConnections.length > 0
              ? t('fixConnection')
              : connections.length > 0
                ? t('manageCalendars')
                : t('connectCalendars')}
          </Link>
          <Button
            type="button"
            variant="outline"
            size={compact || inPopover ? 'xs' : 'sm'}
            onClick={onOpenFeedDialog}
            data-testid="calendar-sync-feed-btn"
            className="max-md:min-h-11"
          >
            {feed ? t('manageFeed') : t('subscribeFeed')}
          </Button>
        </div>
      )}
    </div>
  );
}

export function MyWorkCalendarSyncBar({
  slug,
  connections,
  feed,
  loading = false,
  writer,
  compact = false,
  onOpenFeedDialog,
  defaultOpen,
}: MyWorkCalendarSyncBarProps) {
  const t = useTranslations('myWork.syncBar');
  const attentionConnections = connections.filter((c) => c.status === 'expired' || Boolean(c.statusReason));
  const needsAttention = attentionConnections.length > 0;
  const hasAnySync = connections.length > 0 || feed !== null;

  if (needsAttention) {
    return (
      <section
        aria-label={t('label')}
        data-testid={compact ? 'split-rail-calendar-sync-bar' : 'my-work-calendar-sync-bar'}
        className={cn(
          'rounded-lg border border-destructive/40 bg-destructive/5 text-xs',
          compact ? 'p-2.5' : 'px-3 py-2.5',
        )}
      >
        <MyWorkCalendarSyncDetails
          slug={slug}
          connections={connections}
          feed={feed}
          loading={loading}
          writer={writer}
          compact={compact}
          onOpenFeedDialog={onOpenFeedDialog}
        />
      </section>
    );
  }

  const compactSummary = loading
    ? t('loading')
    : !hasAnySync
      ? t('compactNotConnected')
      : connections.length > 0
        ? t('compactConnected', { count: connections.length })
        : feed?.includeTitles
          ? t('icsFeedTitlesActive')
          : t('icsFeedActive');

  return (
    <section
      aria-label={t('label')}
      data-testid={compact ? 'split-rail-calendar-sync-bar' : 'my-work-calendar-sync-bar'}
      className="flex items-center gap-2"
    >
      <Popover defaultOpen={defaultOpen}>
        <PopoverTrigger
          data-testid="calendar-sync-status-trigger"
          render={
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-auto min-h-7 gap-1.5 rounded-full px-2.5 py-1 text-xs font-normal text-muted-foreground hover:text-foreground max-md:min-h-11"
            />
          }
        >
          <ProjectIcon name="calendar" className="size-3.5 shrink-0" />
          <span
            aria-hidden="true"
            className={cn(
              'size-2 shrink-0 rounded-full',
              loading ? 'bg-muted-foreground/40' : hasAnySync ? 'bg-label-green' : 'bg-muted-foreground/40',
            )}
          />
          <span className="truncate">{compactSummary}</span>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          data-testid="calendar-sync-popover"
          className="w-80 max-w-[calc(100vw-2rem)] p-3"
        >
          <MyWorkCalendarSyncDetails
            slug={slug}
            connections={connections}
            feed={feed}
            loading={loading}
            writer={writer}
            compact={compact}
            inPopover
            onOpenFeedDialog={onOpenFeedDialog}
          />
        </PopoverContent>
      </Popover>
    </section>
  );
}
