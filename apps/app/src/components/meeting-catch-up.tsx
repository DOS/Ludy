// SPDX-License-Identifier: AGPL-3.0-only
// Catch-up box for a meeting reader who missed the meeting (#5130, L33):
//   - "Việc của bạn" (`yourItems`), built deterministically in code and shown even with AI off
//   - "Cập nhật nhanh cho tôi" (`write`), Vy's ephemeral cited lines over published minutes only, scrolling smoothly to cited decisions/items.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamToday, type CatchUpAnswer, type CatchUpCitation, type CatchUpStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { scrollBehavior } from '../lib/media.ts';
import {
  classifyCatchUpUrgency,
  copyAnalyticsText,
  formatCatchUpChecklist,
  type CatchUpUrgency,
} from '../lib/meeting-analytics-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// A sensitive read that leaves an audit row: no refetch on focus or remount (#5792).
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

const CATCH_UP_RUN_CODES = [
  'CATCH_UP_UNPARSABLE',
  'CATCH_UP_TIMEOUT',
  'CATCH_UP_FAILED',
  'CATCH_UP_OFF',
  'CATCH_UP_BUSY',
  'CATCH_UP_NOT_PUBLISHED',
  'CATCH_UP_REDACTED',
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'VY_NOT_ALLOWED',
  'VY_RUN_BUSY',
] as const;

const TERMINAL_CATCH_UP_CODES = new Set<string>([
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'VY_NOT_ALLOWED',
  'CATCH_UP_OFF',
  'CATCH_UP_NOT_PUBLISHED',
  'CATCH_UP_REDACTED',
]);

function thrownErrorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const record = error as { code?: unknown; data?: { code?: unknown } | null };
  if (typeof record.code === 'string' && record.code.length > 0) return record.code;
  if (record.data && typeof record.data === 'object' && typeof record.data.code === 'string' && record.data.code.length > 0) {
    return record.data.code;
  }
  return null;
}

export const catchUpRunCodeOf = (code: string | null): (typeof CATCH_UP_RUN_CODES)[number] | 'default' =>
  CATCH_UP_RUN_CODES.find((c) => c === code) ?? 'default';

function scrollToCatchUpTarget(elementId: string): void {
  if (typeof document === 'undefined') return;
  const el = document.getElementById(elementId);
  if (!el) return;
  el.scrollIntoView?.({ behavior: scrollBehavior(), block: 'center' });
  if (el instanceof HTMLElement) {
    if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
    el.focus({ preventScroll: true });
  }
}

export function catchUpAnchorId(cite: CatchUpCitation): string {
  return cite.kind === 'decision' ? `meeting-decision-${cite.index}` : `meeting-action-${cite.itemId}`;
}

export function CatchUpResult({ answer }: { answer: CatchUpAnswer }) {
  const t = useTranslations('meetings.catchUp');
  if (answer.state === 'failed') {
    return <ErrorText>{`${t('failed')} ${t(`codes.${catchUpRunCodeOf(answer.errorCode)}`)}`}</ErrorText>;
  }
  if (answer.state === 'none') {
    return (
      <p className="text-xs text-muted-foreground" data-testid="catch-up-empty">
        {t('empty')}
      </p>
    );
  }
  return (
    <div className="space-y-2" data-testid="catch-up-result">
      <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="outline">{t('fromVy')}</Badge>
        <span>{t('taintedNote')}</span>
      </p>
      <ul className="space-y-2" data-testid="catch-up-lines">
        {answer.lines.map((line, idx) => (
          <li key={`${idx}-${line.cite.kind === 'decision' ? line.cite.index : line.cite.itemId}`} className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span>{line.text}</span>
            <button
              type="button"
              data-testid="catch-up-cite"
              aria-label={`${t('citeJumpLabel')}: ${line.cite.kind === 'decision' ? t('citeDecision', { index: String(line.cite.index) }) : t('citeItem')}`}
              onClick={() => scrollToCatchUpTarget(catchUpAnchorId(line.cite))}
              className="inline-flex min-h-11 items-center rounded border px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {line.cite.kind === 'decision' ? t('citeDecision', { index: String(line.cite.index) }) : t('citeItem')}
            </button>
          </li>
        ))}
      </ul>
      {answer.dropped > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="catch-up-dropped">
          {t('dropped', { count: answer.dropped })}
        </p>
      )}
    </div>
  );
}

