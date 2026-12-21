// SPDX-License-Identifier: AGPL-3.0-only
// Wave 19A Slice 4 (#8704, Refs #8697):
// Standalone @Vy Client Feedback & Revision Digest card for the Client Portal panel.
// Displays AI vs deterministic AI-off provenance badge, verdict summary chips, grouped revision cards,
// human-confirmed draft reply prefill (never auto-sends), and human-confirmed revision task creation (never auto-creates).
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_PORTAL_FEEDBACK_DIGEST_SUMMARY_MAX,
  PROJECT_PORTAL_FEEDBACK_TASK_TITLE_MAX,
  type ProjectPortalFeedbackDigestItem,
  type ProjectPortalFeedbackDigestResult,
  type ProjectPortalFeedbackVerdict,
  type ProjectTaskCard,
} from '@ludy/kernel-contract';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { useLocaleSetting } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import {
  capturePortalOrgEpochContext,
  invalidateProjectPortalQueries,
  isSamePortalOrgEpochContext,
  type PortalOrgEpochContext,
} from '../../lib/project-portal-admin.ts';
import { toast } from '../../lib/toast.ts';
import { refreshProjectQueries } from '../project-task-dialog.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export interface ProjectPortalFeedbackDigestCardProps {
  projectId: string;
  portalLinkId: string;
  slug?: string | undefined;
  canWrite: boolean;
  canReply: boolean;
  isArchived?: boolean | undefined;
  hasFeedback: boolean;
  tasks: readonly ProjectTaskCard[];
  onUseDraftReply: (feedbackId: string, draftReply: string) => boolean | void;
  onOpenTask?: ((taskId: string) => void) | undefined;
}

function digestVerdictVariant(verdict: ProjectPortalFeedbackVerdict): 'success' | 'warning' | 'outline' {
  if (verdict === 'approved') return 'success';
  if (verdict === 'changes_requested') return 'warning';
  return 'outline';
}

