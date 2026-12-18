// SPDX-License-Identifier: AGPL-3.0-only
// "Ai cam kết làm gì" (#3954): the recorder's own Vy reads the transcript once, on a click, and lists for each speaker what they said they would do and what they said was decided. Each line shows the time of the
// transcript line it rests on and a click takes the transcript there. The answer lives only in this component's state: nothing is saved, shared or made a task from here. Lines are plain text; the speaker is the
// transcript's own label. Absent when AI is off (the status says so), for a person who is not the recorder, and for a meeting with no transcript.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { CommitmentsAnswer } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { ErrorText } from './ui.tsx';
import { clock } from './meeting-transcript.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  COMMITMENT_KIND_FILTERS,
  copyAnalysisText,
  filterCommitments,
  formatCommitmentsPlainText,
  summarizeCommitments,
  type CommitmentKindFilter,
} from '../lib/meeting-analysis-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// The failures of a run the person is told about in their own words; any other code gets the general line.
const RUN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'COMMITMENTS_TIMEOUT', 'COMMITMENTS_FAILED', 'COMMITMENTS_TOO_LONG', 'COMMITMENTS_NO_TRANSCRIPT', 'COMMITMENTS_BUSY'] as const;
export const commitmentsRunCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';

export function MeetingCommitments({ meetingId, isRecorder, hasTranscript, onJump }: { meetingId: string; isRecorder: boolean; hasTranscript: boolean; onJump: (seconds: number, speaker?: string) => void }) {
  const t = useTranslations('meetings.commitments');
  const status = useQuery({ ...orpc.meetings.commitments.status.queryOptions({ input: { meetingId } }), enabled: isRecorder && hasTranscript });
  const run = useMutation({ mutationFn: () => orpc.meetings.commitments.list.call({ meetingId }) });
  // The recorder alone, with a transcript to read, and only when this system lets Vy work: otherwise no card and no word about it.
  if (!isRecorder || !hasTranscript || !status.data?.enabled) return null;
  const answer = run.data;
  return (
    <Card data-testid="meeting-commitments">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('desc')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Button size="sm" variant={answer ? 'outline' : 'default'} className="max-md:min-h-11 focus-visible:ring-2" loading={run.isPending} disabled={run.isPending} onClick={() => run.mutate()} data-testid="commitments-run">
          {answer ? t('restart') : t('button')}
        </Button>
        {/* One live region that is always in the page, so the changes are announced. */}
        <div role="status" aria-live="polite" className="space-y-2 empty:hidden">
          {run.isPending && <p className="text-xs">{t('running')}</p>}
          {/* What the answer is, said once when it arrives; the list below it is not read out, the member moves to it (WCAG 4.1.3). */}
          {answer?.state === 'listed' && !run.isPending && <p className="sr-only">{t('found', { lines: answer.speakers.reduce((n, speaker) => n + speaker.lines.length, 0), speakers: answer.speakers.length })}</p>}
          {answer?.state === 'none' && !run.isPending && <p className="sr-only">{t('none')}</p>}
        </div>
        {run.error && <ErrorText>{errorMessage(run.error)}</ErrorText>}
        {answer && !run.isPending && <CommitmentsResult key={run.submittedAt} answer={answer} onJump={onJump} />}
      </CardContent>
    </Card>
  );
}

