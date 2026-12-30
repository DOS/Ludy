// SPDX-License-Identifier: AGPL-3.0-only
// Slim 1-line next-meeting banner for /meetings (#14037).
// Reuses calendar.unifiedRange and renders null whenever no meeting is currently running or upcoming today.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { DEFAULT_TIME_ZONE } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { HUB_TODAY_LAYERS, buildHubTodayMeetings, hubTodayRange } from '../lib/meetings-hub-today.ts';
import { meetingsInstalled } from './linked-meetings.tsx';

const CLOCK_TICK_MS = 30_000;
const TODAY_POLL_MS = 60_000;

export interface MeetingsNextBannerProps {
  readonly slug: string;
  readonly onOpenTodayTab: () => void;
  readonly nowMs?: number | undefined;
}

export function MeetingsNextBanner({ slug, onOpenTodayTab, nowMs }: MeetingsNextBannerProps) {
  const t = useTranslations('meetings.nextMeetingBanner');
  const tToday = useTranslations('meetings.hub.today');
  const tAgenda = useTranslations('meetings.agenda');
  const f = useFormat();
  const on = meetingsInstalled();

  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
  const now = nowMs ?? liveNowMs;

  useEffect(() => {
    if (nowMs !== undefined || !on) return;
    const id = setInterval(() => setLiveNowMs(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(id);
  }, [nowMs, on]);

  const range = hubTodayRange(now);
  const today = useQuery({
    ...orpc.calendar.unifiedRange.queryOptions({
      input: { from: range.from, to: range.to, timeZone: DEFAULT_TIME_ZONE, layers: HUB_TODAY_LAYERS },
    }),
    enabled: on,
    staleTime: 30_000,
    refetchInterval: nowMs === undefined ? TODAY_POLL_MS : false,
  });

  const { meetings, more } = useMemo(() => buildHubTodayMeetings(today.data?.items, now, 1), [today.data?.items, now]);
  const next = meetings[0];

  if (!on || !next) return null;

  return (
    <section
      aria-label={t('label')}
      data-testid="meetings-next-banner"
      className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-xs"
    >
      {next.status !== null && (
        <Badge variant={next.status === 'in_progress' ? 'success' : 'warning'} className="shrink-0">
          {tAgenda(next.status === 'in_progress' ? 'statusInProgress' : 'statusStartingSoon')}
        </Badge>
      )}
      <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
        {f.time(next.startsAt)}
        {' - '}
        {f.time(next.endsAt)}
      </span>
      <span className="min-w-0 flex-1 basis-40 truncate font-medium text-foreground">
        {next.title || tAgenda('untitled')}
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {next.joinUrl !== null && (
          <a
            href={next.joinUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="meetings-next-banner-join"
            className={buttonVariants({ variant: 'outline', size: 'xs', className: 'max-md:min-h-11' })}
          >
            {tAgenda('join')}
          </a>
        )}
        {next.joinUrl === null && next.booking && (
          <Link
            to="/$slug/bookings"
            params={{ slug }}
            data-testid="meetings-next-banner-booking"
            className={buttonVariants({ variant: 'outline', size: 'xs', className: 'max-md:min-h-11' })}
          >
            {tToday('openBooking')}
          </Link>
        )}
        {more > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onOpenTodayTab}
            data-testid="meetings-next-banner-more"
            className="text-muted-foreground tabular-nums hover:text-foreground max-md:min-h-11"
          >
            {t('more', { count: more })}
          </Button>
        )}
      </div>
    </section>
  );
}
