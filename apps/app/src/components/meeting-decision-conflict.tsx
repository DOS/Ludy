// SPDX-License-Identifier: AGPL-3.0-only
// "Quyết định có thể mâu thuẫn" (#6097): before the recorder publishes, their own Vy compares the decisions of the draft with the PUBLISHED decisions of the earlier meetings of the same series that they may read, and
// shows up to three possible conflicts, each with both lines as written, the date of the earlier meeting (a link to it, to a meeting they read) and one line of why. It is a card beside the publish button and
// nothing else: it never blocks the publish, nothing is sent to anyone, and the answer lives only in this component's state (it can be dismissed). It shows for the recorder alone, only where the system lets Vy work, and
// only on a click: nothing runs by itself.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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

const SAFE_ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** Trims and validates an org slug before interpolating it into a meeting link href. */
export function normalizeSafeOrgSlug(slug: string | undefined): string | null {
  if (typeof slug !== 'string') return null;
  const trimmed = slug.trim();
  if (!SAFE_ORG_SLUG_RE.test(trimmed)) return null;
  return trimmed;
}

/** Builds a safe, URI-encoded link to an earlier meeting, or returns null when slug or meetingId is invalid/blank. */
export function buildEarlierMeetingHref(slug: string | undefined, earlierMeetingId: string): string | null {
  const safeSlug = normalizeSafeOrgSlug(slug);
  const trimmedMeetingId = earlierMeetingId.trim();
  if (safeSlug === null || trimmedMeetingId === '' || trimmedMeetingId === '.' || trimmedMeetingId === '..') {
    return null;
  }
  return `/${encodeURIComponent(safeSlug)}/meetings/${encodeURIComponent(trimmedMeetingId)}`;
}

const scopeKeyOf = (slug: string | undefined, meetingId: string): string =>
  `${slug === undefined ? 'u' : `s:${slug}`}\0${meetingId}`;

interface DecisionConflictRunVars {
  meetingId: string;
  slug: string | undefined;
  scopeKey: string;
  epoch: number;
}

interface DecisionConflictRunState {
  scopeKey: string;
  epoch: number;
  pending: boolean;
  data: DecisionConflictAnswer | undefined;
  error: unknown;
}