// What the one answer shows: the lines grouped by speaker, or "no suggestion", or the fixed words of a failure. Nothing here writes: a click on a time only moves the transcript.
export function CommitmentsResult({ answer, onJump }: { answer: CommitmentsAnswer; onJump: (seconds: number, speaker?: string) => void }) {
  const t = useTranslations('meetings.commitments');
  const [kindFilter, setKindFilter] = useState<CommitmentKindFilter>('all');
  const [speakerFilter, setSpeakerFilter] = useState<string | null>(null);
  const copy = useCopyFeedback(copyAnalysisText);

  if (answer.state === 'none') {
    return (
      <p className="text-sm text-muted-foreground" data-testid="commitments-none">
        {t('none')}
      </p>
    );
  }
  if (answer.state === 'failed') {
    return (
      <div data-testid="commitments-failed">
        <ErrorText>{`${t('failed')} ${t(`codes.${commitmentsRunCodeOf(answer.errorCode)}`)}`}</ErrorText>
      </div>
    );
  }

  const counts = summarizeCommitments(answer.speakers);
  const effectiveSpeaker = speakerFilter !== null && counts.speakers.some((s) => s.label === speakerFilter) ? speakerFilter : null;
  const visibleSpeakers = filterCommitments(answer.speakers, kindFilter, effectiveSpeaker);

  const handleCopy = () => {
    const plainText = formatCommitmentsPlainText(visibleSpeakers, clock, {
      title: t('title'),
      commitment: t('commitment'),
      decision: t('decision'),
    });
    copy.run(plainText);
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="commitments-answer">
      <div className="space-y-2 border-b border-border pb-3" data-testid="commitments-workbench">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground tabular-nums" data-testid="commitments-summary">
            {t('workbench.summary', {
              all: String(counts.all),
              action: String(counts.action),
              decision: String(counts.decision),
            })}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11 focus-visible:ring-2"
            disabled={visibleSpeakers.length === 0}
            onClick={handleCopy}
            data-commitments-copy="true"
          >
            {t('workbench.copy')}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.filterKindLabel')}>
          {COMMITMENT_KIND_FILTERS.map((kind) => {
            const pressed = kindFilter === kind;
            return (
              <Button
                key={kind}
                type="button"
                size="sm"
                variant={pressed ? 'default' : 'outline'}
                aria-pressed={pressed}
                className="max-md:min-h-11 tabular-nums focus-visible:ring-2"
                onClick={() => setKindFilter(kind)}
                data-commitments-filter={kind}
              >
                {t(`workbench.filters.${kind}`, { count: String(counts[kind]) })}
              </Button>
            );
          })}
        </div>
        {counts.speakers.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.filterSpeakerLabel')}>
            <Button
              type="button"
              size="sm"
              variant={effectiveSpeaker === null ? 'default' : 'outline'}
              aria-pressed={effectiveSpeaker === null}
              className="max-md:min-h-11 tabular-nums focus-visible:ring-2"
              onClick={() => setSpeakerFilter(null)}
              data-commitments-speaker="all"
            >
              {t('workbench.allSpeakers', { count: String(counts.speakers.length) })}
            </Button>
            {counts.speakers.map((speaker) => {
              const pressed = effectiveSpeaker === speaker.label;
              return (
                <Button
                  key={speaker.label}
                  type="button"
                  size="sm"
                  variant={pressed ? 'default' : 'outline'}
                  aria-pressed={pressed}
                  className="max-md:min-h-11 tabular-nums focus-visible:ring-2"
                  onClick={() => setSpeakerFilter(pressed ? null : speaker.label)}
                  data-commitments-speaker={speaker.label}
                >
                  {t('workbench.speakerPill', { speaker: speaker.label, count: String(speaker.count) })}
                </Button>
              );
            })}
          </div>
        )}
        <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="commitments-copy-status">
          {copy.state === 'copied' ? t('workbench.copied') : copy.state === 'failed' ? t('workbench.copyFailed') : ''}
        </p>
      </div>
      {visibleSpeakers.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="commitments-empty-filter">
          {t('workbench.emptyFilter')}
        </p>
      ) : (
        visibleSpeakers.map((speaker) => (
          <section key={speaker.label} className="space-y-1" data-testid="commitments-speaker">
            {/* Plain text: the label is the transcript's own, the lines are the model's words, never markup. */}
            <h3 className="text-sm font-semibold">{speaker.label}</h3>
            <ul className="space-y-1">
              {speaker.lines.map((line, index) => (
                <li key={`${line.seconds}-${index}`} className="flex flex-wrap items-baseline gap-2 text-sm" data-testid="commitments-line" data-kind={line.kind}>
                  <span className="text-xs font-medium text-muted-foreground">{t(line.kind)}</span>
                  <span>{line.text}</span>
                  <button
                    type="button"
                    className="inline-flex min-h-6 min-w-6 items-center rounded font-mono text-xs text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
                    title={t('open', { time: clock(line.seconds) })}
                    aria-label={t('open', { time: clock(line.seconds) })}
                    onClick={() => onJump(line.seconds, speaker.label)}
                    data-testid="commitments-jump"
                  >
                    {clock(line.seconds)}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
      {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </div>
  );
}