interface CatchUpRunVars {
  meetingId: string;
  epoch: number;
}

// Keyed by `meetingId` so current-session Vy lines and copy feedback reset cleanly when switching meetings.
function MeetingCatchUpPanel({
  meetingId,
  status,
  todayIso,
}: {
  meetingId: string;
  status: CatchUpStatus;
  todayIso: string;
}) {
  const t = useTranslations('meetings.catchUp');
  const f = useFormat();
  const queryClient = useQueryClient();
  const resultRegionId = useId();
  const copy = useCopyFeedback(copyAnalyticsText);

  const mountedRef = useRef(true);
  const meetingIdRef = useRef(meetingId);
  const availableRef = useRef(status.available);
  availableRef.current = status.available;
  const prevAvailableRef = useRef(status.available);
  const runEpochRef = useRef(0);
  const runLockRef = useRef(false);

  const [trackedMeetingId, setTrackedMeetingId] = useState(meetingId);
  const [answer, setAnswer] = useState<{ meetingId: string; value: CatchUpAnswer } | null>(null);
  const [runError, setRunError] = useState<{ meetingId: string; error: unknown } | null>(null);
  const [isRunning, setIsRunning] = useState(false);

  if (trackedMeetingId !== meetingId) {
    setTrackedMeetingId(meetingId);
    setAnswer(null);
    setRunError(null);
    setIsRunning(false);
  }

  const run = useMutation<CatchUpAnswer, unknown, CatchUpRunVars>({
    mutationFn: ({ meetingId: targetMeetingId }) => orpc.meetings.catchUp.write.call({ meetingId: targetMeetingId }),
    onMutate: (vars) => {
      if (!mountedRef.current || !availableRef.current || meetingIdRef.current !== vars.meetingId || runEpochRef.current !== vars.epoch) {
        return;
      }
      setAnswer(null);
      setRunError(null);
    },
    onSuccess: (data, vars) => {
      if (!mountedRef.current || !availableRef.current || meetingIdRef.current !== vars.meetingId || runEpochRef.current !== vars.epoch) {
        return;
      }
      setAnswer({ meetingId: vars.meetingId, value: data });
      setRunError(null);
    },
    onError: (error, vars) => {
      if (!mountedRef.current || !availableRef.current || meetingIdRef.current !== vars.meetingId || runEpochRef.current !== vars.epoch) {
        return;
      }
      setAnswer(null);
      setRunError({ meetingId: vars.meetingId, error });
    },
    onSettled: (data, error, vars) => {
      if (meetingIdRef.current !== vars.meetingId || runEpochRef.current !== vars.epoch) return;
      runLockRef.current = false;
      if (!mountedRef.current) return;
      setIsRunning(false);
      const terminalCode = data?.state === 'failed' ? data.errorCode : thrownErrorCodeOf(error);
      if (terminalCode !== null && TERMINAL_CATCH_UP_CODES.has(terminalCode)) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.catchUp.status.queryOptions({ input: { meetingId: vars.meetingId } }).queryKey,
          exact: true,
        });
      }
    },
  });

  const runResetRef = useRef(run.reset);
  useEffect(() => {
    runResetRef.current = run.reset;
  }, [run.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runEpochRef.current += 1;
      runLockRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (meetingIdRef.current === meetingId) return;
    meetingIdRef.current = meetingId;
    runEpochRef.current += 1;
    runLockRef.current = false;
    setAnswer(null);
    setRunError(null);
    setIsRunning(false);
    runResetRef.current();
  }, [meetingId]);

  useEffect(() => {
    const wasAvailable = prevAvailableRef.current;
    prevAvailableRef.current = status.available;
    if (wasAvailable && !status.available) {
      runEpochRef.current += 1;
      runLockRef.current = false;
      setAnswer(null);
      setRunError(null);
      setIsRunning(false);
      runResetRef.current();
    }
  }, [status.available]);

  const hasYourItems = status.yourItems.length > 0;
  const showBlockedNote = !status.available && (status.reason === 'forbidden' || status.reason === 'paused' || status.reason === 'budget');
  const activePending = isRunning && trackedMeetingId === meetingId;
  const activeAnswer = answer !== null && answer.meetingId === meetingId ? answer.value : null;
  const activeError = runError !== null && runError.meetingId === meetingId ? runError.error : null;
  const hasVyLines = activeAnswer?.state === 'written' && activeAnswer.lines.length > 0;
  const totalEstimateTokens = status.estimate ? status.estimate.inputTokens + status.estimate.outputTokens : null;

  const checklistText = formatCatchUpChecklist(status.yourItems, {
    todayIso,
    vyAnswer: activeAnswer ?? undefined,
    labels: {
      title: t('title'),
      yourItemsTitle: t('yourItemsTitle'),
      overdue: t('urgencyOverdue'),
      today: t('urgencyToday'),
      duePrefix: t('copyDuePrefix'),
      statusAccepted: t('itemAccepted'),
      statusSuggested: t('itemSuggested'),
      vyTitle: t('copyVyTitle'),
      vyNote: t('taintedNote'),
      citeDecision: (index) => t('citeDecision', { index: String(index) }),
      citeItem: t('citeItem'),
    },
  });

  const prevChecklistTextRef = useRef(checklistText);
  const resetCopy = copy.reset;
  useEffect(() => {
    if (prevChecklistTextRef.current === checklistText) return;
    prevChecklistTextRef.current = checklistText;
    resetCopy();
  }, [checklistText, resetCopy]);

  const handleRun = () => {
    if (!mountedRef.current || !availableRef.current) return;
    if (meetingIdRef.current !== meetingId) {
      meetingIdRef.current = meetingId;
      runEpochRef.current += 1;
      runLockRef.current = false;
    }
    if (runLockRef.current || activePending) return;
    runLockRef.current = true;
    const epoch = ++runEpochRef.current;
    setAnswer(null);
    setRunError(null);
    setIsRunning(true);
    run.mutate({ meetingId, epoch });
  };

  const renderUrgencyBadge = (urgency: CatchUpUrgency) => {
    if (urgency === 'overdue') {
      return (
        <Badge variant="destructive" data-testid="catch-up-urgency-overdue">
          {t('urgencyOverdue')}
        </Badge>
      );
    }
    if (urgency === 'today') {
      return (
        <Badge variant="warning" data-testid="catch-up-urgency-today">
          {t('urgencyToday')}
        </Badge>
      );
    }
    return null;
  };

  return (
    <section className="space-y-3 rounded-lg border p-3" data-testid="meeting-catch-up" aria-label={t('title')}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t('title')}</h3>
        {(hasYourItems || hasVyLines) && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={checklistText === ''}
              onClick={() => copy.run(checklistText)}
              data-testid="catch-up-copy"
            >
              {copy.state === 'copied' ? t('copiedChecklist') : t('copyChecklist')}
            </Button>
            <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="catch-up-copy-status">
              {copy.state === 'copied' ? t('copiedChecklistStatus') : copy.state === 'failed' ? t('copyFailed') : null}
            </span>
          </div>
        )}
      </div>

      {hasYourItems && (
        <div className="space-y-2" data-testid="catch-up-your-items">
          <div className="space-y-0.5">
            <h4 className="text-xs font-medium text-muted-foreground">{t('yourItemsTitle')}</h4>
            <p className="text-xs text-muted-foreground">{t('yourItemsHint')}</p>
          </div>
          <ul className="divide-y">
            {status.yourItems.map((item) => {
              const urgency = classifyCatchUpUrgency(item, todayIso);
              return (
                <li key={item.itemId} className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm">
                  <button
                    type="button"
                    onClick={() => scrollToCatchUpTarget(`meeting-action-${item.itemId}`)}
                    className="inline-flex min-h-11 items-center text-left font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {item.title}
                  </button>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    {item.who && <span>{item.who}</span>}
                    {(item.whenDate ?? item.when) && <span>{item.whenDate ?? item.when}</span>}
                    {renderUrgencyBadge(urgency)}
                    <Badge variant={item.status === 'accepted' ? 'default' : 'secondary'}>
                      {t(item.status === 'accepted' ? 'itemAccepted' : 'itemSuggested')}
                    </Badge>
                    {item.matchedBy === 'name' && <Badge variant="outline">{t('matchedByName')}</Badge>}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {status.available && (
        <div className="space-y-2" data-testid="catch-up-vy">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={activePending}
              disabled={activePending}
              aria-controls={resultRegionId}
              aria-busy={activePending}
              onClick={handleRun}
              data-testid="catch-up-button"
            >
              {activeAnswer ? t('restart') : t('button')}
            </Button>
            {status.estimate && totalEstimateTokens !== null && (
              <span className="text-xs text-muted-foreground" data-testid="catch-up-estimate">
                {status.estimate.cost !== null
                  ? t('estimateCost', { tokens: f.number(totalEstimateTokens), cost: f.aiAmount(status.estimate.cost) })
                  : t('estimateTokens', { tokens: f.number(totalEstimateTokens) })}
              </span>
            )}
          </div>
          <div id={resultRegionId} className="space-y-2">
            <div role="status" aria-live="polite" className={activePending ? undefined : 'sr-only'} data-testid="catch-up-live">
              {activePending ? (
                <p className="text-xs text-muted-foreground">{t('running')}</p>
              ) : activeAnswer?.state === 'written' ? (
                <span>{t('fromVy')}</span>
              ) : activeAnswer?.state === 'none' ? (
                <span>{t('empty')}</span>
              ) : null}
            </div>
            {activeError !== null && <ErrorText>{errorMessage(activeError)}</ErrorText>}
            {activeAnswer !== null && <CatchUpResult answer={activeAnswer} />}
          </div>
        </div>
      )}

      {showBlockedNote && (
        <p className="text-xs text-muted-foreground" data-testid="catch-up-blocked">
          {t(status.reason === 'forbidden' ? 'blockedForbidden' : status.reason === 'paused' ? 'blockedPaused' : 'blockedBudget')}
        </p>
      )}
    </section>
  );
}

/** Reader-only catch-up panel showing code-built "Việc của bạn" and Vy's cited summary. */
export function MeetingCatchUp({ meetingId, today }: { meetingId: string; today?: string }) {
  const statusQuery = useQuery({ ...orpc.meetings.catchUp.status.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const status: CatchUpStatus | undefined = statusQuery.data && statusQuery.data.meetingId === meetingId ? statusQuery.data : undefined;
  if (!status) return null;
  // The card is mounted for readers only (meeting-results.tsx), and the recorder is shown nothing here (#7431).
  if (status.reason === 'is_recorder' || status.reason === 'not_published' || status.reason === 'redacted') return null;

  const hasYourItems = status.yourItems.length > 0;
  const showBlockedNote = !status.available && (status.reason === 'forbidden' || status.reason === 'paused' || status.reason === 'budget');
  if (!hasYourItems && !status.available && !showBlockedNote) return null;

  return <MeetingCatchUpPanel key={meetingId} meetingId={meetingId} status={status} todayIso={today ?? vietnamToday()} />;
}
