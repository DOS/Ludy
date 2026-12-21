// SPDX-License-Identifier: AGPL-3.0-only
// Who did the talking (#4765): each speaker's talk time and share, turns, longest monologue and the questions they asked (#8845: lines that end in a question mark or a closed list of
// Vietnamese question words, and how many per 10 minutes of their talk time), on a meeting's page and as one line under the published summary. Worked out in code
// (lib/talk-time.ts) from the transcript lines the page already reads, so there is no model call, no new request and no new audit row, a reader sees the figures of the lines they may read
// and the figures go when the transcript does. Speaker names are shown as plain text.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { clock } from './meeting-transcript.tsx';
import { orpc } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import {
  TALK_TIME_SORTS,
  copyAnalyticsText,
  formatTalkTimeSummary,
  sortTalkTimeSpeakers,
  type TalkTimeSort,
} from '../lib/meeting-analytics-workbench.ts';
import { speakerFigures, wholePercents, type SpeakerFigures } from '../lib/talk-time.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// The same query, with the same cache entry, as the transcript panel: a sensitive read that leaves one audit row, so no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

// How many names the one-line summary lists before it says "and N others".
const SUMMARY_LINE_SPEAKERS = 3;

// A finite, non-negative number, or 0 for NaN, Infinity and negative values.
function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

// A whole percentage clamped to 0..100 (a progress bar's width and its label).
function safePercent(value: unknown): number {
  return Math.min(100, Math.round(safeCount(value)));
}

// Intl.NumberFormat throws a RangeError on a malformed locale tag: fall back to vi-VN, then en.
function numberFormat(locale: string, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  for (const tag of [locale, 'vi-VN', 'en']) {
    try {
      return new Intl.NumberFormat(tag, options);
    } catch {
      // try the next tag
    }
  }
  return new Intl.NumberFormat(undefined, options);
}

// `clock` with a malformed duration shown as 0:00 instead of NaN:NaN.
function safeClock(seconds: unknown): string {
  return clock(safeCount(seconds));
}

// A speaker name as one line of plain text: no C0/C1 or BiDi/format controls, no lone surrogates, collapsed whitespace, NFC.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb]/gu;
const LONE_SURROGATES = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/gu;
function cleanLabel(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return value.replace(LONE_SURROGATES, '').replace(UNSAFE_CHARS, ' ').normalize('NFC').replace(/\s+/gu, ' ').trim();
}

// The figures of the meeting for the caller, or null while loading, with no transcript, with fewer than two speakers (one person talking has nothing to compare), or when the last read of the
// transcript failed (a refetch that fails keeps the lines of the earlier read, and the transcript panel shows the error instead of them, so the figures go too: a 404 after the text retention date).
// `publishedOnly` keeps the published lines, for the line under the published summary: the recorder's draft is not what a reader sees there.
// A blank id reads nothing: it would leave a sensitive audited read for nothing.
function useFigures(meetingId: string, publishedOnly = false): SpeakerFigures | null {
  const id = typeof meetingId === 'string' ? meetingId.trim() : '';
  const transcript = useQuery({ ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId: id } }), ...READ_ONCE, enabled: id !== '' });
  if (id === '' || transcript.error || !transcript.data || !Array.isArray(transcript.data.segments)) return null;
  const lines = publishedOnly ? transcript.data.segments.filter((s) => s.stage === 'published') : transcript.data.segments;
  const figures = speakerFigures(lines);
  return figures && figures.speakers.length >= 2 ? figures : null;
}

// Questions per 10 minutes with one decimal in the reader's language ("2,5"); a dash while the speaker has not talked long enough for a rate to mean anything.
function rate(value: number | null, locale: string, none: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return none;
  return numberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value);
}

