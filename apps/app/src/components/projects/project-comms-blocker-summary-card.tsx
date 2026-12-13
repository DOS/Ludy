// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18D Slice 4 (#8658, Refs #8654):
// Standalone @Vy Weekly Check-in Blocker Summary card for Project Comms.
// Displays AI vs deterministic AI-off provenance badge, check-in counts, grouped blockers,
// and an explicit human-confirmed 1-click task creation flow (never auto-creates tasks).
import { useMutation } from '@tanstack/react-query';
import {
  PROJECT_COMMS_THREAD_TITLE_MAX,
  type ProjectCommsCheckinBlockerItem,
  type ProjectCommsCheckinBlockerSummaryResult,
  type ProjectTaskCard,
} from '@ludy/kernel-contract';
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { useLocaleSetting } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { refreshProjectQueries } from '../project-task-dialog.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

const BLOCKER_WINDOW_OPTIONS = [7, 14, 30] as const;
type BlockerWindowDays = (typeof BLOCKER_WINDOW_OPTIONS)[number];

export interface ProjectCommsBlockerSummaryCardProps {
  slug: string;
  projectId: string;
  channelId: string | null;
  canWrite: boolean;
  tasks: readonly ProjectTaskCard[];
  onOpenTask?: ((taskId: string) => void) | undefined;
}

