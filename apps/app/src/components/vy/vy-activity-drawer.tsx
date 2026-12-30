// SPDX-License-Identifier: AGPL-3.0-only
// Non-blocking Right-Side Lifecycle Drawer (Mode B) for Vy Workspace v2 (#13279, docs/plan/vy-workspace-v2.md section 3.2).
// Renders full end-to-end progress timeline, embedded proposal approval (preserving R2/R3 MFA & four-eyes),
// validated source record links, and inline Reply-to-task (Vy bound thread when AI is on, deterministic task comment when AI is off).
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type {
  CoworkerKey,
  VyActivityDetailResult,
  VyActivityDetailSubjectType,
  VyActivityLifecycleStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { createIdempotencyKey } from '../../lib/coworker-chat.ts';
import { isImeComposing } from '../../lib/ime.ts';
import { pollEvery, SAFETY_POLL_MS, useStreamLive } from '../../lib/stream-hook.ts';
import { toast } from '../../lib/toast.ts';
import { todayPath } from '../../lib/today.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { safeTodayHref } from '../../lib/vy-today.ts';
import { ErrorText } from '../ui.tsx';
import { VyEmbeddedProposalCard } from './vy-embedded-proposal-card.tsx';
import { VyProgressTimeline } from './vy-progress-timeline.tsx';

export interface VySelectedActivity {
  subjectType: VyActivityDetailSubjectType;
  subjectId: string;
  /** Rail item ID for focus restoration on close. */
  railItemId?: string | undefined;
}

export interface VyActivityDrawerProps {
  slug: string;
  gmName: string;
  selected: VySelectedActivity;
  canUseVy: boolean;
  canOpenVyThread: boolean;
  canMutateTasks?: boolean | undefined;
  canDecideExternalMcp?: boolean | undefined;
  orgBookCurrency?: string | undefined;
  coworkerNames?: Partial<Record<CoworkerKey, string>> | undefined;
  onBack: () => void;
  onOpenChatThread: (detail: VyActivityDetailResult) => Promise<void> | void;
  onReplyWithVy: (detail: VyActivityDetailResult, text: string) => Promise<boolean>;
  onOpenRoutines?: ((routineId?: string) => void) | undefined;
  onClose?: (() => void) | undefined;
  closeLabel?: string | undefined;
  className?: string | undefined;
}

function statusBadgeVariant(
  status: VyActivityLifecycleStatus,
): 'brand' | 'warning' | 'success' | 'destructive' | 'proposal' | 'secondary' {
  switch (status) {
    case 'working':
    case 'started':
      return 'brand';
    case 'ready_for_review':
      return 'proposal';
    case 'needs_attention':
      return 'warning';
    case 'approved':
    case 'completed':
      return 'success';
    case 'failed':
      return 'destructive';
    default:
      return 'secondary';
  }
}

export function VyActivityDrawer({
  slug,
  gmName,
  selected,
  canUseVy,
  canOpenVyThread,
  canMutateTasks = true,
  canDecideExternalMcp = false,
  orgBookCurrency = 'VND',
  coworkerNames,
  onBack,
  onOpenChatThread,
  onReplyWithVy,
  onOpenRoutines,
  onClose,
  closeLabel,
  className,
}: VyActivityDrawerProps) {
  const t = useTranslations('vyWorkspace.drawer');
  const tRail = useTranslations('vyWorkspace.tasksRail');
  const f = useFormat();
  const qc = useQueryClient();
  const replyInputId = useId();

  const backButtonRef = useRef<HTMLButtonElement>(null);
  const createdReviewTaskRef = useRef<{ proposalId: string; taskId: string } | null>(null);
  const streamLive = useStreamLive();
  const [replyText, setReplyText] = useState('');
  const [replyError, setReplyError] = useState<string | null>(null);
  const [replyBusy, setReplyBusy] = useState(false);
  const [openingChat, setOpeningChat] = useState(false);

  const detailQuery = useQuery({
    ...orpc.vy.activity.detail.queryOptions({
      input: {
        subjectType: selected.subjectType,
        subjectId: selected.subjectId,
      },
    }),
    staleTime: 10_000,
    refetchInterval: (query) => {
      const current = query.state.data;
      if (
        selected.subjectType === 'routine_run' &&
        (!current || current.lifecycleStatus === 'started' || current.lifecycleStatus === 'working')
      ) {
        return 10_000;
      }
      return pollEvery(streamLive, 15_000, SAFETY_POLL_MS);
    },
    retry: false,
  });

  // Focus the back button when entering Mode B so keyboard and screen-reader users land cleanly in the inspector.
  useEffect(() => {
    const timer = globalThis.setTimeout(() => {
      backButtonRef.current?.focus({ preventScroll: true });
    }, 0);
    return () => globalThis.clearTimeout(timer);
  }, [selected.subjectType, selected.subjectId]);

  const handleContainerKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape') return;
    // A dialog opened from here (step-up) is a React child in a portal: its Escape bubbles to this handler, but it must
    // close that dialog only, not the drawer behind it.
    if (!event.currentTarget.contains(event.target as Node)) return;
    event.stopPropagation();
    // Escape that cancels an IME composition belongs to the reply box; closing here would drop the typed text.
    if (isImeComposing(event)) return;
    onBack();
  };

  const invalidateActivity = () => {
    void qc.invalidateQueries({ queryKey: orpc.vy.activity.detail.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.activity.list.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.outputs.list.key() });
    void qc.invalidateQueries({ queryKey: orpc.tasks.list.key() });
  };

  const setTaskStatusMutation = useMutation(
    orpc.tasks.setStatus.mutationOptions({
      onSuccess: () => {
        toast(t('statusUpdatedToast'), 'success');
        invalidateActivity();
      },
    }),
  );

  const createTaskMutation = useMutation(orpc.tasks.create.mutationOptions());
  const commentTaskMutation = useMutation(orpc.tasks.comment.mutationOptions());

  const detail = detailQuery.data ?? null;

  // Says a change of the open item (a refetch, an approval, a coworker's new step) to a screen reader. The first load is
  // not a change: the focus has just moved into the drawer and the content is read from there.
  const latestStep = detail?.steps.filter((step) => step.status !== 'upcoming').at(-1) ?? null;
  const progressKey = detail
    ? `${detail.lifecycleStatus}|${latestStep ? `${latestStep.id}:${latestStep.status}` : ''}`
    : null;
  const [seenProgressKey, setSeenProgressKey] = useState<string | null>(null);
  const [progressAnnouncement, setProgressAnnouncement] = useState('');
  if (detail !== null && progressKey !== seenProgressKey) {
    setSeenProgressKey(progressKey);
    if (seenProgressKey !== null) {
      const status = tRail(`status.${detail.lifecycleStatus}`);
      setProgressAnnouncement(
        latestStep
          ? t('progressAnnouncement', { status, step: latestStep.summary })
          : t('progressAnnouncementNoStep', { status }),
      );
    }
  }

  const handleOpenChat = async () => {
    if (!detail || openingChat) return;
    setOpeningChat(true);
    setReplyError(null);
    try {
      await onOpenChatThread(detail);
    } catch (err) {
      setReplyError(errorMessage(err) || t('replyChatFailed'));
    } finally {
      setOpeningChat(false);
    }
  };

  const handleReplySubmit = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (!detail || replyBusy) return;
    const trimmed = replyText.trim();
    if (!trimmed) return;
    setReplyError(null);
    setReplyBusy(true);

    try {
      // When Vy chat is enabled and ready, route Reply-to-task through the bound Vy thread (Vy is the single chat interface).
      // Never silently fall back to public kernel.task.comment if the Vy thread reply fails.
      if (canUseVy && canOpenVyThread && (detail.taskId || detail.proposalId)) {
        const sent = await onReplyWithVy(detail, trimmed);
        if (sent) {
          setReplyText('');
          toast(t('replyChatSuccess', { name: gmName }), 'success');
          invalidateActivity();
        } else {
          setReplyError(t('replyChatFailed'));
        }
        return;
      }

      // Deterministic AI-off (or non-chat) fallback: persist note via kernel.task.comment.
      // For standalone proposals without a task yet, create a server-verified linked review task first.
      if (!canMutateTasks) {
        setReplyError(t('replyChatFailed'));
        return;
      }
      let targetTaskId =
        detail.taskId ??
        (detail.proposalId && createdReviewTaskRef.current?.proposalId === detail.proposalId
          ? createdReviewTaskRef.current.taskId
          : null);
      if (!targetTaskId && detail.subjectType === 'proposal' && detail.proposalId) {
        const created = await createTaskMutation.mutateAsync({
          title: detail.title.slice(0, 300),
          assigneePositionId: null,
          proposalId: detail.proposalId,
          idempotencyKey: createIdempotencyKey(),
        });
        targetTaskId = created.taskId;
        createdReviewTaskRef.current = { proposalId: detail.proposalId, taskId: created.taskId };
      }
      if (!targetTaskId) {
        setReplyError(t('replyChatFailed'));
        return;
      }
      await commentTaskMutation.mutateAsync({
        id: targetTaskId,
        body: trimmed,
        idempotencyKey: createIdempotencyKey(),
      });
      setReplyText('');
      toast(t('replyCommentSuccess'), 'success');
      invalidateActivity();
    } catch (err) {
      setReplyError(errorMessage(err));
    } finally {
      setReplyBusy(false);
    }
  };

  const handleReplyKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !isImeComposing(event)) {
      event.preventDefault();
      void handleReplySubmit();
    }
  };

  const canReply =
    detail !== null &&
    ((canUseVy && canOpenVyThread && Boolean(detail.taskId || detail.proposalId)) ||
      (canMutateTasks &&
        (Boolean(detail.taskId) || (detail.subjectType === 'proposal' && Boolean(detail.proposalId)))));

  const useVyChatReply = canUseVy && canOpenVyThread && Boolean(detail?.taskId || detail?.proposalId);

  return (
    <aside
      aria-label={t('landmarkLabel')}
      data-testid="vy-activity-drawer"
      onKeyDown={handleContainerKeyDown}
      className={cn(
        'flex max-h-[60vh] w-full shrink-0 flex-col border-t border-border bg-muted/20 lg:h-full lg:max-h-none lg:w-[22rem] lg:border-t-0 lg:border-l',
        className,
      )}
    >
      <p role="status" className="sr-only" data-testid="vy-activity-drawer-announcement">
        {progressAnnouncement}
      </p>
      {/* Top sticky header: < Back, Open thread, Close */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <button
          ref={backButtonRef}
          type="button"
          onClick={onBack}
          data-testid="vy-activity-drawer-back"
          className={cn(
            'inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-foreground transition-colors motion-reduce:transition-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
            PHONE_TARGET,
          )}
        >
          <NavIcon name="chevronRight" className="size-3.5 rotate-180 text-muted-foreground" />
          <span>{t('back')}</span>
        </button>

        <div className="flex items-center gap-1">
          {detail && canUseVy && canOpenVyThread && (detail.taskId || detail.proposalId) ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={openingChat}
              onClick={() => void handleOpenChat()}
              data-testid="vy-activity-drawer-open-chat"
              className={cn('h-8 gap-1.5 px-2 text-xs', PHONE_TARGET)}
            >
              <NavIcon name="comments" className="size-3.5" />
              <span>{openingChat ? t('openingChat') : t('openChat')}</span>
            </Button>
          ) : null}

          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label={closeLabel ?? t('close')}
              data-testid="vy-activity-drawer-close"
              className={cn(
                'inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-w-11',
                PHONE_TARGET,
              )}
            >
              <NavIcon name="close" className="size-4" />
            </button>
          ) : null}
        </div>
      </div>

      {/* Scrollable body */}
      <div className="app-shell-scroll relative min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {detailQuery.isPending ? (
          <div aria-busy="true" data-testid="vy-activity-drawer-skeleton" className="space-y-4">
            <span className="sr-only">{t('loading')}</span>
            <div className="space-y-2">
              <Skeleton className="h-5 w-4/5" />
              <Skeleton className="h-4 w-1/2" />
            </div>
            <div className="space-y-3 pt-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-3/4" />
            </div>
          </div>
        ) : detailQuery.isError || !detail ? (
          <div data-testid="vy-activity-drawer-error" className="space-y-3 py-4">
            <ErrorText>{detailQuery.error ? errorMessage(detailQuery.error) : t('loadError')}</ErrorText>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void detailQuery.refetch()}
              className={PHONE_TARGET}
            >
              {t('retry')}
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Subject header */}
            <div className="space-y-2">
              <h2 data-testid="vy-activity-drawer-title" className="text-sm font-semibold leading-snug text-foreground">
                {detail.title}
              </h2>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge
                  variant={statusBadgeVariant(detail.lifecycleStatus)}
                  data-testid="vy-activity-drawer-status"
                >
                  {tRail(`status.${detail.lifecycleStatus}`)}
                </Badge>
                {detail.subjectType === 'routine_run' ? (
                  <Badge variant="outline" data-testid="vy-activity-drawer-routine-badge">
                    {t('routineRunBadge')}
                  </Badge>
                ) : null}
                {detail.coworkerName ? (
                  <span data-testid="vy-activity-drawer-coworker">
                    {tRail('preparedBy', { name: detail.coworkerName })}
                  </span>
                ) : null}
                {detail.dueAt ? (
                  <span className="tabular-nums">{t('dueLabel', { date: f.date(detail.dueAt) })}</span>
                ) : null}
              </div>

              {detail.description ? (
                <p className="text-xs leading-relaxed text-muted-foreground whitespace-pre-wrap">
                  {detail.description}
                </p>
              ) : null}

              {canMutateTasks && detail.subjectType === 'task' && detail.taskId && detail.taskStatus ? (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {detail.taskStatus !== 'done' ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={setTaskStatusMutation.isPending}
                      onClick={() =>
                        setTaskStatusMutation.mutate({
                          id: detail.taskId!,
                          status: 'done',
                          idempotencyKey: createIdempotencyKey(),
                        })
                      }
                      data-testid="vy-activity-drawer-mark-done"
                      className={cn('h-8 text-xs', PHONE_TARGET)}
                    >
                      {t('markDone')}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={setTaskStatusMutation.isPending}
                      onClick={() =>
                        setTaskStatusMutation.mutate({
                          id: detail.taskId!,
                          status: 'todo',
                          idempotencyKey: createIdempotencyKey(),
                        })
                      }
                      data-testid="vy-activity-drawer-reopen"
                      className={cn('h-8 text-xs', PHONE_TARGET)}
                    >
                      {t('reopenTask')}
                    </Button>
                  )}
                </div>
              ) : null}
            </div>

            {/* Embedded Proposal / External MCP Action Approval Card */}
            {detail.embeddedProposal || detail.externalMcpProposal ? (
              <VyEmbeddedProposalCard
                key={
                  detail.embeddedProposal
                    ? `proposal:${detail.embeddedProposal.id}:${detail.embeddedProposal.revision}`
                    : `mcp:${detail.externalMcpProposal?.id ?? 'none'}`
                }
                slug={slug}
                coworkerKey={detail.coworkerKey}
                coworkerName={detail.coworkerName}
                proposal={detail.embeddedProposal}
                externalMcpProposal={detail.externalMcpProposal}
                canDecideExternalMcp={canDecideExternalMcp}
                orgBookCurrency={orgBookCurrency}
                onDecided={invalidateActivity}
              />
            ) : null}

            {/* End-to-end Progress Timeline */}
            <section aria-label={t('timelineHeading')} className="space-y-2">
              <h3 className="text-xs font-semibold text-muted-foreground">
                {t('timelineHeading')}
              </h3>
              <VyProgressTimeline
                steps={detail.steps}
                slug={slug}
                canManageCoworkers={canDecideExternalMcp}
                coworkerNames={coworkerNames}
              />
            </section>

            {/* Validated in-app source records */}
            {detail.sourceRecords.length > 0 ? (
              <section aria-label={t('sourceRecordsHeading')} className="space-y-1.5 border-t border-border/70 pt-3">
                <h3 className="text-xs font-semibold text-muted-foreground">
                  {t('sourceRecordsHeading')}
                </h3>
                <ul className="space-y-1">
                  {detail.sourceRecords.map((rec) => {
                    if (rec.kind === 'vy_routine' && onOpenRoutines) {
                      return (
                        <li key={`${rec.kind}:${rec.id}`}>
                          <button
                            type="button"
                            onClick={() => onOpenRoutines(rec.id)}
                            data-testid="vy-activity-source-routine"
                            className={cn(
                              'flex w-full items-center justify-between gap-2 rounded-lg border border-border/70 bg-background px-2.5 py-1.5 text-left text-xs text-foreground transition-colors motion-reduce:transition-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                              PHONE_TARGET,
                            )}
                          >
                            <span className="min-w-0 flex-1 truncate font-medium">{rec.label}</span>
                            <NavIcon name="chevronRight" className="size-3.5 shrink-0 text-muted-foreground" />
                          </button>
                        </li>
                      );
                    }
                    const safeHref = rec.href ? safeTodayHref(rec.href) : null;
                    const fullHref = safeHref ? todayPath(slug, safeHref) : null;
                    return (
                      <li key={`${rec.kind}:${rec.id}`}>
                        {fullHref ? (
                          <Link
                            to={fullHref as never}
                            data-testid="vy-activity-source-link"
                            className={cn(
                              'flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background px-2.5 py-1.5 text-xs text-foreground transition-colors motion-reduce:transition-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                              PHONE_TARGET,
                            )}
                          >
                            <span className="min-w-0 flex-1 truncate font-medium">{rec.label}</span>
                            <NavIcon name="chevronRight" className="size-3.5 shrink-0 text-muted-foreground" />
                          </Link>
                        ) : (
                          <div className="rounded-lg border border-border/70 bg-background px-2.5 py-1.5 text-xs text-muted-foreground">
                            {rec.label}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}
          </div>
        )}
      </div>

      {/* Sticky inline Reply-to-task composer */}
      {canReply ? (
        <form
          onSubmit={(event) => void handleReplySubmit(event)}
          data-testid="vy-activity-reply-form"
          className="shrink-0 space-y-1.5 border-t border-border bg-background px-3 py-2.5"
        >
          <label htmlFor={replyInputId} className="sr-only">
            {t('replyLabel')}
          </label>
          <div className="flex items-center gap-1.5">
            <Input
              id={replyInputId}
              value={replyText}
              onChange={(event) => setReplyText(event.target.value)}
              onKeyDown={handleReplyKeyDown}
              disabled={replyBusy}
              maxLength={4000}
              placeholder={
                useVyChatReply
                  ? t('replyPlaceholder', { name: gmName })
                  : t('replyPlaceholderAiOff')
              }
              data-testid="vy-activity-reply-input"
              className={cn('h-9 flex-1 text-xs', PHONE_TARGET)}
            />
            <Button
              type="submit"
              size="sm"
              disabled={replyBusy || replyText.trim().length === 0}
              data-testid="vy-activity-reply-submit"
              className={cn('h-9 shrink-0 px-3 text-xs', PHONE_TARGET)}
            >
              {replyBusy ? t('replySending') : t('replySend')}
            </Button>
          </div>
          <p className="text-xs leading-tight text-muted-foreground">
            {useVyChatReply ? t('replyHintAi', { name: gmName }) : t('replyHintComment')}
          </p>
          {replyError ? (
            <div data-testid="vy-activity-reply-error">
              <ErrorText>{replyError}</ErrorText>
            </div>
          ) : null}
        </form>
      ) : null}
    </aside>
  );
}