export function MeetingDecisionConflict({ meetingId, isRecorder, slug }: { meetingId: string; isRecorder: boolean; slug?: string | undefined }) {
  const t = useTranslations('meetings.decisionConflict');
  const queryClient = useQueryClient();
  const scopeKey = scopeKeyOf(slug, meetingId);
  const mountedRef = useRef(true);
  const activeScopeRef = useRef(scopeKey);
  const epochRef = useRef(0);
  const runningRef = useRef(false);
  const [runState, setRunState] = useState<DecisionConflictRunState | null>(null);

  const status = useQuery({ ...orpc.meetings.decisionConflict.status.queryOptions({ input: { meetingId } }), enabled: isRecorder });
  const statusData = status.data && status.data.meetingId === meetingId ? status.data : undefined;
  const canShow = isRecorder && statusData?.enabled === true;
  const prevCanShowRef = useRef(canShow);
  const run = useMutation<DecisionConflictAnswer, unknown, DecisionConflictRunVars>({
    mutationFn: (vars) => orpc.meetings.decisionConflict.check.call({ meetingId: vars.meetingId }),
    onSuccess: (data, vars) => {
      if (!mountedRef.current || activeScopeRef.current !== vars.scopeKey || epochRef.current !== vars.epoch) {
        return;
      }
      setRunState({
        scopeKey: vars.scopeKey,
        epoch: vars.epoch,
        pending: false,
        data,
        error: null,
      });
    },
    onError: (error, vars) => {
      if (!mountedRef.current || activeScopeRef.current !== vars.scopeKey || epochRef.current !== vars.epoch) {
        return;
      }
      setRunState({
        scopeKey: vars.scopeKey,
        epoch: vars.epoch,
        pending: false,
        data: undefined,
        error,
      });
    },
    onSettled: (_data, _error, vars) => {
      if (activeScopeRef.current !== vars.scopeKey || epochRef.current !== vars.epoch) {
        return;
      }
      runningRef.current = false;
      if (!mountedRef.current) return;
      setRunState((prev) =>
        prev && prev.scopeKey === vars.scopeKey && prev.epoch === vars.epoch && prev.pending
          ? { ...prev, pending: false }
          : prev,
      );
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.decisionConflict.status.queryOptions({ input: { meetingId: vars.meetingId } }).queryKey,
        exact: true,
      });
    },
  });

  const resetRunRef = useRef(run.reset);
  useEffect(() => {
    resetRunRef.current = run.reset;
  }, [run.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      runningRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeScopeRef.current === scopeKey) return;
    activeScopeRef.current = scopeKey;
    epochRef.current += 1;
    runningRef.current = false;
    setRunState(null);
    resetRunRef.current();
  }, [scopeKey]);

  useEffect(() => {
    const couldShow = prevCanShowRef.current;
    prevCanShowRef.current = canShow;
    if (couldShow && !canShow) {
      epochRef.current += 1;
      runningRef.current = false;
      setRunState(null);
      resetRunRef.current();
    }
  }, [canShow]);

  // The recorder alone, and only when this system lets Vy work for this meeting: otherwise no card and no word about it.
  if (!canShow) return null;

  const matchesScope = runState !== null && runState.scopeKey === scopeKey;
  const isPending = matchesScope && runState.pending;
  const runError = matchesScope ? runState.error : null;
  const answer = matchesScope && !isPending ? runState.data : undefined;

  const handleRun = () => {
    const reqScopeKey = scopeKeyOf(slug, meetingId);
    if (activeScopeRef.current !== reqScopeKey) {
      activeScopeRef.current = reqScopeKey;
      epochRef.current += 1;
      runningRef.current = false;
    }
    const scopedMutationPending =
      run.isPending &&
      run.variables?.scopeKey === reqScopeKey &&
      run.variables?.epoch === epochRef.current;
    if (!mountedRef.current || runningRef.current || isPending || scopedMutationPending) return;
    const reqEpoch = epochRef.current + 1;
    epochRef.current = reqEpoch;
    runningRef.current = true;
    setRunState({
      scopeKey: reqScopeKey,
      epoch: reqEpoch,
      pending: true,
      data: undefined,
      error: null,
    });
    try {
      run.mutate({ meetingId, slug, scopeKey: reqScopeKey, epoch: reqEpoch });
    } catch (error) {
      if (activeScopeRef.current === reqScopeKey && epochRef.current === reqEpoch) {
        runningRef.current = false;
        if (mountedRef.current) {
          setRunState({
            scopeKey: reqScopeKey,
            epoch: reqEpoch,
            pending: false,
            data: undefined,
            error,
          });
        }
      }
    }
  };

  const handleDismiss = () => {
    epochRef.current += 1;
    runningRef.current = false;
    setRunState(null);
    resetRunRef.current();
  };

  return (
    <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm" data-testid="decision-conflict">
      <div className="space-y-1">
        <p className="font-medium text-foreground">{t('title')}</p>
        <p className="text-xs text-muted-foreground">{t('desc')}</p>
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="max-md:min-h-11"
        loading={isPending}
        disabled={isPending}
        aria-busy={isPending}
        onClick={handleRun}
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
      {runError != null && <ErrorText>{errorMessage(runError)}</ErrorText>}
      {answer && !isPending && runState !== null && (
        <DecisionConflictResult key={`${scopeKey}-${runState.epoch}`} answer={answer} slug={slug} onDismiss={handleDismiss} />
      )}
    </div>
  );
}

// What the one answer shows: the conflicts, or the fixed words of a failure ("no conflict", or "could not check" when Vy proposed something that did not pass the checks, is said by the live region above, and a reading Vy could not make is a failure, never a "no conflict"). Plain text only: a line is what people wrote, the explanation the model's words, never markup.
export function DecisionConflictResult({ answer, slug, onDismiss }: { answer: DecisionConflictAnswer; slug?: string | undefined; onDismiss: () => void }) {
  const t = useTranslations('meetings.decisionConflict');
  const [checkedIndices, setCheckedIndices] = useState<Set<number>>(() => new Set());
  const [filterMode, setFilterMode] = useState<ConflictFilterMode>('all');
  const prevScopeRef = useRef({ answer, slug });
  const copy = useCopyFeedback(copyHandoffText);
  const resetCopy = copy.reset;

  useEffect(() => {
    if (prevScopeRef.current.answer === answer && prevScopeRef.current.slug === slug) return;
    prevScopeRef.current = { answer, slug };
    setCheckedIndices(new Set());
    setFilterMode('all');
    resetCopy();
  }, [answer, slug, resetCopy]);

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
      <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" onClick={onDismiss} data-testid="decision-conflict-dismiss">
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
  const meetingHref = buildEarlierMeetingHref(slug, conflict.earlierMeetingId);
  return (
    <li className="space-y-1 rounded-md border border-border bg-card p-2" data-testid="decision-conflict-line" data-reviewed={reviewed ? 'true' : 'false'}>
      <p>
        <span className="font-medium">{t('now')}</span> {conflict.draft}
      </p>
      <p>
        <span className="font-medium">{t('before', { date: conflict.earlierHeldOn })}</span> {conflict.earlier}
        {meetingHref !== null && (
          <>
            {' '}
            <a href={meetingHref} target="_blank" rel="noopener noreferrer" className={`text-link underline ${PHONE_TARGET}`} data-testid="decision-conflict-open">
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