export function ProjectPortalFeedbackDigestCard({
  projectId,
  portalLinkId,
  slug,
  canWrite,
  canReply,
  isArchived = false,
  hasFeedback,
  tasks,
  onUseDraftReply,
  onOpenTask,
}: ProjectPortalFeedbackDigestCardProps) {
  const t = useTranslations('projects.portal.admin');
  const tPublic = useTranslations('projects.portal.public');
  const tc = useTranslations('common');
  const { locale } = useLocaleSetting();
  const queryClient = useQueryClient();

  const selectionKey = `${projectId}:${portalLinkId}`;
  const activeSelectionRef = useRef(selectionKey);
  activeSelectionRef.current = selectionKey;
  const digestRequestSeqRef = useRef(0);
  const pendingIdempotencyRef = useRef<{
    feedbackId: string;
    key: string;
    lastSubmittedTitle: string | null;
  } | null>(null);

  const [result, setResult] = useState<ProjectPortalFeedbackDigestResult | null>(null);
  const [pendingDigestSeq, setPendingDigestSeq] = useState<number | null>(null);
  const [digestError, setDigestError] = useState<unknown>(null);
  const [createTaskError, setCreateTaskError] = useState<unknown>(null);
  const [confirmingFeedbackId, setConfirmingFeedbackId] = useState<string | null>(null);
  const [draftTaskTitle, setDraftTaskTitle] = useState('');
  const [createdTaskIds, setCreatedTaskIds] = useState<Record<string, string>>({});
  const [creatingFeedbackId, setCreatingFeedbackId] = useState<string | null>(null);

  const taskById = useMemo(() => {
    const map = new Map<string, ProjectTaskCard>();
    for (const task of tasks) {
      map.set(task.id, task);
    }
    return map;
  }, [tasks]);

  const digestMutation = useMutation({
    mutationFn: (vars: {
      projectId: string;
      portalLinkId: string;
      locale: 'vi' | 'en';
      reqSeq: number;
      reqSelectionKey: string;
      orgEpochCtx: PortalOrgEpochContext;
    }) =>
      orpc.projects.portal.feedback.digest.call({
        projectId: vars.projectId,
        portalLinkId: vars.portalLinkId,
        locale: vars.locale,
      }),
    onSuccess: (data, vars) => {
      if (
        vars.reqSeq !== digestRequestSeqRef.current ||
        activeSelectionRef.current !== vars.reqSelectionKey ||
        !isSamePortalOrgEpochContext(queryClient, vars.orgEpochCtx) ||
        data?.projectId !== vars.projectId ||
        data?.portalLinkId !== vars.portalLinkId
      ) {
        return;
      }
      setResult(data);
      setDigestError(null);
      setCreateTaskError(null);
      setConfirmingFeedbackId(null);
      setDraftTaskTitle('');
      pendingIdempotencyRef.current = null;
    },
    onError: (err, vars) => {
      if (
        vars.reqSeq !== digestRequestSeqRef.current ||
        activeSelectionRef.current !== vars.reqSelectionKey ||
        !isSamePortalOrgEpochContext(queryClient, vars.orgEpochCtx)
      ) {
        return;
      }
      setDigestError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (vars.reqSeq === digestRequestSeqRef.current) {
        setPendingDigestSeq(null);
      }
    },
  });

  const createTaskMutation = useMutation({
    mutationFn: (vars: {
      projectId: string;
      feedbackId: string;
      title: string;
      digestSummary?: string | undefined;
      idempotencyKey: string;
      reqSelectionKey: string;
      orgEpochCtx: PortalOrgEpochContext;
    }) =>
      orpc.projects.portal.feedback.convertToTask.call({
        projectId: vars.projectId,
        feedbackId: vars.feedbackId,
        title: vars.title,
        fromDigest: true,
        ...(vars.digestSummary ? { digestSummary: vars.digestSummary } : {}),
        idempotencyKey: vars.idempotencyKey,
      }),
    onSuccess: async (res, vars) => {
      if (
        activeSelectionRef.current !== vars.reqSelectionKey ||
        !isSamePortalOrgEpochContext(queryClient, vars.orgEpochCtx)
      ) {
        return;
      }
      pendingIdempotencyRef.current = null;
      setCreateTaskError(null);
      setCreatedTaskIds((prev) => ({ ...prev, [vars.feedbackId]: res.taskId }));
      setConfirmingFeedbackId(null);
      setDraftTaskTitle('');
      toast(t('feedbackDigestTaskCreatedToast'), 'success');
      invalidateProjectPortalQueries(
        queryClient,
        [
          orpc.projects.board.key(),
          orpc.projects.portal.linkList.queryOptions({ input: { projectId: vars.projectId } }).queryKey,
        ],
        vars.orgEpochCtx,
      );
      await refreshProjectQueries();
    },
    onError: (err, vars) => {
      if (
        activeSelectionRef.current !== vars.reqSelectionKey ||
        !isSamePortalOrgEpochContext(queryClient, vars.orgEpochCtx)
      ) {
        return;
      }
      setCreateTaskError(err);
    },
  });

  const resetDigestMutation = digestMutation.reset;
  const resetCreateTaskMutation = createTaskMutation.reset;

  useEffect(() => {
    activeSelectionRef.current = selectionKey;
    digestRequestSeqRef.current += 1;
    pendingIdempotencyRef.current = null;
    setPendingDigestSeq(null);
    setDigestError(null);
    setCreateTaskError(null);
    setResult(null);
    setConfirmingFeedbackId(null);
    setDraftTaskTitle('');
    setCreatedTaskIds({});
    setCreatingFeedbackId(null);
    resetDigestMutation();
    resetCreateTaskMutation();
    return () => {
      activeSelectionRef.current = '';
      digestRequestSeqRef.current += 1;
    };
  }, [selectionKey, resetDigestMutation, resetCreateTaskMutation]);

  const fallbackNotice = useMemo(() => {
    if (!result || result.source !== 'deterministic') return null;
    switch (result.fallbackReason) {
      case 'ai_off':
        return t('feedbackDigestFallbackAiOff');
      case 'budget_exceeded':
        return t('feedbackDigestFallbackBudget');
      case 'leak_refused':
        return t('feedbackDigestFallbackLeakRefused');
      case 'unavailable':
        return t('feedbackDigestFallbackUnavailable');
      default:
        return null;
    }
  }, [result, t]);

  const handleGenerateDigest = () => {
    const reqSeq = digestRequestSeqRef.current + 1;
    digestRequestSeqRef.current = reqSeq;
    const reqSelectionKey = selectionKey;
    const orgEpochCtx = capturePortalOrgEpochContext(queryClient);
    setPendingDigestSeq(reqSeq);
    setDigestError(null);
    digestMutation.mutate({
      projectId,
      portalLinkId,
      locale: locale === 'en' ? 'en' : 'vi',
      reqSeq,
      reqSelectionKey,
      orgEpochCtx,
    });
  };

  const handleOpenConfirm = (item: ProjectPortalFeedbackDigestItem) => {
    createTaskMutation.reset();
    setCreateTaskError(null);
    setConfirmingFeedbackId(item.sourceFeedbackId);
    setDraftTaskTitle(item.suggestedTaskTitle.slice(0, PROJECT_PORTAL_FEEDBACK_TASK_TITLE_MAX));
    pendingIdempotencyRef.current = {
      feedbackId: item.sourceFeedbackId,
      key: crypto.randomUUID(),
      lastSubmittedTitle: null,
    };
  };

  const handleConfirmCreateTask = async (item: ProjectPortalFeedbackDigestItem) => {
    const trimmed = draftTaskTitle.trim().slice(0, PROJECT_PORTAL_FEEDBACK_TASK_TITLE_MAX);
    if (!canWrite || !trimmed || creatingFeedbackId !== null) return;
    const reqSelectionKey = selectionKey;
    const orgEpochCtx = capturePortalOrgEpochContext(queryClient);

    let idempotencyKey: string;
    const pendingKey = pendingIdempotencyRef.current;
    if (
      pendingKey &&
      pendingKey.feedbackId === item.sourceFeedbackId &&
      (pendingKey.lastSubmittedTitle === null || pendingKey.lastSubmittedTitle === trimmed)
    ) {
      idempotencyKey = pendingKey.key;
      pendingKey.lastSubmittedTitle = trimmed;
    } else {
      idempotencyKey = crypto.randomUUID();
      pendingIdempotencyRef.current = {
        feedbackId: item.sourceFeedbackId,
        key: idempotencyKey,
        lastSubmittedTitle: trimmed,
      };
    }

    const digestSummary = item.issueSummary.trim().slice(0, PROJECT_PORTAL_FEEDBACK_DIGEST_SUMMARY_MAX);
    setCreateTaskError(null);
    setCreatingFeedbackId(item.sourceFeedbackId);
    try {
      await createTaskMutation.mutateAsync({
        projectId,
        feedbackId: item.sourceFeedbackId,
        title: trimmed,
        ...(digestSummary ? { digestSummary } : {}),
        idempotencyKey,
        reqSelectionKey,
        orgEpochCtx,
      });
    } catch {
      // Error surfaced via createTaskError below; keep pendingIdempotencyRef so immediate retry reuses the same key.
    } finally {
      if (activeSelectionRef.current === reqSelectionKey) {
        setCreatingFeedbackId(null);
      }
    }
  };

  const renderTaskChip = (taskId: string, sourceFeedbackId: string) => {
    const task = taskById.get(taskId);
    const label = task
      ? task.taskKey
        ? `${task.taskKey} · ${task.title}`
        : task.title
      : t('feedbackDigestCreatedTaskChip');
    if (onOpenTask) {
      return (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onOpenTask(taskId)}
          data-testid={`portal-feedback-digest-created-task-${sourceFeedbackId}`}
          className="min-h-11 max-w-full gap-1.5 rounded-full border-primary/35 bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15 md:min-h-8"
        >
          <ProjectIcon name="checklist" className="size-3 shrink-0" />
          <span className="truncate">{label}</span>
        </Button>
      );
    }
    if (slug) {
      return (
        <Link
          to="/$slug/tasks/$id"
          params={{ slug, id: taskId }}
          data-testid={`portal-feedback-digest-created-task-${sourceFeedbackId}`}
          className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
        >
          <ProjectIcon name="checklist" className="size-3 shrink-0" />
          <span className="truncate">{label}</span>
        </Link>
      );
    }
    return (
      <Badge
        variant="secondary"
        data-testid={`portal-feedback-digest-created-task-${sourceFeedbackId}`}
        className="max-w-full gap-1 text-xs"
      >
        <ProjectIcon name="checklist" className="size-3 shrink-0" />
        <span className="truncate">{label}</span>
      </Badge>
    );
  };

  const isDigestPending = pendingDigestSeq !== null && pendingDigestSeq === digestRequestSeqRef.current;
  const activeError = digestError ?? createTaskError;

  return (
    <section
      aria-label={t('feedbackDigestRegionLabel')}
      data-testid="portal-feedback-digest-card"
      className="space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          loading={isDigestPending}
          disabled={isArchived || (!hasFeedback && !result)}
          onClick={handleGenerateDigest}
          data-testid="portal-feedback-digest-trigger"
          className="min-h-11 max-w-full gap-1.5 text-xs md:min-h-8"
        >
          <ProjectIcon name="sparkles" className="size-3.5 shrink-0 text-primary" />
          <span className="truncate">
            {isDigestPending ? t('feedbackDigestLoading') : t('feedbackDigestButton')}
          </span>
        </Button>

        {result && (
          <div className="flex flex-wrap items-center gap-1.5" data-testid="portal-feedback-digest-stats">
            <span
              className="text-xs text-muted-foreground"
              data-testid="portal-feedback-digest-scope-hint"
            >
              {t('feedbackDigestStatsScopeHint')}
            </span>
            <Badge
              variant={result.counts.changesRequested > 0 ? 'warning' : 'outline'}
              className="text-xs tabular-nums"
            >
              {t('feedbackDigestStatChanges', { count: String(result.counts.changesRequested) })}
            </Badge>
            <Badge
              variant={result.counts.approved > 0 ? 'success' : 'outline'}
              className="text-xs tabular-nums"
            >
              {t('feedbackDigestStatApproved', { count: String(result.counts.approved) })}
            </Badge>
            <Badge variant="outline" className="text-xs tabular-nums">
              {t('feedbackDigestStatComment', { count: String(result.counts.comment) })}
            </Badge>
            <Badge
              variant={result.counts.unreplied > 0 ? 'secondary' : 'outline'}
              className="text-xs tabular-nums"
            >
              {t('feedbackDigestStatUnreplied', { count: String(result.counts.unreplied) })}
            </Badge>
          </div>
        )}
      </div>

      {activeError ? <ErrorText>{errorMessage(activeError)}</ErrorText> : null}

      {result && (
        <ProposalSurface
          as="div"
          proposed={result.source === 'ai'}
          data-testid="portal-feedback-digest-panel"
          className="space-y-3"
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('feedbackDigestTitle')}
            titleAs="h3"
            badgeLabel={
              result.source === 'ai'
                ? t('feedbackDigestBadgeAi')
                : t('feedbackDigestBadgeDeterministic')
            }
            badgeVariant={result.source === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId="portal-feedback-digest-source-badge"
            source={fallbackNotice}
            sourceTestId="portal-feedback-digest-fallback-notice"
            aside={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setResult(null);
                  setConfirmingFeedbackId(null);
                }}
                data-testid="portal-feedback-digest-dismiss"
                className="min-h-11 px-2 text-xs md:min-h-7"
              >
                {t('feedbackDigestClose')}
              </Button>
            }
          />

          <p
            className="break-words text-sm leading-relaxed text-foreground"
            data-testid="portal-feedback-digest-summary"
          >
            {result.summary}
          </p>

          {result.items.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="portal-feedback-digest-empty">
              {t('feedbackDigestEmpty')}
            </p>
          ) : (
            <ul className="space-y-2.5" data-testid="portal-feedback-digest-list">
              {result.items.map((item) => {
                const createdTaskId = createdTaskIds[item.sourceFeedbackId] ?? null;
                const isConfirming = confirmingFeedbackId === item.sourceFeedbackId;
                const isCreating = creatingFeedbackId === item.sourceFeedbackId;
                const confirmInputId = `portal-feedback-digest-title-${item.sourceFeedbackId}`;

                return (
                  <li
                    key={item.sourceFeedbackId}
                    data-testid={`portal-feedback-digest-item-${item.sourceFeedbackId}`}
                    className="space-y-2 rounded-lg border border-border bg-card p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-foreground">{item.authorName}</span>
                        <Badge
                          variant={digestVerdictVariant(item.verdict)}
                          data-testid={`portal-feedback-digest-verdict-${item.sourceFeedbackId}`}
                          className="text-xs"
                        >
                          {tPublic(`feedbackVerdicts.${item.verdict}`)}
                        </Badge>
                        {item.taskTitle && (
                          <span className="truncate text-xs text-muted-foreground">
                            {t('feedbackTargetTask', { title: item.taskTitle })}
                          </span>
                        )}
                      </div>
                    </div>

                    <p className="break-words text-sm text-foreground">{item.issueSummary}</p>

                    <div className="rounded-md border border-border bg-muted/20 p-2.5">
                      <p className="text-xs font-medium text-muted-foreground">
                        {t('feedbackDigestDraftReplyLabel')}
                      </p>
                      <p
                        className="mt-1 break-words text-xs text-foreground"
                        data-testid={`portal-feedback-digest-draft-reply-${item.sourceFeedbackId}`}
                      >
                        {item.draftReply}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {canReply && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            const applied = onUseDraftReply(item.sourceFeedbackId, item.draftReply);
                            if (applied !== false) {
                              toast(t('feedbackDigestReplyPrefilledToast'), 'success');
                            }
                          }}
                          data-testid={`portal-feedback-digest-use-reply-${item.sourceFeedbackId}`}
                          className="min-h-11 max-w-full gap-1 text-xs md:min-h-8"
                        >
                          <span className="truncate">{t('feedbackDigestUseDraftReply')}</span>
                        </Button>
                      )}

                      {createdTaskId ? (
                        renderTaskChip(createdTaskId, item.sourceFeedbackId)
                      ) : canWrite && !isConfirming ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={creatingFeedbackId !== null}
                          onClick={() => handleOpenConfirm(item)}
                          data-testid={`portal-feedback-digest-create-task-${item.sourceFeedbackId}`}
                          className="min-h-11 max-w-full gap-1 text-xs md:min-h-8"
                        >
                          <ProjectIcon name="plus" className="size-3 shrink-0" />
                          <span className="truncate">{t('feedbackDigestCreateTask')}</span>
                        </Button>
                      ) : null}
                    </div>

                    {!createdTaskId && canWrite && isConfirming && (
                      <form
                        data-testid={`portal-feedback-digest-confirm-form-${item.sourceFeedbackId}`}
                        className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleConfirmCreateTask(item);
                        }}
                      >
                        <p className="text-xs text-muted-foreground">{t('feedbackDigestConfirmHint')}</p>
                        <div className="space-y-1">
                          <Label htmlFor={confirmInputId} className="text-xs font-medium text-foreground">
                            {t('feedbackDigestConfirmTitleLabel')}
                          </Label>
                          <Input
                            id={confirmInputId}
                            type="text"
                            maxLength={PROJECT_PORTAL_FEEDBACK_TASK_TITLE_MAX}
                            value={draftTaskTitle}
                            disabled={isCreating}
                            onChange={(e) => setDraftTaskTitle(e.target.value)}
                            data-testid={`portal-feedback-digest-confirm-title-${item.sourceFeedbackId}`}
                            className="min-h-11 text-sm md:min-h-8"
                          />
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="submit"
                            size="sm"
                            loading={isCreating}
                            disabled={!draftTaskTitle.trim() || creatingFeedbackId !== null}
                            data-testid={`portal-feedback-digest-confirm-submit-${item.sourceFeedbackId}`}
                            className="min-h-11 text-xs md:min-h-8"
                          >
                            {t('feedbackDigestConfirmSubmit')}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isCreating}
                            onClick={() => {
                              pendingIdempotencyRef.current = null;
                              setCreateTaskError(null);
                              setConfirmingFeedbackId(null);
                              setDraftTaskTitle('');
                            }}
                            data-testid={`portal-feedback-digest-confirm-cancel-${item.sourceFeedbackId}`}
                            className="min-h-11 text-xs md:min-h-8"
                          >
                            {tc('cancel')}
                          </Button>
                        </div>
                      </form>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </ProposalSurface>
      )}
    </section>
  );
}