export function ProjectCommsBlockerSummaryCard({
  slug,
  projectId,
  channelId,
  canWrite,
  tasks,
  onOpenTask,
}: ProjectCommsBlockerSummaryCardProps) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const { locale } = useLocaleSetting();

  const [sinceDays, setSinceDays] = useState<BlockerWindowDays>(7);
  const [result, setResult] = useState<ProjectCommsCheckinBlockerSummaryResult | null>(null);
  const [confirmingMessageId, setConfirmingMessageId] = useState<string | null>(null);
  const [draftTaskTitle, setDraftTaskTitle] = useState('');
  const [createdTaskIds, setCreatedTaskIds] = useState<Record<string, string>>({});
  const [creatingMessageId, setCreatingMessageId] = useState<string | null>(null);

  const taskById = useMemo(() => {
    const map = new Map<string, ProjectTaskCard>();
    for (const task of tasks) {
      map.set(task.id, task);
    }
    return map;
  }, [tasks]);

  const summaryMutation = useMutation({
    mutationFn: () =>
      orpc.projects.comms.checkins.blockerSummary.call({
        projectId,
        ...(channelId ? { channelId } : {}),
        sinceDays,
        locale: locale === 'en' ? 'en' : 'vi',
      }),
    onSuccess: (data) => {
      setResult(data);
      setConfirmingMessageId(null);
      setDraftTaskTitle('');
    },
  });

  const convertMutation = useMutation({
    mutationFn: (vars: { threadId: string; messageId: string; title: string }) =>
      orpc.projects.comms.messages.convertToTask.call({
        projectId,
        threadId: vars.threadId,
        messageId: vars.messageId,
        title: vars.title,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: async (res, vars) => {
      setCreatedTaskIds((prev) => ({ ...prev, [vars.messageId]: res.taskId }));
      setConfirmingMessageId(null);
      setDraftTaskTitle('');
      toast(t('comms.blockerSummaryTaskCreatedToast'), 'success');
      await Promise.all([
        refreshProjectQueries(projectId),
        queryClient.invalidateQueries({ queryKey: orpc.projects.comms.key() }),
      ]);
    },
  });

  const fallbackNotice = useMemo(() => {
    if (!result || result.source !== 'deterministic') return null;
    switch (result.fallbackReason) {
      case 'ai_off':
        return t('comms.blockerSummaryFallbackAiOff');
      case 'budget_exceeded':
        return t('comms.blockerSummaryFallbackBudget');
      case 'leak_refused':
        return t('comms.blockerSummaryFallbackLeakRefused');
      case 'unavailable':
        return t('comms.blockerSummaryFallbackUnavailable');
      default:
        return t('comms.blockerSummaryFallbackAiOff');
    }
  }, [result, t]);

  const handleOpenConfirm = (blocker: ProjectCommsCheckinBlockerItem) => {
    convertMutation.reset();
    setConfirmingMessageId(blocker.sourceMessageId);
    setDraftTaskTitle(blocker.suggestedTaskTitle.slice(0, PROJECT_COMMS_THREAD_TITLE_MAX));
  };

  const handleConfirmCreateTask = async (blocker: ProjectCommsCheckinBlockerItem) => {
    const trimmed = draftTaskTitle.trim();
    if (!canWrite || !trimmed || creatingMessageId !== null) return;
    setCreatingMessageId(blocker.sourceMessageId);
    try {
      await convertMutation.mutateAsync({
        threadId: blocker.threadId,
        messageId: blocker.sourceMessageId,
        title: trimmed.slice(0, PROJECT_COMMS_THREAD_TITLE_MAX),
      });
    } catch {
      // Error surfaced via activeError below.
    } finally {
      setCreatingMessageId(null);
    }
  };

  const renderTaskChip = (taskId: string, sourceMessageId: string) => {
    const task = taskById.get(taskId);
    const label = task ? (task.taskKey ? `${task.taskKey} · ${task.title}` : task.title) : t('comms.linkedTaskFallback');
    if (onOpenTask) {
      return (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onOpenTask(taskId)}
          data-testid={`comms-blocker-linked-task-${sourceMessageId}`}
          className="min-h-11 max-w-full gap-1.5 rounded-full border-primary/35 bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15 md:min-h-8"
        >
          <ProjectIcon name="checklist" className="size-3 shrink-0" />
          <span className="truncate">{label}</span>
        </Button>
      );
    }
    return (
      <Link
        to="/o/$slug/tasks/$id"
        params={{ slug, id: taskId }}
        data-testid={`comms-blocker-linked-task-${sourceMessageId}`}
        className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
      >
        <ProjectIcon name="checklist" className="size-3 shrink-0" />
        <span className="truncate">{label}</span>
      </Link>
    );
  };

  const severityVariant = (severity: ProjectCommsCheckinBlockerItem['severity']) => {
    if (severity === 'blocked') return 'destructive' as const;
    if (severity === 'need_help') return 'secondary' as const;
    return 'outline' as const;
  };

  const activeError = summaryMutation.error ?? convertMutation.error;
  const windowSelectId = `comms-blocker-window-${projectId}`;

  return (
    <section
      aria-label={t('comms.blockerSummaryRegionLabel')}
      data-testid="comms-blocker-summary-card"
      className="space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Label htmlFor={windowSelectId} className="sr-only">
            {t('comms.blockerSummaryWindowLabel')}
          </Label>
          <NativeSelect
            id={windowSelectId}
            value={String(sinceDays)}
            onChange={(e) => {
              const next = Number(e.target.value);
              if (next === 7 || next === 14 || next === 30) {
                setSinceDays(next);
              }
            }}
            data-testid="comms-blocker-summary-window"
            className="min-h-11 w-auto max-w-full text-xs md:min-h-8"
          >
            {BLOCKER_WINDOW_OPTIONS.map((days) => (
              <NativeSelectOption key={days} value={String(days)}>
                {t('comms.blockerSummaryWindowDays', { days: String(days) })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={summaryMutation.isPending}
            onClick={() => summaryMutation.mutate()}
            data-testid="comms-blocker-summary-trigger"
            className="min-h-11 max-w-full gap-1.5 text-xs md:min-h-8"
          >
            <ProjectIcon name="sparkles" className="size-3.5 shrink-0 text-primary" />
            <span className="truncate">
              {summaryMutation.isPending ? t('comms.blockerSummaryLoading') : t('comms.blockerSummaryButton')}
            </span>
          </Button>
        </div>

        {result && (
          <div className="flex flex-wrap items-center gap-1.5" data-testid="comms-blocker-summary-stats">
            <Badge variant="outline" className="text-xs tabular-nums">
              {t('comms.blockerSummaryStatCheckins', { count: String(result.totalCheckins) })}
            </Badge>
            <Badge variant={result.blockedCount > 0 ? 'destructive' : 'outline'} className="text-xs tabular-nums">
              {t('comms.blockerSummaryStatBlocked', { count: String(result.blockedCount) })}
            </Badge>
            <Badge variant={result.needHelpCount > 0 ? 'secondary' : 'outline'} className="text-xs tabular-nums">
              {t('comms.blockerSummaryStatNeedHelp', { count: String(result.needHelpCount) })}
            </Badge>
          </div>
        )}
      </div>

      {activeError && <ErrorText>{errorMessage(activeError)}</ErrorText>}

      {result && (
        <ProposalSurface
          as="div"
          proposed={result.source === 'ai'}
          data-testid="comms-blocker-summary-panel"
          className="space-y-3"
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('comms.blockerSummaryTitle')}
            titleAs="h2"
            badgeLabel={
              result.source === 'ai'
                ? t('comms.blockerSummaryBadgeAi')
                : t('comms.blockerSummaryBadgeDeterministic')
            }
            badgeVariant={result.source === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId="comms-blocker-summary-source-badge"
            source={fallbackNotice}
            sourceTestId="comms-blocker-summary-fallback-notice"
            aside={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setResult(null);
                  setConfirmingMessageId(null);
                }}
                data-testid="comms-blocker-summary-dismiss"
                className="min-h-11 px-2 text-xs md:min-h-7"
              >
                {t('comms.blockerSummaryClose')}
              </Button>
            }
          />

          <p className="break-words text-sm leading-relaxed text-foreground" data-testid="comms-blocker-summary-text">
            {result.summary}
          </p>

          {result.blockers.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="comms-blocker-summary-empty">
              {t('comms.blockerSummaryEmpty')}
            </p>
          ) : (
            <ul className="space-y-2" data-testid="comms-blocker-summary-list">
              {result.blockers.map((blocker) => {
                const effectiveTaskId = createdTaskIds[blocker.sourceMessageId] ?? blocker.linkedTaskId;
                const isConfirming = confirmingMessageId === blocker.sourceMessageId;
                const isCreating = creatingMessageId === blocker.sourceMessageId;
                const confirmInputId = `comms-blocker-title-${blocker.sourceMessageId}`;

                return (
                  <li
                    key={blocker.sourceMessageId}
                    data-testid={`comms-blocker-item-${blocker.sourceMessageId}`}
                    className="space-y-2 rounded-lg border border-border bg-card p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-foreground">{blocker.authorName}</span>
                        <Badge
                          variant={severityVariant(blocker.severity)}
                          data-testid={`comms-blocker-severity-${blocker.sourceMessageId}`}
                          className="text-xs"
                        >
                          {t(`comms.blockerSummarySeverity.${blocker.severity}`)}
                        </Badge>
                      </div>

                      {effectiveTaskId ? (
                        renderTaskChip(effectiveTaskId, blocker.sourceMessageId)
                      ) : canWrite && !isConfirming ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={creatingMessageId !== null}
                          onClick={() => handleOpenConfirm(blocker)}
                          data-testid={`comms-blocker-create-task-${blocker.sourceMessageId}`}
                          className="min-h-11 max-w-full gap-1 text-xs md:min-h-8"
                        >
                          <ProjectIcon name="plus" className="size-3 shrink-0" />
                          <span className="truncate">{t('comms.blockerSummaryCreateTask')}</span>
                        </Button>
                      ) : null}
                    </div>

                    <p className="break-words text-sm text-foreground">{blocker.blockerSummary}</p>
                    <p className="break-words text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">{t('comms.blockerSummaryNextStepLabel')}: </span>
                      {blocker.suggestedNextStep}
                    </p>

                    {!effectiveTaskId && canWrite && isConfirming && (
                      <form
                        data-testid={`comms-blocker-confirm-form-${blocker.sourceMessageId}`}
                        className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleConfirmCreateTask(blocker);
                        }}
                      >
                        <p className="text-xs text-muted-foreground">{t('comms.blockerSummaryConfirmHint')}</p>
                        <div className="space-y-1">
                          <Label htmlFor={confirmInputId} className="text-xs font-medium text-foreground">
                            {t('comms.blockerSummaryConfirmTitleLabel')}
                          </Label>
                          <Input
                            id={confirmInputId}
                            type="text"
                            maxLength={PROJECT_COMMS_THREAD_TITLE_MAX}
                            value={draftTaskTitle}
                            disabled={isCreating}
                            onChange={(e) => setDraftTaskTitle(e.target.value)}
                            data-testid={`comms-blocker-confirm-title-${blocker.sourceMessageId}`}
                            className="min-h-11 text-sm md:min-h-8"
                          />
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="submit"
                            size="sm"
                            loading={isCreating}
                            disabled={!draftTaskTitle.trim() || creatingMessageId !== null}
                            data-testid={`comms-blocker-confirm-submit-${blocker.sourceMessageId}`}
                            className="min-h-11 text-xs md:min-h-8"
                          >
                            {t('comms.blockerSummaryConfirmSubmit')}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isCreating}
                            onClick={() => {
                              setConfirmingMessageId(null);
                              setDraftTaskTitle('');
                            }}
                            data-testid={`comms-blocker-confirm-cancel-${blocker.sourceMessageId}`}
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
