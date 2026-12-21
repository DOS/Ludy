// SPDX-License-Identifier: AGPL-3.0-only
// "Thời gian họp" (#4770, plan docs/plan/meetings.md L16), on the meetings page for an owner or an admin: how many meetings and minutes each member spent in a week, and the recurring series that may be worth
// trimming, each with the reason in words. Worked out by code from the meetings the person reads (an owner or an admin has no extra right to read a meeting), so it is "from the meetings you can read"; the people
// in a meeting are the recorder and the readers the recorder added. No meeting text, no AI, nothing stored, and nothing here changes a meeting or a series: a person decides what to trim.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { LOAD_SERIES_MIN_MEETINGS, LOAD_SERIES_WEEKS, LOAD_WEEKS_BACK_MAX, type LoadSeries, type LoadSignal } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { ErrorText } from './ui.tsx';
import { memberLabel } from './meeting-results.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { createOrgScopedKeepPreviousData } from '../lib/cache-epoch.ts';
import {
  LOAD_MEMBER_SORTS,
  copyInsightsText,
  formatWeeklyLoadSummary,
  sortLoadMembers,
  type LoadMemberSort,
} from '../lib/meeting-insights-workbench.ts';
import { readLiveOrgSlug } from '../lib/notes-cache-guard.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// A sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

const WEEKS_BACK_INT_PATTERN = /^(?:0|[1-9]\d*)$/;

/** Clamps a numeric count to a finite non-negative integer, falling back to 0 for malformed inputs. */
export function safeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

/** Clamps a duration in minutes to a finite non-negative integer, falling back to 0 for malformed inputs. */
export function safeMinutes(value: unknown): number {
  return safeNonNegativeInt(value);
}

/** Parses a week selector value as an integer in `[0, LOAD_WEEKS_BACK_MAX]`, returning null on invalid input. */
export function parseWeeksBack(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!WEEKS_BACK_INT_PATTERN.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > LOAD_WEEKS_BACK_MAX) return null;
  return parsed;
}

function queryKeyOrgSlug(queryKey: readonly unknown[] | undefined): string | null {
  if (!Array.isArray(queryKey)) return null;
  for (let i = queryKey.length - 1; i >= 0; i -= 1) {
    const part = queryKey[i];
    if (part && typeof part === 'object' && !Array.isArray(part) && 'orgSlug' in part) {
      const candidate = (part as { orgSlug?: unknown }).orgSlug;
      return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
    }
  }
  return null;
}

/** A length of time in words: "45 phút", "2 giờ", "1 giờ 30 phút". */
export function useDuration() {
  const t = useTranslations('meetings.load');
  return (minutes: number): string => {
    const safe = safeMinutes(minutes);
    const hours = Math.floor(safe / 60);
    const rest = safe % 60;
    if (hours === 0) return t('minutes', { minutes: rest });
    return rest === 0 ? t('hours', { hours }) : t('hoursMinutes', { hours, minutes: rest });
  };
}

export function formatSignalReason(
  tSignals: ReturnType<typeof useTranslations<'meetings.load.signals'>>,
  series: LoadSeries,
  signal: LoadSignal,
): string {
  const meetings = safeNonNegativeInt(series.meetings);
  switch (signal) {
    case 'few_people':
      return tSignals('few_people', { solo: safeNonNegativeInt(series.soloMeetings), meetings });
    case 'no_minutes':
      return tSignals('no_minutes', { withMinutes: safeNonNegativeInt(series.withMinutes), meetings });
    case 'items_piling': {
      const openItems = Array.isArray(series.openItems) ? series.openItems : [];
      return tSignals('items_piling', {
        latest: safeNonNegativeInt(openItems[0]),
        previous: safeNonNegativeInt(openItems[1]),
      });
    }
  }
}

function SeriesReason({ series, signal }: { series: LoadSeries; signal: LoadSignal }) {
  const t = useTranslations('meetings.load.signals');
  return <>{formatSignalReason(t, series, signal)}</>;
}

export function MeetingLoad({ slug }: { slug: string }) {
  return <MeetingLoadInner key={slug} slug={slug} />;
}

