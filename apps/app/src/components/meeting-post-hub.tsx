// SPDX-License-Identifier: AGPL-3.0-only
// Unified Post-Meeting Cross-App Command Center UI (#11992): inline calm card (<PostMeetingCommandHub />)
// and header trigger + slide-over sheet (<PostMeetingHubTrigger />). Supports two-tier human approval:
// Tier 1 batch-approves safe internal actions (Tasks, Minutes Note, Personal To-dos) with partial-failure
// resilience; Tier 2 jumps to contextual per-channel review sections or opens Quick Share on the exact tab.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { errorMessage } from '../lib/api.ts';
import {
  POST_MEETING_REVIEW_GROUP_ORDER,
  buildPostMeetingHubModel,
  scrollToMeetingHandoffAnchor,
  type PostMeetingBatchAction,
  type PostMeetingBatchActionId,
  type PostMeetingHubAnchor,
  type PostMeetingHubInput,
  type PostMeetingHubModel,
  type PostMeetingItemStatus,
  type PostMeetingQuickShareTab,
  type PostMeetingReviewGroup,
  type PostMeetingReviewItem,
} from '../lib/meeting-post-hub.ts';

export interface PostMeetingBatchOutcome {
  id: PostMeetingBatchActionId;
  count: number;
  ok: boolean;
  unavailable?: boolean | undefined;
  error?: unknown;
}

export interface PostMeetingSaveTodosOptions {
  /** True when `accept_clean_tasks` was selected in the same approved batch; callers must exclude clean items so scope stays strictly what the user approved and already-accepted items do not trigger ACTION_ITEM_ACCEPTED. */
  excludeCleanAccepted: boolean;
}

export interface PostMeetingCommandHubProps {
  input: PostMeetingHubInput;
  model?: PostMeetingHubModel | undefined;
  onAcceptCleanTasks?: (() => Promise<void> | void) | undefined;
  onSaveMinutesNote?: (() => Promise<void> | void) | undefined;
  onSavePersonalTodos?: ((options: PostMeetingSaveTodosOptions) => Promise<void> | void) | undefined;
  onJumpToAnchor?: ((anchorId: PostMeetingHubAnchor) => void) | undefined;
  onOpenQuickShare?: ((tab: PostMeetingQuickShareTab) => void) | undefined;
  onAfterNavigate?: (() => void) | undefined;
  embedded?: boolean | undefined;
  className?: string | undefined;
}

export interface PostMeetingHubTriggerProps extends Omit<PostMeetingCommandHubProps, 'embedded' | 'onAfterNavigate'> {
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  triggerClassName?: string | undefined;
}

function statusBadgeVariant(status: PostMeetingItemStatus): 'secondary' | 'success' | 'warning' {
  if (status === 'done') return 'success';
  if (status === 'attention') return 'warning';
  return 'secondary';
}

