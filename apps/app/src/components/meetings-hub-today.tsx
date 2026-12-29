// SPDX-License-Identifier: AGPL-3.0-only
// The "Today" panel of the Meetings home (Epic #13354, Slice 3): the meetings left today on the member's Unified
// Calendar, each with a one-click Join, or an empty state that offers to schedule one or to record AI Minutes.
// It reads calendar.unifiedRange, so a meeting just scheduled in Ludy shows with no outside calendar connected.
// Read-only and the same with AI off.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { DEFAULT_TIME_ZONE } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { HUB_TODAY_LAYERS, buildHubTodayMeetings, hubTodayRange } from '../lib/meetings-hub-today.ts';
import { pollEvery, SAFETY_POLL_MS, useStreamLive } from '../lib/stream-hook.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { meetingsInstalled } from './linked-meetings.tsx';

const CLOCK_TICK_MS = 30_000;

export interface MeetingsHubTodayPanelProps {
  readonly slug: string;
  /** Opens the schedule dialog; null for a member who may only read. */
  readonly onSchedule: (() => void) | null;
  /** Fixes the clock in tests. */
  readonly nowMs?: number | undefined;
}

export function MeetingsHubTodayPanel({ slug, onSchedule, nowMs }: MeetingsHubTodayPanelProps) {
  const t = useTranslations('meetings.hub.today');
  const tHub = useTranslations('meetings.hub');
  const tAgenda = useTranslations('meetings.agenda');
  const f = useFormat();
  const idPrefix = useId();
  const headingId = `${idPrefix}-heading`;
  const on = meetingsInstalled();

  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
  const now = nowMs ?? liveNowMs;
  // The clock ends a meeting that is over, marks the one about to start and moves the range on at midnight.
  useEffect(() => {
    if (nowMs !== undefined || !on) return;
    const id = setInterval(() => setLiveNowMs(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(id);
  }, [nowMs, on]);

  const streamLive = useStreamLive();
  const range = hubTodayRange(now);
  const today = useQuery({
    ...orpc.calendar.unifiedRange.queryOptions({
      input: { from: range.from, to: range.to, timeZone: DEFAULT_TIME_ZONE, layers: HUB_TODAY_LAYERS },
    }),
    enabled: on,
    staleTime: 30_000,
    refetchInterval: nowMs === undefined ? pollEvery(streamLive, 60_000, SAFETY_POLL_MS) : false,
  });
  const items = today.data?.items;
  const { meetings, more } = useMemo(() => buildHubTodayMeetings(items, now), [items, now]);

  if (!on) return null;

  return (
    <section
      aria-labelledby={headingId}
      data-testid="meetings-hub-today"
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 id={headingId} className="text-sm font-semibold text-foreground">
          {t('title')}
        </h2>
        <Link
          to="/$slug/calendar"
          params={{ slug }}
          data-testid="meetings-hub-today-calendar"
          className={`text-xs font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}
        >
          {t('openCalendar')}
        </Link>
      </div>

      {today.data === undefined && today.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid="meetings-hub-today-error">
          <span>{t('loadFailed')}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => void today.refetch()}>
            {t('retry')}
          </Button>
        </div>
      ) : today.data === undefined ? (
        <div role="status" className="space-y-2 py-1" data-testid="meetings-hub-today-loading">
          <span className="sr-only">{t('loading')}</span>
          <div aria-hidden="true" className="h-7 rounded-md bg-muted motion-safe:animate-pulse" />
          <div aria-hidden="true" className="h-7 rounded-md bg-muted motion-safe:animate-pulse" />
        </div>
      ) : meetings.length === 0 ? (
        <div className="space-y-2 py-1" data-testid="meetings-hub-today-empty">
          <p className="text-sm text-muted-foreground">{t(onSchedule ? 'empty' : 'emptyReadOnly')}</p>
          {onSchedule && (
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" onClick={onSchedule} data-testid="meetings-hub-today-schedule">
                {tHub('scheduleMeeting')}
              </Button>
              <Link
                to="/$slug/meetings/record"
                params={{ slug }}
                data-testid="meetings-hub-today-minutes"
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                {t('startMinutes')}
              </Link>
            </div>
          )}
        </div>
      ) : (
        <>
          <ul aria-labelledby={headingId} className="divide-y divide-border/70">
            {meetings.map((meeting, index) => {
              const titleId = `${idPrefix}-title-${index}`;
              return (
                <li
                  key={meeting.id}
                  data-testid="meetings-hub-today-item"
                  className="flex items-center gap-3 py-2 text-sm first:pt-0 last:pb-0"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p id={titleId} className="font-medium break-words text-foreground">
                      {meeting.title || tAgenda('untitled')}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                      <span className="tabular-nums">
                        {f.time(meeting.startsAt)}
                        {' - '}
                        {f.time(meeting.endsAt)}
                      </span>
                      {meeting.status !== null && (
                        <Badge variant={meeting.status === 'in_progress' ? 'success' : 'warning'}>
                          {tAgenda(meeting.status === 'in_progress' ? 'statusInProgress' : 'statusStartingSoon')}
                        </Badge>
                      )}
                      {meeting.service && <span>{tAgenda(`service.${meeting.service}`)}</span>}
                      {meeting.joinUrl === null && !meeting.booking && <span>{t('noLink')}</span>}
                    </div>
                  </div>
                  {meeting.joinUrl !== null && (
                    <a
                      href={meeting.joinUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-describedby={titleId}
                      data-testid="meetings-hub-today-join"
                      className={buttonVariants({ variant: 'outline', size: 'sm' })}
                    >
                      {tAgenda('join')}
                    </a>
                  )}
                  {meeting.joinUrl === null && meeting.booking && (
                    <Link
                      to="/$slug/bookings"
                      params={{ slug }}
                      aria-describedby={titleId}
                      data-testid="meetings-hub-today-booking"
                      className={buttonVariants({ variant: 'outline', size: 'sm' })}
                    >
                      {t('openBooking')}
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
          {more > 0 && (
            <p className="text-xs text-muted-foreground" data-testid="meetings-hub-today-more">
              {t('more', { count: more })}
            </p>
          )}
        </>
      )}
    </section>
  );
}