function MeetingLoadInner({ slug }: { slug: string }) {
  const t = useTranslations('meetings.load');
  const tSignals = useTranslations('meetings.load.signals');
  const duration = useDuration();
  const queryClient = useQueryClient();
  const trimHeadingId = `meeting-load-trim-${useId()}`;
  const [weeksBack, setWeeksBack] = useState(0);
  const [sortBy, setSortBy] = useState<LoadMemberSort>('minutes');
  const copyInFlightRef = useRef(false);
  const copyAttemptRef = useRef(0);
  const copyWithLock = useCallback(async (text: string): Promise<boolean> => {
    const attempt = ++copyAttemptRef.current;
    copyInFlightRef.current = true;
    try {
      return await copyInsightsText(text);
    } finally {
      if (copyAttemptRef.current === attempt) {
        copyInFlightRef.current = false;
      }
    }
  }, []);
  const copy = useCopyFeedback(copyWithLock);
  const { reset: resetCopyFeedback, run: runCopyFeedback } = copy;
  const resetCopy = useCallback(() => {
    copyAttemptRef.current += 1;
    copyInFlightRef.current = false;
    resetCopyFeedback();
  }, [resetCopyFeedback]);

  useEffect(
    () => () => {
      copyAttemptRef.current += 1;
      copyInFlightRef.current = false;
    },
    [],
  );

  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const role = orgQuery.data?.role;
  const allowed = role === 'owner' || role === 'admin';
  const loadOptions = orpc.meetings.load.week.queryOptions({ input: { weeksBack } });
  const keepOrgPreviousData = createOrgScopedKeepPreviousData(queryClient, slug, () => readLiveOrgSlug());
  const load = useQuery({
    ...loadOptions,
    queryKey: [...loadOptions.queryKey, { orgSlug: slug }],
    ...READ_ONCE,
    placeholderData: (previousData, previousQuery) =>
      previousData !== undefined && queryKeyOrgSlug(previousQuery?.queryKey) === slug
        ? keepOrgPreviousData(previousData, previousQuery)
        : undefined,
    enabled: allowed,
  });

  useEffect(() => {
    if (load.isPlaceholderData || load.isError) {
      resetCopy();
    }
  }, [load.isPlaceholderData, load.isError, resetCopy]);

  // Only an owner or an admin gets the card (the read refuses anyone else).
  if (!allowed) return null;
  const data = load.data;
  if (load.error && !data) return <ErrorText>{errorMessage(load.error)}</ErrorText>;
  if (!data) return null;
  const members = orgQuery.data?.members ?? [];
  const loadMembers = Array.isArray(data.members) ? data.members : [];
  const loadSeries = Array.isArray(data.series) ? data.series : [];
  const memberNameOf = (userId: string) => memberLabel(members, userId, t('someone'));
  const sortedMembers = sortLoadMembers(loadMembers, sortBy, memberNameOf);
  const summaryText = formatWeeklyLoadSummary(data, {
    sortBy,
    memberNameOf,
    formatDuration: duration,
    formatSignal: (series, signal) => formatSignalReason(tSignals, series, signal),
    labels: {
      title: t('title'),
      range: t('range', { from: data.weekStart, to: data.weekEnd }),
      total: t('total'),
      meetingsCount: (count) => t('memberMeetingsCount', { count: safeNonNegativeInt(count) }),
      someone: t('someone'),
      noMembers: t('noMembers'),
      trimTitle: t('trim.title'),
      trimNone: t('trim.none'),
      trimCount: (series) => t('trim.count', { count: safeNonNegativeInt(series.meetings), average: duration(series.averageMinutes) }),
      seriesCut: t('trim.cut'),
      readCut: t('trim.readCut'),
    },
  });
  const copyDisabled = load.isPlaceholderData || load.isError || summaryText === '';
  const handleWeeksBackChange = (raw: string) => {
    const next = parseWeeksBack(raw);
    if (next === null || next === weeksBack) return;
    resetCopy();
    setWeeksBack(next);
  };
  const handleSortChange = (mode: LoadMemberSort) => {
    if (mode === sortBy) return;
    resetCopy();
    setSortBy(mode);
  };
  const handleCopy = () => {
    if (copyDisabled || copyInFlightRef.current) return;
    copyInFlightRef.current = true;
    runCopyFeedback(summaryText);
  };

  return (
    <Card data-testid="meeting-load" aria-busy={load.isFetching}>
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">
          {t('title')}
        </CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t('description')}</span>
          <NativeSelect
            className="max-md:min-h-11"
            aria-label={t('week')}
            value={String(weeksBack)}
            onChange={(e) => handleWeeksBackChange(e.target.value)}
          >
            {Array.from({ length: LOAD_WEEKS_BACK_MAX + 1 }, (_, back) => (
              <NativeSelectOption key={back} value={String(back)}>
                {back === 0 ? t('thisWeek') : back === 1 ? t('lastWeek') : t('weeksAgo', { count: back })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {load.error && <ErrorText>{errorMessage(load.error)}</ErrorText>}
        <section className="space-y-2" aria-label={t('week')}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground" data-testid="load-range">
              {t('range', { from: data.weekStart, to: data.weekEnd })}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                disabled={copyDisabled}
                onClick={handleCopy}
                data-testid="load-copy-summary"
              >
                {copy.state === 'copied' ? t('copiedSummary') : t('copySummary')}
              </Button>
              <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="load-copy-status">
                {copy.state === 'copied' ? t('copiedSummaryStatus') : copy.state === 'failed' ? t('copySummaryFailed') : null}
              </span>
            </div>
          </div>
          {sortedMembers.length >= 2 && (
            <div role="group" aria-label={t('sortLabel')} className="flex flex-wrap items-center gap-1.5" data-testid="load-member-sort">
              {LOAD_MEMBER_SORTS.map((mode) => (
                <Button
                  key={mode}
                  type="button"
                  size="sm"
                  variant={sortBy === mode ? 'default' : 'outline'}
                  className="max-md:min-h-11"
                  aria-pressed={sortBy === mode}
                  onClick={() => handleSortChange(mode)}
                  data-testid={`load-sort-${mode}`}
                >
                  {mode === 'minutes' ? t('sortByMinutes') : t('sortByMeetings')}
                </Button>
              ))}
            </div>
          )}
          {sortedMembers.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="load-empty">
              {t('noMembers')}
            </p>
          ) : (
            <Table
              data-testid="load-members"
              container={{ tabIndex: 0, role: 'region', 'aria-label': t('week'), className: 'focus-visible:outline-2 focus-visible:outline-ring' }}
            >
              <TableHeader>
                <TableRow className="text-muted-foreground">
                  <TableHead scope="col" className="py-1 pr-3 pl-0">
                    {t('member')}
                  </TableHead>
                  <TableHead scope="col" aria-sort={sortBy === 'meetings' ? 'descending' : 'none'} className="py-1 pr-3 text-right">
                    {t('meetings')}
                  </TableHead>
                  <TableHead scope="col" aria-sort={sortBy === 'minutes' ? 'descending' : 'none'} className="py-1 pr-0 text-right">
                    {t('time')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sortedMembers.map((m) => (
                  <TableRow key={m.userId} data-testid="load-member-row">
                    <TableHead scope="row" className="h-auto py-1.5 pr-3 pl-0 font-normal">
                      {memberNameOf(m.userId)}
                    </TableHead>
                    <TableCell className="py-1.5 pr-3 text-right tabular-nums">{safeNonNegativeInt(m.meetings)}</TableCell>
                    <TableCell className="py-1.5 pr-0 text-right tabular-nums">{duration(m.minutes)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
              <TableFooter>
                <TableRow data-testid="load-total">
                  <TableHead scope="row" className="h-auto py-1.5 pr-3 pl-0 font-medium">
                    {t('total')}
                  </TableHead>
                  <TableCell className="py-1.5 pr-3 text-right tabular-nums">{safeNonNegativeInt(data.meetings)}</TableCell>
                  <TableCell className="py-1.5 pr-0 text-right tabular-nums">{duration(data.personMinutes)}</TableCell>
                </TableRow>
              </TableFooter>
            </Table>
          )}
          <p className="text-xs text-muted-foreground">{t('basis')}</p>
        </section>
        <section className="space-y-2" aria-labelledby={trimHeadingId}>
          <h3 id={trimHeadingId} className="text-sm font-medium">
            {t('trim.title')}
          </h3>
          <p className="text-xs text-muted-foreground">{t('trim.hint', { weeks: LOAD_SERIES_WEEKS, min: LOAD_SERIES_MIN_MEETINGS })}</p>
          {loadSeries.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="load-series-empty">
              {t('trim.none')}
            </p>
          ) : (
            <ul className="space-y-2" data-testid="load-series">
              {loadSeries.map((s) => (
                <li key={s.seriesId} className="space-y-1 rounded-md border p-2 text-sm" data-testid="load-series-row">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link to="/$slug/meetings/$id" params={{ slug, id: s.latestMeetingId }} className={`text-link underline ${PHONE_TARGET}`}>
                      {s.title}
                    </Link>
                    <Badge variant="outline">{t('trim.count', { count: safeNonNegativeInt(s.meetings), average: duration(s.averageMinutes) })}</Badge>
                  </div>
                  <ul className="list-disc pl-5 text-xs text-muted-foreground">
                    {(Array.isArray(s.signals) ? s.signals : []).map((signal) => (
                      <li key={signal}>
                        <SeriesReason series={s} signal={signal} />
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
          {data.seriesCut && <p className="text-xs text-muted-foreground">{t('trim.cut')}</p>}
          {data.readCut && <p className="text-xs text-muted-foreground">{t('trim.readCut')}</p>}
        </section>
      </CardContent>
    </Card>
  );
}