export function PostMeetingCommandHub({
  input,
  model,
  onAcceptCleanTasks,
  onSaveMinutesNote,
  onSavePersonalTodos,
  onJumpToAnchor,
  onOpenQuickShare,
  onAfterNavigate,
  embedded = false,
  className,
}: PostMeetingCommandHubProps) {
  const t = useTranslations('meetings.postHub');
  const tGroups = useTranslations('meetings.results.groups');
  const idPrefix = useId();

  const resolvedModel = useMemo(() => model ?? buildPostMeetingHubModel(input), [model, input]);
  const [deselected, setDeselected] = useState<ReadonlySet<PostMeetingBatchActionId>>(() => new Set());
  const [isRunning, setIsRunning] = useState(false);
  const [outcomes, setOutcomes] = useState<readonly PostMeetingBatchOutcome[]>([]);

  const mountedRef = useRef(true);
  const runningRef = useRef(false);
  const handlersRef = useRef({ onAcceptCleanTasks, onSaveMinutesNote, onSavePersonalTodos });
  handlersRef.current = { onAcceptCleanTasks, onSaveMinutesNote, onSavePersonalTodos };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isAcceptCleanSelected = useMemo(
    () =>
      resolvedModel.batchActions.some(
        (action) => action.id === 'accept_clean_tasks' && !deselected.has('accept_clean_tasks'),
      ),
    [resolvedModel.batchActions, deselected],
  );

  const effectiveBatchCount = (action: PostMeetingBatchAction): number => {
    if (action.id === 'save_personal_todos' && isAcceptCleanSelected) {
      return Math.max(0, action.count - (action.overlapWithCleanCount ?? 0));
    }
    return action.count;
  };

  const selectedBatchActions = useMemo(
    () =>
      resolvedModel.batchActions.filter((action) => {
        if (deselected.has(action.id)) return false;
        if (action.id === 'save_personal_todos' && isAcceptCleanSelected) {
          return Math.max(0, action.count - (action.overlapWithCleanCount ?? 0)) > 0;
        }
        return true;
      }),
    [resolvedModel.batchActions, deselected, isAcceptCleanSelected],
  );

  const groupedReviewItems = useMemo(() => {
    const groups: Array<{ group: PostMeetingReviewGroup; items: PostMeetingReviewItem[] }> = [];
    for (const group of POST_MEETING_REVIEW_GROUP_ORDER) {
      const items = resolvedModel.reviewItems.filter((item) => item.group === group);
      if (items.length > 0) {
        groups.push({ group, items });
      }
    }
    return groups;
  }, [resolvedModel.reviewItems]);

  const toggleBatchAction = (id: PostMeetingBatchActionId, checked: boolean) => {
    setDeselected((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const batchActionLabel = (action: PostMeetingBatchAction): string => {
    const count = effectiveBatchCount(action);
    switch (action.id) {
      case 'accept_clean_tasks':
        return t('batch.accept_clean_tasks', { count });
      case 'save_minutes_note':
        return t('batch.save_minutes_note');
      case 'save_personal_todos':
        return t('batch.save_personal_todos', { count });
    }
  };

  const outcomeActionLabel = (outcome: PostMeetingBatchOutcome): string => {
    switch (outcome.id) {
      case 'accept_clean_tasks':
        return t('batch.accept_clean_tasks', { count: outcome.count });
      case 'save_minutes_note':
        return t('batch.save_minutes_note');
      case 'save_personal_todos':
        return t('batch.save_personal_todos', { count: outcome.count });
    }
  };

  const runSingleBatchAction = async (
    id: PostMeetingBatchActionId,
    count: number,
    excludeCleanAccepted: boolean,
  ): Promise<PostMeetingBatchOutcome> => {
    const currentHandlers = handlersRef.current;
    if (id === 'accept_clean_tasks') {
      if (!currentHandlers.onAcceptCleanTasks) {
        return { id, count, ok: false, unavailable: true };
      }
      try {
        await currentHandlers.onAcceptCleanTasks();
        return { id, count, ok: true };
      } catch (error) {
        return { id, count, ok: false, error };
      }
    }
    if (id === 'save_minutes_note') {
      if (!currentHandlers.onSaveMinutesNote) {
        return { id, count, ok: false, unavailable: true };
      }
      try {
        await currentHandlers.onSaveMinutesNote();
        return { id, count, ok: true };
      } catch (error) {
        return { id, count, ok: false, error };
      }
    }
    if (!currentHandlers.onSavePersonalTodos) {
      return { id, count, ok: false, unavailable: true };
    }
    try {
      await currentHandlers.onSavePersonalTodos({ excludeCleanAccepted });
      return { id, count, ok: true };
    } catch (error) {
      return { id, count, ok: false, error };
    }
  };

  const handleBatchRun = async () => {
    if (runningRef.current || selectedBatchActions.length === 0) return;
    runningRef.current = true;
    setIsRunning(true);
    setOutcomes([]);

    // Lock the approved batch scope at click time so a failure in `accept_clean_tasks`
    // never widens `save_personal_todos` beyond the count the user reviewed and confirmed.
    const hasAcceptCleanInQueue = selectedBatchActions.some((action) => action.id === 'accept_clean_tasks');
    const queue = selectedBatchActions.map((action) => ({
      id: action.id,
      count: effectiveBatchCount(action),
    }));
    const results: PostMeetingBatchOutcome[] = [];

    try {
      for (const entry of queue) {
        const excludeCleanAccepted = entry.id === 'save_personal_todos' && hasAcceptCleanInQueue;
        const result = await runSingleBatchAction(entry.id, entry.count, excludeCleanAccepted);
        results.push(result);
        if (mountedRef.current) {
          setOutcomes([...results]);
        }
      }
    } finally {
      runningRef.current = false;
      if (mountedRef.current) {
        setIsRunning(false);
      }
    }
  };

  const handleReviewAction = (item: PostMeetingReviewItem) => {
    const runNavigation = () => {
      if (item.quickShareTab && onOpenQuickShare) {
        onOpenQuickShare(item.quickShareTab);
      } else if (onJumpToAnchor) {
        onJumpToAnchor(item.anchorId);
      } else {
        scrollToMeetingHandoffAnchor(item.anchorId);
      }
    };

    if (onAfterNavigate) {
      onAfterNavigate();
      if (embedded && !item.quickShareTab && !onJumpToAnchor) {
        queueMicrotask(runNavigation);
        return;
      }
    }
    runNavigation();
  };

  const succeededCount = outcomes.filter((item) => item.ok).length;
  const failedCount = outcomes.length - succeededCount;

  const progressPill =
    resolvedModel.progress.totalCount > 0 ? (
      <Badge
        variant={resolvedModel.allDone ? 'success' : 'secondary'}
        className="tabular-nums"
        data-testid="post-hub-progress"
      >
        {t('progressPill', {
          completed: resolvedModel.progress.completedCount,
          total: resolvedModel.progress.totalCount,
        })}
      </Badge>
    ) : null;

  const body = (
    <div className="space-y-4">
      {resolvedModel.progress.totalCount > 0 && (
        <div
          role="progressbar"
          aria-valuenow={resolvedModel.progress.percent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={t('progressAria', {
            completed: resolvedModel.progress.completedCount,
            total: resolvedModel.progress.totalCount,
          })}
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          data-testid="post-hub-progressbar"
        >
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-200 motion-reduce:transition-none"
            style={{ width: `${resolvedModel.progress.percent}%` }}
          />
        </div>
      )}

      {resolvedModel.isEmpty ? (
        <p className="text-sm text-muted-foreground" data-testid="post-hub-empty">
          {t('empty')}
        </p>
      ) : (
        <>
          {resolvedModel.allDone && (
            <p className="text-sm text-muted-foreground" data-testid="post-hub-all-done">
              {t('allDone')}
            </p>
          )}

          {resolvedModel.batchActions.length > 0 && (
            <section
              aria-labelledby={`${idPrefix}-tier1-heading`}
              className="space-y-3 rounded-lg border border-border bg-muted/30 p-3"
              data-testid="post-hub-tier1"
            >
              <div className="space-y-0.5">
                <h3 id={`${idPrefix}-tier1-heading`} className="text-xs font-semibold text-foreground">
                  {t('tier1Title')}
                </h3>
                <p className="text-xs text-muted-foreground">{t('tier1Hint')}</p>
              </div>

              <ul className="space-y-1.5" role="list">
                {resolvedModel.batchActions.map((action) => {
                  const checkboxId = `${idPrefix}-batch-${action.id}`;
                  const displayCount = effectiveBatchCount(action);
                  const coveredByCleanAccept = action.id === 'save_personal_todos' && isAcceptCleanSelected && displayCount === 0;
                  const checked = !deselected.has(action.id) && !coveredByCleanAccept;
                  return (
                    <li
                      key={action.id}
                      className="rounded-md border border-border/70 bg-background px-2.5 py-1"
                      data-testid={`post-hub-batch-item-${action.id}`}
                    >
                      <label
                        htmlFor={checkboxId}
                        className="flex min-h-[44px] cursor-pointer items-center gap-2.5 text-sm text-foreground md:min-h-0 md:py-1"
                      >
                        <Checkbox
                          id={checkboxId}
                          checked={checked}
                          disabled={isRunning || coveredByCleanAccept}
                          onCheckedChange={(next) => toggleBatchAction(action.id, Boolean(next))}
                          data-testid={`post-hub-batch-check-${action.id}`}
                        />
                        <span className="flex flex-1 items-center justify-between gap-2">
                          <span>{batchActionLabel(action)}</span>
                          <Badge variant="outline" className="tabular-nums">
                            {displayCount}
                          </Badge>
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="text-xs text-muted-foreground tabular-nums" data-testid="post-hub-selected-count">
                  {t('batchSelectedCount', { count: selectedBatchActions.length })}
                </span>
                <Button
                  type="button"
                  size="sm"
                  loading={isRunning}
                  disabled={isRunning || selectedBatchActions.length === 0}
                  onClick={() => void handleBatchRun()}
                  className="min-h-[44px] md:min-h-0"
                  data-testid="post-hub-batch-run"
                >
                  {t('batchRunButton')}
                </Button>
              </div>
            </section>
          )}

          {groupedReviewItems.length > 0 && (
            <section aria-labelledby={`${idPrefix}-tier2-heading`} className="space-y-3" data-testid="post-hub-tier2">
              <h3 id={`${idPrefix}-tier2-heading`} className="text-xs font-semibold text-foreground">
                {t('tier2Title')}
              </h3>

              <div className="space-y-3">
                {groupedReviewItems.map(({ group, items }) => (
                  <div key={group} className="space-y-1.5" data-testid={`post-hub-group-${group}`}>
                    <p className="text-xs font-medium text-muted-foreground">
                      {tGroups(group)}
                    </p>
                    <ul className="divide-y divide-border rounded-lg border border-border bg-background" role="list">
                      {items.map((item) => {
                        const itemTitle = t(`items.${item.id}.title`);
                        const itemDesc =
                          item.id === 'open_actions'
                            ? t('items.open_actions.desc', { count: item.count ?? 0 })
                            : item.id === 'minutes_link' && item.count !== undefined && item.count > 0
                              ? t('items.minutes_link.activeCount', { count: item.count })
                              : t(`items.${item.id}.desc`);
                        return (
                          <li
                            key={item.id}
                            className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                            data-testid={`post-hub-review-${item.id}`}
                          >
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-sm font-medium text-foreground">{itemTitle}</span>
                                <Badge
                                  variant={statusBadgeVariant(item.status)}
                                  data-testid={`post-hub-status-${item.id}`}
                                >
                                  {t(`status.${item.status}`)}
                                </Badge>
                                {item.aiAssisted && (
                                  <Badge variant="proposal" data-testid={`post-hub-ai-${item.id}`}>
                                    {t('vyDraftBadge')}
                                  </Badge>
                                )}
                              </div>
                              <p className="text-xs text-muted-foreground">{itemDesc}</p>
                            </div>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => handleReviewAction(item)}
                              aria-label={t('reviewActionAria', { item: itemTitle })}
                              className="min-h-[44px] shrink-0 md:min-h-0"
                              data-testid={`post-hub-action-${item.id}`}
                            >
                              {t('reviewAction')}
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}

      <div role="status" aria-live="polite" className="space-y-1.5" data-testid="post-hub-batch-status">
        {outcomes.length > 0 && (
          <div className="rounded-lg border border-border bg-muted/40 p-2.5 text-xs">
            <p className="font-medium text-foreground">
              {failedCount === 0
                ? t('batchSummaryAllOk', { succeeded: succeededCount })
                : t('batchSummaryPartial', {
                    succeeded: succeededCount,
                    total: outcomes.length,
                    failed: failedCount,
                  })}
            </p>
            <ul className="mt-1 space-y-1" role="list">
              {outcomes.map((outcome) => (
                <li
                  key={outcome.id}
                  data-testid={`post-hub-outcome-${outcome.id}`}
                  data-status={outcome.ok ? 'ok' : 'error'}
                  className={outcome.ok ? 'text-success' : 'text-destructive'}
                >
                  <span>{outcomeActionLabel(outcome)}: </span>
                  <span>
                    {outcome.ok
                      ? t('batchItemSucceeded')
                      : t('batchItemFailed', {
                          reason: outcome.unavailable ? t('batchActionUnavailable') : errorMessage(outcome.error),
                        })}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );

  if (embedded) {
    return (
      <div className={className} data-testid="post-meeting-command-hub">
        {progressPill && <div className="mb-3 flex items-center justify-end">{progressPill}</div>}
        {body}
      </div>
    );
  }

  return (
    <Card className={className} data-testid="post-meeting-command-hub">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle role="heading" aria-level={2} className="text-base font-medium">
            {t('title')}
          </CardTitle>
          {progressPill}
        </div>
        <CardDescription className="text-xs text-muted-foreground">
          {resolvedModel.aiEnabled ? t('subtitleAiOn') : t('subtitleAiOff')}
        </CardDescription>
      </CardHeader>
      <CardContent>{body}</CardContent>
    </Card>
  );
}

export function PostMeetingHubTrigger({
  open,
  onOpenChange,
  triggerClassName,
  input,
  model,
  ...rest
}: PostMeetingHubTriggerProps) {
  const t = useTranslations('meetings.postHub');
  const common = useTranslations('common');
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const navigatingCloseRef = useRef(false);

  const isControlled = open !== undefined;
  const isOpen = isControlled ? open : uncontrolledOpen;

  useEffect(() => {
    if (isOpen) {
      navigatingCloseRef.current = false;
    }
  }, [isOpen]);

  const handleOpenChange = (next: boolean) => {
    if (next) {
      navigatingCloseRef.current = false;
    }
    if (!isControlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const resolvedModel = useMemo(() => model ?? buildPostMeetingHubModel(input), [model, input]);
  const pendingCount = resolvedModel.progress.remainingCount;
  const triggerAriaLabel =
    pendingCount > 0 ? t('triggerAriaWithPending', { count: pendingCount }) : t('triggerAriaDone');

  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        size="sm"
        aria-expanded={isOpen}
        onClick={() => handleOpenChange(true)}
        className={`min-h-[44px] md:min-h-0${triggerClassName ? ` ${triggerClassName}` : ''}`}
        data-testid="post-meeting-hub-trigger"
      >
        <span>{t('triggerLabel')}</span>
        {pendingCount > 0 && (
          <Badge variant="brand" className="tabular-nums" aria-hidden="true" data-testid="post-meeting-hub-badge">
            {pendingCount}
          </Badge>
        )}
        <span className="sr-only">{`, ${triggerAriaLabel}`}</span>
      </Button>

      <Sheet open={isOpen} onOpenChange={handleOpenChange}>
        <SheetContent
          closeLabel={common('close')}
          finalFocus={() => (navigatingCloseRef.current ? false : (triggerRef.current ?? true))}
          className="sm:max-w-xl"
          data-testid="post-meeting-hub-sheet"
        >
          <SheetHeader>
            <SheetTitle>{t('title')}</SheetTitle>
            <SheetDescription>
              {resolvedModel.aiEnabled ? t('subtitleAiOn') : t('subtitleAiOff')}
            </SheetDescription>
          </SheetHeader>
          <SheetBody>
            <PostMeetingCommandHub
              embedded
              input={input}
              model={resolvedModel}
              onAfterNavigate={() => {
                navigatingCloseRef.current = true;
                handleOpenChange(false);
              }}
              {...rest}
            />
          </SheetBody>
        </SheetContent>
      </Sheet>
    </>
  );
}
