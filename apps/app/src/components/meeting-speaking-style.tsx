// SPDX-License-Identifier: AGPL-3.0-only
// How each speaker spoke (#4919): speaking pace in words per minute, the share of filler words with the three most used, and the longest stretch without a pause, per speaker label, on a meeting's page.
// Counted by code on the server from the lines the caller may read (meetings.speaking_style.get: the transcript page's reader rule, a reader's figures rest on the published lines and the recorder's on the
// draft), so there is no model call and no AI budget use, nothing is written, and the answer holds numbers and words of a fixed list, never a transcript line. Speaker names are plain text. The figures are
// facts about the transcript, with no score or judgment of a person.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SpeakerStyle } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { clock } from './meeting-transcript.tsx';
import { orpc } from '../lib/api.ts';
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

// A share of words as a percentage with one decimal ("3,4%"), in the reader's language.
function percent(share: number, locale: string): string {
  return `${new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(share * 100)}%`;
}

// Keyed by `meetingId` so sort selection and copy feedback reset cleanly when switching meetings.
function MeetingSpeakingStyleCard({ speakers }: { speakers: readonly SpeakerStyle[] }) {
  const t = useTranslations('meetings.speakingStyle');
  const locale = useLocale();
  const [sortBy, setSortBy] = useState<SpeakingStyleSort>('wpm');
  const copy = useCopyFeedback(copyAnalyticsText);

  const sortedSpeakers = sortSpeakingStyleSpeakers(speakers, sortBy);
  const summaryText = formatSpeakingStyleSummary(sortedSpeakers, {
    formatPercent: (share) => percent(share, locale),
    formatTime: clock,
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
            <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="speaking-style-copy-status">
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
            {sortedSpeakers.map((s) => (
              <TableRow key={s.speaker} data-testid="speaking-style-row">
                <TableHead scope="row" className="h-auto py-1.5 pr-3 pl-0 font-normal">
                  {s.speaker}
                </TableHead>
                <TableCell className="py-1.5 pr-3 text-right tabular-nums">{s.wordsPerMinute === null ? t('paceNone') : s.wordsPerMinute}</TableCell>
                <TableCell className="py-1.5 pr-3 text-right tabular-nums">
                  {s.fillerWords} <span className="text-xs text-muted-foreground">({percent(s.fillerShare, locale)})</span>
                </TableCell>
                <TableCell className="py-1.5 pr-3 whitespace-normal">{s.fillerTop.length === 0 ? t('none') : s.fillerTop.map((f) => `${f.word} ×${f.count}`).join(', ')}</TableCell>
                <TableCell className="py-1.5 pr-0 text-right font-mono text-xs tabular-nums">{clock(s.longestStretchSeconds)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <p className="mt-2 text-xs text-muted-foreground">{t('note')}</p>
      </CardContent>
    </Card>
  );
}

export function MeetingSpeakingStyle({ meetingId }: { meetingId: string }) {
  const query = useQuery({ ...orpc.meetings.speakingStyle.get.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  // Nothing while loading, when the read failed (a 404 after the text retention date) or when no line has text and a length.
  if (query.error || !query.data || query.data.speakers.length === 0) return null;
  return <MeetingSpeakingStyleCard key={meetingId} speakers={query.data.speakers} />;
}
