// SPDX-License-Identifier: AGPL-3.0-only
// "Quyết định có thể mâu thuẫn" (#6097): before the recorder publishes, their own Vy compares the decisions of the draft with the PUBLISHED decisions of the earlier meetings of the same series that they may read, and
// shows up to three possible conflicts, each with both lines as written, the date of the earlier meeting (a link to it, to a meeting they read) and one line of why. It is a card beside the publish button and
// nothing else: it never blocks the publish, nothing is sent to anyone, and the answer lives only in this component's state (it can be dismissed). It shows for the recorder alone, only where the system lets Vy work, and
// only on a click: nothing runs by itself.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { DecisionConflict, DecisionConflictAnswer } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  copyHandoffText,
  filterIndexedConflicts,
  formatDecisionConflictsPlainText,
  summarizeConflictReview,
  type ConflictFilterMode,
} from '../lib/meeting-handoffs-workbench.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// The failures of a run the person is told about in their own words; any other code gets the general line.
const RUN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'DECISION_CONFLICT_TIMEOUT', 'DECISION_CONFLICT_FAILED', 'DECISION_CONFLICT_TOO_LONG', 'DECISION_CONFLICT_BUSY', 'DECISION_CONFLICT_UNPARSABLE'] as const;
export const decisionConflictRunCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';

// What the card says for an answer with no conflict: "none found" only when Vy itself found none; when it proposed something that did not pass the checks it says it could not check.
export const decisionConflictNoneKey = (dropped: number): 'none' | 'unchecked' => (dropped > 0 ? 'unchecked' : 'none');

export function MeetingDecisionConflict({ meetingId, isRecorder, slug }: { meetingId: string; isRecorder: boolean; slug?: string | undefined }) {
  const t = useTranslations('meetings.decisionConflict');
  const status = useQuery({ ...orpc.meetings.decisionConflict.status.queryOptions({ input: { meetingId } }), enabled: isRecorder });
  const run = useMutation({ mutationFn: (targetMeetingId: string) => orpc.meetings.decisionConflict.check.call({ meetingId: targetMeetingId }) });
  const [dismissed, setDismissed] = useState(false);
  const prevMeetingIdRef = useRef(meetingId);
  const resetRunRef = useRef(run.reset);
  resetRunRef.current = run.reset;

  useEffect(() => {
    if (prevMeetingIdRef.current === meetingId) return;
    prevMeetingIdRef.current = meetingId;
    setDismissed(false);
    resetRunRef.current();
  }, [meetingId]);

  // The recorder alone, and only when this system lets Vy work: otherwise no card and no word about it.
  if (!isRecorder || !status.data?.enabled) return null;
  const scoped = run.variables === meetingId;
  const isPending = scoped && run.isPending;
  const runError = scoped ? run.error : null;
  const answer = !dismissed && scoped ? run.data : undefined;
  return (
    <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm" data-testid="decision-conflict">
      <div className="space-y-1">
        <p className="font-medium text-foreground">{t('title')}</p>
        <p className="text-xs text-muted-foreground">{t('desc')}</p>
      </div>
      <Button
        size="sm"
        variant="outline"
        className="max-md:min-h-11"
        loading={isPending}
        disabled={isPending}
        onClick={() => {
          setDismissed(false);
          run.mutate(meetingId);
        }}
        data-testid="decision-conflict-run"
      >
        {answer ? t('restart') : t('button')}
      </Button>
      {/* One live region that is always in the page, so the change is announced. */}
      <div role="status" aria-live="polite" className="space-y-1 empty:hidden">
        {isPending && <p className="text-xs">{t('running')}</p>}
        {answer?.state === 'listed' && !isPending && <p className="sr-only">{t('found', { count: answer.conflicts.length })}</p>}
        {answer?.state === 'none' && !isPending && <p className="text-xs text-muted-foreground">{t(decisionConflictNoneKey(answer.dropped))}</p>}
      </div>
      {runError && <ErrorText>{errorMessage(runError)}</ErrorText>}
      {answer && !isPending && <DecisionConflictResult key={`${meetingId}-${run.submittedAt}`} answer={answer} slug={slug} onDismiss={() => setDismissed(true)} />}
    </div>
  );
}

