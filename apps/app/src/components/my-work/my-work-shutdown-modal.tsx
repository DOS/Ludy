// SPDX-License-Identifier: AGPL-3.0-only
// End-of-Day Shutdown Ritual modal for My Work (Wave 17C Slice 3, #8351, Epic #8339, ADR-0037, ADR-0049):
// celebrates completed personal + team tasks today, lets the member review and batch-rollover unfinished
// personal to-dos with optimistic locking, highlights tomorrow's Top 3 priorities, and provides an editable
// 2-line standup draft with 1-click clipboard copy and optional Project Comms handoff (never auto-sends).
import { useMutation } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { DailyReviewResult } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Textarea } from '@ludy/ui/components/textarea';
import { clientForOrg, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import type { WeeklyStreakSummary } from '../../lib/my-work-smart-filters.ts';
import { projectsInstalled } from '../../lib/projects.ts';
import { toast } from '../../lib/toast.ts';
import { DateInput } from '../date-input.tsx';
import { refreshNotes } from '../notes-panel.tsx';
import { ErrorText } from '../ui.tsx';
import { MyWorkStreakCard } from './my-work-streak-card.tsx';

export interface ShutdownRolloverDraft {
  selected: boolean;
  targetDate: string;
  applied: boolean;
  error: string | null;
}

export interface RolloverCandidate {
  todoId: string;
  revision: number;
  dueOn: string;
}

export interface BatchRolloverOutcome {
  succeededIds: string[];
  failures: Array<{ todoId: string; message: string }>;
}

/** Initializes rollover drafts for unfinished personal to-dos (team tasks stay read-only). */
export function buildShutdownRolloverState(review: DailyReviewResult | null): Record<string, ShutdownRolloverDraft> {
  if (!review) return {};
  const next: Record<string, ShutdownRolloverDraft> = {};
  for (const item of review.unfinished) {
    if (item.kind !== 'todo' || item.revision === null) continue;
    next[item.id] = {
      selected: true,
      targetDate: item.suggestedDueOn || review.tomorrow,
      applied: false,
      error: null,
    };
  }
  return next;
}

/** Collects selected, unapplied personal to-do items ready for batch rollover. */
export function selectRolloverTodoItems(
  review: DailyReviewResult | null,
  drafts: Readonly<Record<string, ShutdownRolloverDraft>>,
): RolloverCandidate[] {
  if (!review) return [];
  const out: RolloverCandidate[] = [];
  for (const item of review.unfinished) {
    if (item.kind !== 'todo' || item.revision === null) continue;
    const draft = drafts[item.id];
    if (!draft || !draft.selected || draft.applied) continue;
    const dueOn = draft.targetDate || item.suggestedDueOn || review.tomorrow;
    if (!dueOn || dueOn < review.tomorrow) continue;
    out.push({ todoId: item.id, revision: item.revision, dueOn });
  }
  return out;
}

/** Applies selected rollover updates sequentially so each to-do checks optimistic locking cleanly. */
export async function runSequentialBatchRollover(
  items: readonly RolloverCandidate[],
  applyOne: (candidate: RolloverCandidate) => Promise<void>,
): Promise<BatchRolloverOutcome> {
  const succeededIds: string[] = [];
  const failures: Array<{ todoId: string; message: string }> = [];
  for (const item of items) {
    try {
      await applyOne(item);
      succeededIds.push(item.todoId);
    } catch (error) {
      failures.push({ todoId: item.todoId, message: errorMessage(error) });
    }
  }
  return { succeededIds, failures };
}

export interface MyWorkShutdownModalProps {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  viewerTz: string;
  /** Optional deterministic override for SSR and unit tests. */
  initialReview?: DailyReviewResult | null | undefined;
  /** Optional override for rollover RPC in unit tests. */
  onRolloverOverride?: ((candidate: RolloverCandidate) => Promise<void>) | undefined;
  /** Optional override for clipboard copy in unit tests. */
  onCopyOverride?: ((text: string) => Promise<void>) | undefined;
  /** Optional override for Projects module availability in unit tests. */
  projectsEnabledOverride?: boolean | undefined;
  /** Optional weekly productivity & streak summary shown inside the Shutdown modal. */
  weeklyStreak?: WeeklyStreakSummary | null | undefined;
  /** Today date string (YYYY-MM-DD) used for highlighting today in the streak card. */
  today?: string | undefined;
}

export function MyWorkShutdownModal({
  slug,
  open,
  onOpenChange,
  viewerTz,
  initialReview = null,
  onRolloverOverride,
  onCopyOverride,
  projectsEnabledOverride,
  weeklyStreak = null,
  today,
}: MyWorkShutdownModalProps) {
  const t = useTranslations('myWork.shutdown');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const api = useMemo(() => clientForOrg(slug), [slug]);

  const [review, setReview] = useState<DailyReviewResult | null>(initialReview);
  const [rolloverDrafts, setRolloverDrafts] = useState<Record<string, ShutdownRolloverDraft>>(() =>
    buildShutdownRolloverState(initialReview),
  );
  const [bulkDate, setBulkDate] = useState<string>(() => initialReview?.tomorrow ?? '');
  const [standupText, setStandupText] = useState<string>(() => initialReview?.standupDraft ?? '');
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [batchSummaryError, setBatchSummaryError] = useState<string | null>(null);
  const hasLoadedRef = useRef(initialReview !== null);

  const syncReview = (next: DailyReviewResult) => {
    setReview(next);
    setRolloverDrafts(buildShutdownRolloverState(next));
    setBulkDate(next.tomorrow);
    setStandupText(next.standupDraft);
    setCopyStatus('idle');
    setBatchSummaryError(null);
  };

  const reviewMutation = useMutation({
    mutationFn: () => api.notes.dailyReview({ timeZone: viewerTz, language: locale }),
    onSuccess: (data) => {
      syncReview(data);
    },
  });

  useEffect(() => {
    if (!open) {
      hasLoadedRef.current = initialReview !== null;
      return;
    }
    if (initialReview !== null) {
      syncReview(initialReview);
      return;
    }
    if (!hasLoadedRef.current) {
      hasLoadedRef.current = true;
      reviewMutation.mutate();
    }
    // reviewMutation.mutate is stable per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialReview]);

  const personalUnfinished = useMemo(
    () => (review ? review.unfinished.filter((item) => item.kind === 'todo' && item.revision !== null) : []),
    [review],
  );
  const teamUnfinished = useMemo(
    () => (review ? review.unfinished.filter((item) => item.kind === 'task') : []),
    [review],
  );
  const selectedCandidates = useMemo(
    () => selectRolloverTodoItems(review, rolloverDrafts),
    [review, rolloverDrafts],
  );
  const remainingUnappliedTodos = useMemo(
    () => personalUnfinished.filter((item) => !rolloverDrafts[item.id]?.applied),
    [personalUnfinished, rolloverDrafts],
  );

  const rolloverMutation = useMutation({
    mutationFn: async (candidates: readonly RolloverCandidate[]) => {
      const applyOne =
        onRolloverOverride ??
        (async (candidate: RolloverCandidate) => {
          await api.notes.todos.reschedule({
            todoIds: [candidate.todoId],
            dueOn: candidate.dueOn,
            expectedRevision: candidate.revision,
          });
        });
      return runSequentialBatchRollover(candidates, applyOne);
    },
    onSuccess: (outcome) => {
      const succeededSet = new Set(outcome.succeededIds);
      const failureMap = new Map(outcome.failures.map((f) => [f.todoId, f.message]));
      setRolloverDrafts((prev) => {
        const next: Record<string, ShutdownRolloverDraft> = { ...prev };
        for (const [id, draft] of Object.entries(prev)) {
          if (succeededSet.has(id)) {
            next[id] = { ...draft, applied: true, selected: false, error: null };
          } else if (failureMap.has(id)) {
            next[id] = { ...draft, error: failureMap.get(id) ?? null };
          }
        }
        return next;
      });
      if (outcome.succeededIds.length > 0) {
        void refreshNotes();
        void queryClient.invalidateQueries({ queryKey: orpc.calendar.get.key() });
      }
      if (outcome.failures.length === 0 && outcome.succeededIds.length > 0) {
        setBatchSummaryError(null);
        toast(t('rolloverSuccessToast', { count: String(outcome.succeededIds.length) }), 'success');
      } else if (outcome.failures.length > 0) {
        setBatchSummaryError(
          t('rolloverPartialError', {
            succeeded: String(outcome.succeededIds.length),
            failed: String(outcome.failures.length),
          }),
        );
      }
    },
  });

  const handleBulkDateChange = (nextDate: string) => {
    setBulkDate(nextDate);
    if (!nextDate || (review && nextDate < review.tomorrow)) return;
    setRolloverDrafts((prev) => {
      const next: Record<string, ShutdownRolloverDraft> = {};
      for (const [id, draft] of Object.entries(prev)) {
        next[id] = draft.selected && !draft.applied ? { ...draft, targetDate: nextDate, error: null } : draft;
      }
      return next;
    });
  };

  const handleSelectAllToggle = (selectAll: boolean) => {
    setRolloverDrafts((prev) => {
      const next: Record<string, ShutdownRolloverDraft> = {};
      for (const [id, draft] of Object.entries(prev)) {
        next[id] = draft.applied ? draft : { ...draft, selected: selectAll };
      }
      return next;
    });
  };

  const handleCopyStandup = async () => {
    const text = standupText.trim();
    if (!text) return;
    try {
      if (onCopyOverride) {
        await onCopyOverride(text);
      } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error('Clipboard unavailable');
      }
      setCopyStatus('copied');
    } catch {
      setCopyStatus('failed');
    }
  };

  const showCommsLink = projectsEnabledOverride ?? projectsInstalled();
  const commsHref = `/${encodeURIComponent(slug)}/projects?tab=inbox`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="max-h-[90dvh] sm:max-w-2xl overflow-y-auto"
        data-testid="my-work-shutdown-modal"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2 pr-8">
            <DialogTitle className="flex items-center gap-2">
              <ProjectIcon name="clock" className="size-4 text-primary" />
              <span>{t('title')}</span>
            </DialogTitle>
            {review && (
              <Badge
                variant={review.ai === 'used' ? 'proposal' : 'secondary'}
                data-testid="shutdown-ai-mode-badge"
              >
                {review.ai === 'used' ? (
                  <span className="inline-flex items-center gap-1">
                    <NavIcon name="appAi" className="size-3.5 text-proposal" />
                    {t('aiUsedBadge')}
                  </span>
                ) : (
                  t('aiOffBadge')
                )}
              </Badge>
            )}
          </div>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        {reviewMutation.isPending && !review ? (
          <div className="space-y-3 py-2" data-testid="shutdown-loading">
            <p className="text-sm text-muted-foreground">{t('loading')}</p>
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : reviewMutation.isError && !review ? (
          <div className="space-y-3 py-2">
            <ErrorText>{errorMessage(reviewMutation.error)}</ErrorText>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              onClick={() => reviewMutation.mutate()}
              data-testid="shutdown-retry-btn"
            >
              {t('refresh')}
            </Button>
          </div>
        ) : review ? (
          <div className="space-y-5 py-1">
            {weeklyStreak && (
              <MyWorkStreakCard summary={weeklyStreak} today={today ?? review.today} locale={locale} />
            )}

            {(review.ai === 'budget' || review.ai === 'unavailable') && (
              <Alert className="border-border bg-muted/40" data-testid="shutdown-ai-fallback-notice">
                <AlertDescription className="text-xs text-foreground">
                  {review.ai === 'budget' ? t('aiBudgetNotice') : t('aiUnavailableNotice')}
                </AlertDescription>
              </Alert>
            )}

            {/* 1. Celebrate Done */}
            <section className="space-y-2.5" data-testid="shutdown-done-section">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">{t('doneHeading')}</h2>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="secondary" className="tabular-nums" data-testid="shutdown-done-count">
                    {t('doneCountBadge', { count: String(review.counts.completedToday) })}
                  </Badge>
                  {review.counts.completedToday > 0 && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {t('doneBreakdown', {
                        todos: String(review.counts.completedTodosToday),
                        tasks: String(review.counts.completedTasksToday),
                      })}
                    </span>
                  )}
                </div>
              </div>

              <div
                className="rounded-md border border-border bg-muted/35 p-3 text-sm leading-relaxed text-foreground"
                data-testid="shutdown-summary-text"
              >
                {review.summary}
              </div>

              {review.completedToday.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('doneEmpty')}</p>
              ) : (
                <ul className="space-y-1.5" data-testid="shutdown-done-list">
                  {review.completedToday.map((item) => (
                    <li
                      key={`${item.kind}-${item.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm"
                    >
                      <span className="min-w-0 flex-1 truncate text-foreground">{item.title}</span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {item.projectName && (
                          <Badge variant="outline">{item.projectName}</Badge>
                        )}
                        <Badge variant="secondary">
                          {item.kind === 'todo' ? t('kindTodo') : t('kindTask')}
                        </Badge>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* 2. Batch Rollover */}
            <section className="space-y-2.5" data-testid="shutdown-rollover-section">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">{t('rolloverHeading')}</h2>
                <Badge variant="outline" className="tabular-nums" data-testid="shutdown-rollover-count">
                  {t('rolloverCountBadge', {
                    count: String(review.counts.unfinishedToday + review.counts.overdue),
                  })}
                </Badge>
              </div>

              {review.unfinished.length === 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="shutdown-rollover-empty">
                  {t('rolloverEmpty')}
                </p>
              ) : (
                <div className="space-y-3">
                  {personalUnfinished.length > 0 && (
                    <div className="flex flex-wrap items-end justify-between gap-2 rounded-md border border-border bg-muted/25 p-2.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="max-md:min-h-11"
                          disabled={remainingUnappliedTodos.length === 0}
                          onClick={() => handleSelectAllToggle(true)}
                          data-testid="shutdown-rollover-select-all"
                        >
                          {t('rolloverSelectAll')}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="max-md:min-h-11"
                          disabled={selectedCandidates.length === 0}
                          onClick={() => handleSelectAllToggle(false)}
                          data-testid="shutdown-rollover-clear"
                        >
                          {t('rolloverClearSelection')}
                        </Button>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Label htmlFor="shutdown-bulk-date" className="text-xs text-muted-foreground">
                          {t('rolloverTargetDateLabel')}
                        </Label>
                        <DateInput
                          id="shutdown-bulk-date"
                          value={bulkDate}
                          min={review.tomorrow}
                          onChange={handleBulkDateChange}
                          className="w-40"
                          aria-label={t('rolloverTargetDateLabel')}
                        />
                      </div>
                    </div>
                  )}

                  {personalUnfinished.length > 0 && (
                    <ul className="space-y-2" data-testid="shutdown-rollover-list">
                      {personalUnfinished.map((item) => {
                        const draft = rolloverDrafts[item.id] ?? {
                          selected: true,
                          targetDate: item.suggestedDueOn,
                          applied: false,
                          error: null,
                        };
                        return (
                          <li
                            key={item.id}
                            className="space-y-1.5 rounded-md border border-border bg-card p-3"
                            data-testid="shutdown-rollover-row"
                          >
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                                <div className="pt-0.5">
                                  <Checkbox
                                    checked={draft.selected}
                                    disabled={draft.applied || rolloverMutation.isPending}
                                    aria-label={t('rolloverItemCheckboxLabel', { title: item.title })}
                                    onCheckedChange={(checked) => {
                                      setRolloverDrafts((prev) => ({
                                        ...prev,
                                        [item.id]: { ...(prev[item.id] ?? draft), selected: checked === true },
                                      }));
                                    }}
                                  />
                                </div>
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="truncate text-sm font-medium text-foreground">
                                      {item.title}
                                    </span>
                                    <Badge variant={item.overdue ? 'destructive' : 'outline'}>
                                      {item.overdue ? t('rolloverOverdueTag') : t('rolloverTodayTag')}
                                    </Badge>
                                    {draft.applied && (
                                      <Badge variant="brand" data-testid="shutdown-rollover-applied-badge">
                                        {t('rolloverDoneTag')}
                                      </Badge>
                                    )}
                                  </div>
                                  {item.reason && (
                                    <p className="text-xs text-muted-foreground">{item.reason}</p>
                                  )}
                                </div>
                              </div>
                              <div className="shrink-0">
                                <DateInput
                                  value={draft.targetDate}
                                  min={review.tomorrow}
                                  disabled={draft.applied || rolloverMutation.isPending}
                                  aria-label={t('rolloverItemDateLabel', { title: item.title })}
                                  className="w-36"
                                  onChange={(nextDate) => {
                                    setRolloverDrafts((prev) => ({
                                      ...prev,
                                      [item.id]: { ...(prev[item.id] ?? draft), targetDate: nextDate, error: null },
                                    }));
                                  }}
                                />
                              </div>
                            </div>
                            {draft.error && (
                              <p className="text-xs text-destructive" role="alert">
                                {draft.error}
                              </p>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  {personalUnfinished.length > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {batchSummaryError ? (
                        <p className="text-xs text-destructive" role="alert">
                          {batchSummaryError}
                        </p>
                      ) : (
                        <span />
                      )}
                      <Button
                        type="button"
                        size="sm"
                        className="max-md:min-h-11"
                        disabled={selectedCandidates.length === 0 || rolloverMutation.isPending}
                        onClick={() => rolloverMutation.mutate(selectedCandidates)}
                        data-testid="shutdown-rollover-submit"
                      >
                        {rolloverMutation.isPending
                          ? t('rolloverSubmitting')
                          : t('rolloverSubmit', { count: String(selectedCandidates.length) })}
                      </Button>
                    </div>
                  )}

                  {teamUnfinished.length > 0 && (
                    <div className="space-y-1.5 rounded-md border border-border bg-muted/25 p-3">
                      <p className="text-xs text-muted-foreground">{t('rolloverTeamHint')}</p>
                      <ul className="space-y-1">
                        {teamUnfinished.map((item) => (
                          <li
                            key={item.id}
                            className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground"
                          >
                            <span className="truncate">{item.title}</span>
                            <Badge variant="outline">
                              {item.projectName ?? t('kindTask')}
                            </Badge>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* 3. Tomorrow's Top 3 */}
            <section className="space-y-2.5" data-testid="shutdown-top3-section">
              <h2 className="text-sm font-semibold text-foreground">{t('top3Heading')}</h2>
              {review.tomorrowTop3.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('top3Empty')}</p>
              ) : (
                <ol className="space-y-1.5" data-testid="shutdown-top3-list">
                  {review.tomorrowTop3.map((item, idx) => (
                    <li
                      key={`${item.kind}-${item.id}`}
                      className="flex items-start gap-2.5 rounded-md border border-border bg-card px-3 py-2"
                    >
                      <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary tabular-nums">
                        {String(idx + 1)}
                      </span>
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="truncate text-sm font-medium text-foreground">{item.title}</p>
                        {item.reason && (
                          <p className="text-xs text-muted-foreground">{item.reason}</p>
                        )}
                      </div>
                      <Badge variant="secondary" className="shrink-0">
                        {item.kind === 'todo' ? t('kindTodo') : t('kindTask')}
                      </Badge>
                    </li>
                  ))}
                </ol>
              )}
            </section>

            {/* 4. Standup Handoff */}
            <section className="space-y-2" data-testid="shutdown-standup-section">
              <div className="space-y-0.5">
                <Label htmlFor="shutdown-standup-textarea" className="text-sm font-semibold text-foreground">
                  {t('standupHeading')}
                </Label>
                <p className="text-xs text-muted-foreground">{t('standupHint')}</p>
              </div>
              <Textarea
                id="shutdown-standup-textarea"
                rows={3}
                value={standupText}
                aria-label={t('standupLabel')}
                onChange={(e) => {
                  setStandupText(e.target.value);
                  if (copyStatus !== 'idle') setCopyStatus('idle');
                }}
                data-testid="shutdown-standup-textarea"
              />
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="max-md:min-h-11"
                    disabled={standupText.trim().length === 0}
                    onClick={() => void handleCopyStandup()}
                    data-testid="shutdown-copy-standup-btn"
                  >
                    {t('copyStandup')}
                  </Button>
                  {showCommsLink && (
                    <a
                      href={commsHref}
                      onClick={() => onOpenChange(false)}
                      className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-link underline"
                      data-testid="shutdown-open-comms-link"
                    >
                      {t('openCommsLink')}
                    </a>
                  )}
                </div>
                {copyStatus !== 'idle' && (
                  <p
                    role="status"
                    className="text-xs font-medium text-foreground"
                    data-testid="shutdown-copy-status"
                  >
                    {copyStatus === 'copied' ? t('copiedStatus') : t('copyFailedStatus')}
                  </p>
                )}
              </div>
            </section>
          </div>
        ) : null}

        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="max-md:min-h-11"
            disabled={reviewMutation.isPending}
            onClick={() => reviewMutation.mutate()}
            data-testid="shutdown-refresh-btn"
          >
            {t('refresh')}
          </Button>
          <DialogClose
            render={
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-md:min-h-11"
                data-testid="shutdown-close-btn"
              >
                {t('close')}
              </Button>
            }
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
