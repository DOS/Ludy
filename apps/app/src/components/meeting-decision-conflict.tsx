// SPDX-License-Identifier: AGPL-3.0-only
// "Quyết định có thể mâu thuẫn" (#6097): before the recorder publishes, their own Vy compares the decisions of the draft with the PUBLISHED decisions of the earlier meetings of the same series that they may read, and
// shows up to three possible conflicts, each with both lines as written, the date of the earlier meeting (a link to it, to a meeting they read) and one line of why. It is a card beside the publish button and
// nothing else: it never blocks the publish, nothing is sent to anyone, and the answer lives only in this component's state (it can be dismissed). It shows for the recorder alone, only where the system lets Vy work, and
// only on a click: nothing runs by itself.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { DecisionConflict, DecisionConflictAnswer } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

// The failures of a run the person is told about in their own words; any other code gets the general line.
const RUN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'DECISION_CONFLICT_TIMEOUT', 'DECISION_CONFLICT_FAILED', 'DECISION_CONFLICT_TOO_LONG', 'DECISION_CONFLICT_BUSY', 'DECISION_CONFLICT_UNPARSABLE'] as const;
export const decisionConflictRunCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';

// What the card says for an answer with no conflict: "none found" only when Vy itself found none; when it proposed something that did not pass the checks it says it could not check.
export const decisionConflictNoneKey = (dropped: number): 'none' | 'unchecked' => (dropped > 0 ? 'unchecked' : 'none');

export function MeetingDecisionConflict({ meetingId, isRecorder, slug }: { meetingId: string; isRecorder: boolean; slug?: string | undefined }) {
  const t = useTranslations('meetings.decisionConflict');
  const status = useQuery({ ...orpc.meetings.decisionConflict.status.queryOptions({ input: { meetingId } }), enabled: isRecorder });
  const run = useMutation({ mutationFn: () => orpc.meetings.decisionConflict.check.call({ meetingId }) });
  const [dismissed, setDismissed] = useState(false);
  // The recorder alone, and only when this system lets Vy work: otherwise no card and no word about it.
  if (!isRecorder || !status.data?.enabled) return null;
  const answer = dismissed ? undefined : run.data;
  return (
    <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm" data-testid="decision-conflict">
      <div className="space-y-1">
        <p className="font-medium text-foreground">{t('title')}</p>
        <p className="text-xs text-muted-foreground">{t('desc')}</p>
      </div>
      <Button
        size="sm"
        variant="outline"
        loading={run.isPending}
        disabled={run.isPending}
        onClick={() => {
          setDismissed(false);
          run.mutate();
        }}
        data-testid="decision-conflict-run"
      >
        {run.data && !dismissed ? t('restart') : t('button')}
      </Button>
      {/* One live region that is always in the page, so the change is announced. */}
      <div role="status" aria-live="polite" className="space-y-1 empty:hidden">
        {run.isPending && <p className="text-xs">{t('running')}</p>}
        {answer?.state === 'listed' && !run.isPending && <p className="sr-only">{t('found', { count: answer.conflicts.length })}</p>}
        {answer?.state === 'none' && !run.isPending && <p className="text-xs text-muted-foreground">{t(decisionConflictNoneKey(answer.dropped))}</p>}
      </div>
      {run.error && <ErrorText>{errorMessage(run.error)}</ErrorText>}
      {answer && !run.isPending && <DecisionConflictResult answer={answer} slug={slug} onDismiss={() => setDismissed(true)} />}
    </div>
  );
}

// What the one answer shows: the conflicts, or the fixed words of a failure ("no conflict", or "could not check" when Vy proposed something that did not pass the checks, is said by the live region above, and a reading Vy could not make is a failure, never a "no conflict"). Plain text only: a line is what people wrote, the explanation the model's words, never markup.
export function DecisionConflictResult({ answer, slug, onDismiss }: { answer: DecisionConflictAnswer; slug?: string | undefined; onDismiss: () => void }) {
  const t = useTranslations('meetings.decisionConflict');
  if (answer.state === 'none') return null;
  if (answer.state === 'failed') {
    return (
      <div data-testid="decision-conflict-failed">
        <ErrorText>{`${t('failed')} ${t(`codes.${decisionConflictRunCodeOf(answer.errorCode)}`)}`}</ErrorText>
      </div>
    );
  }
  return (
    <div className="space-y-2" data-testid="decision-conflict-answer">
      <ul className="space-y-2">
        {answer.conflicts.map((conflict, index) => (
          <Conflict key={`${conflict.earlierMeetingId}-${index}`} conflict={conflict} slug={slug} />
        ))}
      </ul>
      {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
      <Button size="sm" variant="ghost" onClick={onDismiss} data-testid="decision-conflict-dismiss">
        {t('dismiss')}
      </Button>
    </div>
  );
}

function Conflict({ conflict, slug }: { conflict: DecisionConflict; slug?: string | undefined }) {
  const t = useTranslations('meetings.decisionConflict');
  return (
    <li className="space-y-1 rounded-md border border-border bg-card p-2" data-testid="decision-conflict-line">
      <p>
        <span className="font-medium">{t('now')}</span> {conflict.draft}
      </p>
      <p>
        <span className="font-medium">{t('before', { date: conflict.earlierHeldOn })}</span> {conflict.earlier}
        {slug && (
          <>
            {' '}
            <a href={`/o/${slug}/meetings/${conflict.earlierMeetingId}`} target="_blank" rel="noopener noreferrer" className={`text-link underline ${PHONE_TARGET}`} data-testid="decision-conflict-open">
              {t('open')}
            </a>
          </>
        )}
      </p>
      <p className="text-xs text-muted-foreground">{conflict.why}</p>
    </li>
  );
}