// What the one answer shows: the conflicts, or the fixed words of a failure ("no conflict", or "could not check" when Vy proposed something that did not pass the checks, is said by the live region above, and a reading Vy could not make is a failure, never a "no conflict"). Plain text only: a line is what people wrote, the explanation the model's words, never markup.
export function DecisionConflictResult({ answer, slug, onDismiss }: { answer: DecisionConflictAnswer; slug?: string | undefined; onDismiss: () => void }) {
  const t = useTranslations('meetings.decisionConflict');
  const [checkedIndices, setCheckedIndices] = useState<Set<number>>(() => new Set());
  const [filterMode, setFilterMode] = useState<ConflictFilterMode>('all');
  const prevAnswerRef = useRef(answer);
  const copy = useCopyFeedback(copyHandoffText);

  useEffect(() => {
    if (prevAnswerRef.current === answer) return;
    prevAnswerRef.current = answer;
    setCheckedIndices(new Set());
    setFilterMode('all');
  }, [answer]);

  if (answer.state === 'none') return null;
  if (answer.state === 'failed') {
    return (
      <div data-testid="decision-conflict-failed">
        <ErrorText>{`${t('failed')} ${t(`codes.${decisionConflictRunCodeOf(answer.errorCode)}`)}`}</ErrorText>
      </div>
    );
  }

  const summary = summarizeConflictReview(answer.conflicts.length, checkedIndices);
  const showFilter = answer.conflicts.length >= 2;
  const visibleConflicts = filterIndexedConflicts(answer.conflicts, checkedIndices, showFilter ? filterMode : 'all');

  const toggleReviewed = (index: number, checked: boolean) => {
    setCheckedIndices((prev) => {
      const next = new Set(prev);
      if (checked) next.add(index);
      else next.delete(index);
      return next;
    });
  };

  const handleCopy = () => {
    const plainText = formatDecisionConflictsPlainText({
      conflicts: answer.conflicts,
      labels: {
        heading: t('title'),
        draft: t('now'),
        earlier: (date) => t('before', { date }),
        reason: t('copyReason'),
      },
    });
    copy.run(plainText);
  };

  return (
    <div className="space-y-2" data-testid="decision-conflict-answer">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Badge variant="secondary" className="tabular-nums" data-testid="decision-conflict-progress">
          {t('reviewedProgress', { reviewed: String(summary.reviewed), total: String(summary.total) })}
        </Badge>
        <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" onClick={handleCopy} data-testid="decision-conflict-copy">
          {t('copy')}
        </Button>
      </div>
      {showFilter && (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('filterLabel')} data-testid="decision-conflict-filters">
          <Button
            type="button"
            size="sm"
            variant={filterMode === 'all' ? 'default' : 'outline'}
            aria-pressed={filterMode === 'all'}
            className="max-md:min-h-11 tabular-nums"
            onClick={() => setFilterMode('all')}
            data-testid="decision-conflict-filter-all"
          >
            {t('filterAll', { count: String(summary.total) })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={filterMode === 'unreviewed' ? 'default' : 'outline'}
            aria-pressed={filterMode === 'unreviewed'}
            className="max-md:min-h-11 tabular-nums"
            onClick={() => setFilterMode('unreviewed')}
            data-testid="decision-conflict-filter-unreviewed"
          >
            {t('filterUnreviewed', { count: String(summary.unreviewed) })}
          </Button>
        </div>
      )}
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="decision-conflict-copy-status">
        {copy.state === 'copied' ? t('copied') : copy.state === 'failed' ? t('copyFailed') : ''}
      </p>
      {visibleConflicts.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="decision-conflict-all-reviewed">
          {t('allReviewed')}
        </p>
      ) : (
        <ul className="space-y-2">
          {visibleConflicts.map(({ conflict, index, reviewed }) => (
            <Conflict
              key={`${conflict.earlierMeetingId}-${index}`}
              conflict={conflict}
              slug={slug}
              index={index}
              reviewed={reviewed}
              onToggle={(checked) => toggleReviewed(index, checked)}
            />
          ))}
        </ul>
      )}
      {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
      <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={onDismiss} data-testid="decision-conflict-dismiss">
        {t('dismiss')}
      </Button>
    </div>
  );
}

function Conflict({
  conflict,
  slug,
  index,
  reviewed,
  onToggle,
}: {
  conflict: DecisionConflict;
  slug?: string | undefined;
  index: number;
  reviewed: boolean;
  onToggle: (checked: boolean) => void;
}) {
  const t = useTranslations('meetings.decisionConflict');
  return (
    <li className="space-y-1 rounded-md border border-border bg-card p-2" data-testid="decision-conflict-line" data-reviewed={reviewed ? 'true' : 'false'}>
      <p>
        <span className="font-medium">{t('now')}</span> {conflict.draft}
      </p>
      <p>
        <span className="font-medium">{t('before', { date: conflict.earlierHeldOn })}</span> {conflict.earlier}
        {slug && (
          <>
            {' '}
            <a href={`/${slug}/meetings/${conflict.earlierMeetingId}`} target="_blank" rel="noopener noreferrer" className={`text-link underline ${PHONE_TARGET}`} data-testid="decision-conflict-open">
              {t('open')}
            </a>
          </>
        )}
      </p>
      <p className="text-xs text-muted-foreground">{conflict.why}</p>
      <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground max-md:min-h-11" data-testid={`decision-conflict-check-label-${index}`}>
        <Checkbox checked={reviewed} onCheckedChange={(on) => onToggle(on === true)} data-testid={`decision-conflict-check-${index}`} />
        <span>{t('markReviewed')}</span>
      </label>
    </li>
  );
}
