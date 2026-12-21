// SPDX-License-Identifier: AGPL-3.0-only
// How each speaker spoke (#4919): speaking pace in words per minute, the share of filler words with the three most used, and the longest stretch without a pause, per speaker label, on a meeting's page.
// Counted by code on the server from the lines the caller may read (meetings.speaking_style.get: the transcript page's reader rule, a reader's figures rest on the published lines and the recorder's on the
// draft), so there is no model call and no AI budget use, nothing is written, and the answer holds numbers and words of a fixed list, never a transcript line. Speaker names are plain text. The figures are
// facts about the transcript, with no score or judgment of a person.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SpeakerStyle } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { clock } from './meeting-transcript.tsx';
import { orpc } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import {
  SPEAKING_STYLE_SORTS,
  copyAnalyticsText,
  formatSpeakingStyleSummary,
  sortSpeakingStyleSpeakers,
  type SpeakingStyleSort,
} from '../lib/meeting-analytics-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// A sensitive read that leaves one audit row, so no refetch on focus or remount; the transcript's edits invalidate it.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

// A finite, non-negative number, or 0 for NaN, Infinity and negative values from a malformed answer.
function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

// A finite, non-negative number, or null when the value is missing or malformed.
function safeNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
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

// A speaker name or filler word as one line of plain text: no C0/C1 or BiDi/format controls, no lone surrogates, collapsed whitespace, NFC.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb]/gu;
const LONE_SURROGATES = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/gu;
function cleanLabel(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return value.replace(LONE_SURROGATES, '').replace(UNSAFE_CHARS, ' ').normalize('NFC').replace(/\s+/gu, ' ').trim();
}

// A share of words as a percentage with one decimal ("3,4%"), in the reader's language; 0% for a malformed share.
function percent(share: number, locale: string): string {
  return `${numberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Math.min(100, safeCount(share) * 100))}%`;
}

// Keyed by `meetingId` so sort selection and copy feedback reset cleanly when switching meetings.
function MeetingSpeakingStyleCard({ speakers }: { speakers: readonly SpeakerStyle[] }) {
  const t = useTranslations('meetings.speakingStyle');
  const locale = useLocale();
  const [sortBy, setSortBy] = useState<SpeakingStyleSort>('wpm');
  const copy = useCopyFeedback(copyAnalyticsText);
  const { reset: resetCopy } = copy;

  const sortedSpeakers = sortSpeakingStyleSpeakers(speakers, sortBy);
  const summaryText = formatSpeakingStyleSummary(sortedSpeakers, {
    formatPercent: (share) => percent(share, locale),
    formatTime: safeClock,
    labels: {
      title: t('title'),
      speakerFallback: t('speakerFallback'),
      pace: (wpm) => t('copyPace', { wpm }),
      paceNone: t('copyPaceNone'),
      fillers: (count, pct) => t('copyFillers', { count, pct }),
      topFillers: (list) => t('copyTopFillers', { list }),
      stretch: (time) => t('copyStretch', { time }),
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
    <Card data-testid="meeting-speaking-style">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">
          {t('title')}
        </CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('desc')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {speakers.length >= 2 && (
            <div role="group" aria-label={t('sortLabel')} className="flex flex-wrap items-center gap-1.5" data-testid="speaking-style-sort">
              {SPEAKING_STYLE_SORTS.map((mode) => (
                <Button
                  key={mode}
                  type="button"
                  size="sm"
                  variant={sortBy === mode ? 'default' : 'outline'}
                  aria-pressed={sortBy === mode}
                  className="max-md:min-h-11"
                  onClick={() => setSortBy(mode)}
                  data-testid={`speaking-style-sort-${mode}`}
                >
                  {t(`sort.${mode}`)}
                </Button>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={summaryText === ''}
              onClick={() => copy.run(summaryText)}
              data-testid="speaking-style-copy"
            >
              {copy.state === 'copied' ? t('copiedSummary') : t('copySummary')}
            </Button>
            <span
              role="status"
              aria-live="polite"
              className={copy.state === 'failed' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
              data-testid="speaking-style-copy-status"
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
              <TableHead scope="col" className="py-1 pr-3 text-right">
                {t('pace')}
              </TableHead>
              <TableHead scope="col" className="py-1 pr-3 text-right">
                {t('fillers')}
              </TableHead>
              <TableHead scope="col" className="py-1 pr-3">
                {t('topFillers')}
              </TableHead>
              <TableHead scope="col" className="py-1 pr-0 text-right">
                {t('stretch')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sortedSpeakers.map((s) => {
              const name = cleanLabel(s.speaker) || t('speakerFallback');
              const wpm = safeNumberOrNull(s.wordsPerMinute);
              const fillerTop = Array.isArray(s.fillerTop)
                ? s.fillerTop.map((f) => ({ word: cleanLabel(f?.word), count: Math.round(safeCount(f?.count)) })).filter((f) => f.word !== '' && f.count > 0)
                : [];
              return (
                <TableRow key={rowKey(name)} data-testid="speaking-style-row">
                  <TableHead scope="row" className="h-auto py-1.5 pr-3 pl-0 font-normal">
                    {name}
                  </TableHead>
                  <TableCell className="py-1.5 pr-3 text-right tabular-nums">{wpm === null ? t('paceNone') : Math.round(wpm)}</TableCell>
                  <TableCell className="py-1.5 pr-3 text-right tabular-nums">
                    {Math.round(safeCount(s.fillerWords))} <span className="text-xs text-muted-foreground">({percent(s.fillerShare, locale)})</span>
                  </TableCell>
                  <TableCell className="py-1.5 pr-3 whitespace-normal">{fillerTop.length === 0 ? t('none') : fillerTop.map((f) => `${f.word} ×${f.count}`).join(', ')}</TableCell>
                  <TableCell className="py-1.5 pr-0 text-right font-mono text-xs tabular-nums">{safeClock(s.longestStretchSeconds)}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
        <p className="mt-2 text-xs text-muted-foreground">{t('note')}</p>
      </CardContent>
    </Card>
  );
}

export function MeetingSpeakingStyle({ meetingId }: { meetingId: string }) {
  const id = typeof meetingId === 'string' ? meetingId.trim() : '';
  // A blank id would leave a sensitive audited read for nothing.
  const query = useQuery({ ...orpc.meetings.speakingStyle.get.queryOptions({ input: { meetingId: id } }), ...READ_ONCE, enabled: id !== '' });
  // Nothing while loading, when the read failed (a 404 after the text retention date) or when no line has text and a length.
  if (id === '' || query.error || !query.data || !Array.isArray(query.data.speakers) || query.data.speakers.length === 0) return null;
  // Keyed by org and meeting, so another org's sort or copy state never carries over.
  return <MeetingSpeakingStyleCard key={`${getCurrentOrg() ?? ''}:${id}`} speakers={query.data.speakers} />;
}