// Keyed by `meetingId` so sort selection and copy feedback reset cleanly when switching meetings.
function MeetingTalkTimeCard({ figures }: { figures: SpeakerFigures }) {
  const t = useTranslations('meetings.talkTime');
  const locale = useLocale();
  const [sortBy, setSortBy] = useState<TalkTimeSort>('talkMs');
  const copy = useCopyFeedback(copyAnalyticsText);
  const { reset: resetCopy } = copy;

  const canonicalPercents = wholePercents(figures.speakers.map((s) => safeCount(s.share)));
  // Each row keeps its own percentage by identity, so two speakers with the same label never overwrite each other.
  const percentOf = new Map(figures.speakers.map((s, i) => [s, safePercent(canonicalPercents[i])]));
  // The summary's name map keeps the first speaker of a label (sorted rows fall back to their own share otherwise).
  const percentsBySpeaker = new Map<string, number>();
  for (const s of figures.speakers) {
    if (typeof s.speaker === 'string' && !percentsBySpeaker.has(s.speaker)) percentsBySpeaker.set(s.speaker, percentOf.get(s) ?? 0);
  }
  const sortedSpeakers = sortTalkTimeSpeakers(figures.speakers, sortBy);
  const summaryText = formatTalkTimeSummary(sortedSpeakers, {
    percentsBySpeaker,
    formatTime: safeClock,
    formatRate: (value) => rate(value, locale, t('questionsNone')),
    labels: {
      title: t('title'),
      speakerFallback: t('speakerFallback'),
      turns: (count) => t('copyTurns', { count }),
      longest: (time) => t('copyLongest', { time }),
      questions: (count) => t('copyQuestions', { count }),
      per10Min: (value) => t('copyPer10Min', { rate: value }),
      factualNote: t('copyFactualNote'),
    },
  });

  // A new order or new figures make an earlier "Copied" untrue: drop it.
  useEffect(() => {
    resetCopy();
  }, [sortBy, summaryText, resetCopy]);

  // Row keys stay unique when two speakers share a label; a cleaned name holds no control character, so the U+0000 separator cannot collide.
  const keyCounts = new Map<string, number>();
  const rowKey = (name: string): string => {
    const seen = keyCounts.get(name) ?? 0;
    keyCounts.set(name, seen + 1);
    return `${name}\u0000${seen}`;
  };

  return (
    <Card data-testid="meeting-talk-time">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">
          {t('title')}
        </CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('desc')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div role="group" aria-label={t('sortLabel')} className="flex flex-wrap items-center gap-1.5" data-testid="talk-time-sort">
            {TALK_TIME_SORTS.map((mode) => (
              <Button
                key={mode}
                type="button"
                size="sm"
                variant={sortBy === mode ? 'default' : 'outline'}
                aria-pressed={sortBy === mode}
                className="max-md:min-h-11"
                onClick={() => setSortBy(mode)}
                data-testid={`talk-time-sort-${mode}`}
              >
                {t(`sort.${mode}`)}
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={summaryText === ''}
              onClick={() => copy.run(summaryText)}
              data-testid="talk-time-copy"
            >
              {copy.state === 'copied' ? t('copiedSummary') : t('copySummary')}
            </Button>
            <span
              role="status"
              aria-live="polite"
              className={copy.state === 'failed' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
              data-testid="talk-time-copy-status"
            >
              {copy.state === 'copied' ? t('copiedSummaryStatus') : copy.state === 'failed' ? t('copyFailed') : null}
            </span>
          </div>
        </div>
        <Table container={{ tabIndex: 0, role: 'region', 'aria-label': t('title'), className: 'focus-visible:outline-2 focus-visible:outline-ring' }}>
          <TableHeader>
            <TableRow className="text-muted-foreground">
              <TableHead scope="col" className="py-1 pr-3 pl-0">
                {t('speaker')}
              </TableHead>
              <TableHead scope="col" className="py-1 pr-3">
                {t('share')}
              </TableHead>
              <TableHead scope="col" className="py-1 pr-3 text-right">
                {t('time')}
              </TableHead>
              <TableHead scope="col" className="py-1 pr-3 text-right">
                {t('turns')}
              </TableHead>
              <TableHead scope="col" className="py-1 pr-3 text-right">
                {t('longest')}
              </TableHead>
              <TableHead scope="col" className="py-1 pr-3 text-right">
                {t('questions')}
              </TableHead>
              <TableHead scope="col" className="py-1 pr-0 text-right">
                {t('questionsRate')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sortedSpeakers.map((s) => {
              const pct = percentOf.get(s) ?? 0;
              const name = cleanLabel(s.speaker) || t('speakerFallback');
              return (
                <TableRow key={rowKey(name)} data-testid="talk-time-row">
                  <TableHead scope="row" className="h-auto py-1.5 pr-3 pl-0 font-normal">
                    {name}
                  </TableHead>
                  <TableCell className="py-1.5 pr-3">
                    <div className="flex items-center gap-2">
                      <div className="h-2 w-24 overflow-hidden rounded bg-muted" aria-hidden="true">
                        <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
                      </div>
                      <span className="tabular-nums">{pct}%</span>
                    </div>
                  </TableCell>
                  <TableCell className="py-1.5 pr-3 text-right font-mono text-xs tabular-nums">{safeClock(s.seconds)}</TableCell>
                  <TableCell className="py-1.5 pr-3 text-right tabular-nums">{Math.round(safeCount(s.turns))}</TableCell>
                  <TableCell className="py-1.5 pr-3 text-right font-mono text-xs tabular-nums">{safeClock(s.longestMonologue)}</TableCell>
                  <TableCell className="py-1.5 pr-3 text-right tabular-nums">{Math.round(safeCount(s.questions))}</TableCell>
                  <TableCell className="py-1.5 pr-0 text-right tabular-nums">{rate(s.questionsPer10Min, locale, t('questionsNone'))}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
        <p className="mt-2 text-xs text-muted-foreground">{t('questionsNote')}</p>
      </CardContent>
    </Card>
  );
}

export function MeetingTalkTime({ meetingId }: { meetingId: string }) {
  const figures = useFigures(meetingId);
  if (!figures) return null;
  // Keyed by org and meeting, so another org's sort or copy state never carries over.
  return <MeetingTalkTimeCard key={`${getCurrentOrg() ?? ''}:${typeof meetingId === 'string' ? meetingId.trim() : ''}`} figures={figures} />;
}

// The one line under the published summary: the biggest shares by name, "and N others" for the rest.
export function TalkTimeLine({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.talkTime');
  const figures = useFigures(meetingId, true);
  if (!figures) return null;
  const percents = wholePercents(figures.speakers.map((s) => safeCount(s.share)));
  const fallback = t('speakerFallback');
  const listed = figures.speakers.slice(0, SUMMARY_LINE_SPEAKERS).map((s, i) => `${cleanLabel(s.speaker) || fallback} ${safePercent(percents[i])}%`);
  const others = figures.speakers.length - listed.length;
  const list = listed.join(', ');
  return (
    <p className="text-xs text-muted-foreground" data-testid="talk-time-line">
      {others > 0 ? t('lineMore', { list, count: others }) : t('line', { list })}
    </p>
  );
}
