// SPDX-License-Identifier: AGPL-3.0-only
// Live Task & Project embed cards, uniform unavailable fallback, and public-note redaction placeholder (#9090, Refs #9087).
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  NOTE_EMBED_PROJECT_PREVIEW_TASKS_MAX,
  type NoteEmbedTaskStatus,
  type NoteEmbeddedProject,
  type NoteEmbeddedTask,
  type NoteEmbedsResolveOutput,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { TASK_STATUSES } from '../../lib/agents.ts';
import { clientForOrg, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import {
  findQueryCacheEntry,
  isSameOrgContext,
  isSameQueryCacheEntry,
  wasObservedCacheCleared,
  type ObservedQueryEntry,
} from '../../lib/notes-cache-guard.ts';
import {
  PRIORITY_BADGE_VARIANT,
  PRIORITY_ICON_NAME,
  PROJECT_CYCLE_SUMMARY_QUERY_PREFIX,
  PROJECT_WEEKLY_STATUS_QUERY_PREFIX,
  isTaskOverdue,
  projectHealthVariant,
  projectStatusVariant,
  taskStatusVariant,
} from '../../lib/projects.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

function formatIsoDateLabel(raw: string, formatDate: (iso: string) => string): string {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return formatDate(`${trimmed}T00:00:00Z`);
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return trimmed;
  return formatDate(trimmed);
}

export function applyOptimisticEmbedTaskStatus(
  current: NoteEmbedsResolveOutput | undefined,
  taskId: string,
  prevStatus: NoteEmbedTaskStatus,
  nextStatus: NoteEmbedTaskStatus,
): NoteEmbedsResolveOutput | undefined {
  if (!current) return current;
  const targetIdLower = taskId.toLowerCase();
  let changed = false;

  const nextTasks: Record<string, NoteEmbeddedTask | null> = { ...current.tasks };
  let resolvedProjectId: string | null = null;
  let baselineStatus: NoteEmbedTaskStatus | null = null;

  for (const [key, entry] of Object.entries(current.tasks)) {
    if (!entry) continue;
    if (key.toLowerCase() === targetIdLower || entry.id.toLowerCase() === targetIdLower) {
      resolvedProjectId = entry.projectId;
      baselineStatus = entry.status;
      if (entry.status !== nextStatus) {
        nextTasks[key] = { ...entry, status: nextStatus };
        changed = true;
      }
    }
  }

  if (baselineStatus === null) {
    for (const proj of Object.values(current.projects)) {
      const preview = proj?.previewTasks.find((item) => item.id.toLowerCase() === targetIdLower);
      if (preview) {
        baselineStatus = preview.status;
        break;
      }
    }
  }

  const effectiveBaseline = baselineStatus ?? prevStatus;
  if (effectiveBaseline === nextStatus) {
    return current;
  }

  const wasOpen = effectiveBaseline !== 'done' && effectiveBaseline !== 'cancelled';
  const isOpen = nextStatus !== 'done' && nextStatus !== 'cancelled';
  const wasDone = effectiveBaseline === 'done';
  const isDone = nextStatus === 'done';
  const openDelta = (isOpen ? 1 : 0) - (wasOpen ? 1 : 0);
  const doneDelta = (isDone ? 1 : 0) - (wasDone ? 1 : 0);

  const nextProjects: Record<string, NoteEmbeddedProject | null> = { ...current.projects };
  for (const [key, proj] of Object.entries(current.projects)) {
    if (!proj) continue;
    const hasPreviewMatch = proj.previewTasks.some((item) => item.id.toLowerCase() === targetIdLower);
    const belongsToProject = resolvedProjectId !== null && proj.id.toLowerCase() === resolvedProjectId.toLowerCase();
    if (!hasPreviewMatch && !belongsToProject) continue;

    const updatedPreviewTasks = hasPreviewMatch
      ? proj.previewTasks.map((item) =>
          item.id.toLowerCase() === targetIdLower ? { ...item, status: nextStatus } : item,
        )
      : proj.previewTasks;
    const openTaskCount = Math.max(0, proj.openTaskCount + openDelta);
    const doneTaskCount = Math.max(0, proj.doneTaskCount + doneDelta);
    nextProjects[key] = {
      ...proj,
      openTaskCount,
      doneTaskCount,
      totalTaskCount: openTaskCount + doneTaskCount,
      previewTasks: updatedPreviewTasks,
    };
    changed = true;
  }

  return changed ? { tasks: nextTasks, projects: nextProjects } : current;
}

export interface NoteTaskEmbedCardProps {
  slug: string;
  task: NoteEmbeddedTask;
  interactive?: boolean | undefined;
  onStatusChange?: ((taskId: string, nextStatus: NoteEmbedTaskStatus) => Promise<void> | void) | undefined;
}

interface EmbedStatusState {
  originOrg: string;
  taskId: string;
  status: NoteEmbedTaskStatus;
}

interface EmbedErrorState {
  originOrg: string;
  taskId: string;
  error: unknown;
}

interface EmbedStatusMutationContext {
  originOrg: string;
  taskId: string;
  previousStatus: NoteEmbedTaskStatus;
  attemptedStatus: NoteEmbedTaskStatus;
  touchedEntries: ObservedQueryEntry[];
  observedEntries: ObservedQueryEntry[];
  abortedOrgSwitch: boolean;
}

export function NoteTaskEmbedCard({
  slug,
  task,
  interactive = true,
  onStatusChange,
}: NoteTaskEmbedCardProps) {
  const t = useTranslations('notes.embeds');
  const tTasks = useTranslations('tasks');
  const tProjects = useTranslations('projects');
  const f = useFormat();
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const [statusPopoverOpen, setStatusPopoverOpen] = useState(false);
  const [pendingStatus, setPendingStatus] = useState<EmbedStatusState | null>(null);
  const [mutationError, setMutationError] = useState<EmbedErrorState | null>(null);

  const invalidateRelatedEmbedQueries = (originOrg: string, observedEntries: readonly ObservedQueryEntry[]) => {
    if (!isSameOrgContext(originOrg, activeSlugRef) || wasObservedCacheCleared(queryClient, observedEntries)) {
      return Promise.resolve();
    }
    return Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.notes.resolveEmbeds.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.tasks.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.projects.key() }),
      queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX }),
      queryClient.invalidateQueries({ queryKey: PROJECT_CYCLE_SUMMARY_QUERY_PREFIX }),
    ]);
  };

  const statusMutation = useMutation({
    mutationFn: async (nextStatus: NoteEmbedTaskStatus) => {
      if (onStatusChange) {
        await onStatusChange(task.id, nextStatus);
        return;
      }
      const { setStatus: setTaskStatus } = clientForOrg(slug).tasks;
      await setTaskStatus({
        id: task.id,
        status: nextStatus,
        idempotencyKey: crypto.randomUUID(),
      });
    },
    onMutate: async (nextStatus): Promise<EmbedStatusMutationContext> => {
      const originOrg = slug;
      const targetTaskId = task.id;
      const previousStatus = task.status;
      if (!isSameOrgContext(originOrg, activeSlugRef)) {
        return {
          originOrg,
          taskId: targetTaskId,
          previousStatus,
          attemptedStatus: nextStatus,
          touchedEntries: [],
          observedEntries: [],
          abortedOrgSwitch: true,
        };
      }
      setMutationError(null);
      setPendingStatus({ originOrg, taskId: targetTaskId, status: nextStatus });
      const touchedEntries: ObservedQueryEntry[] = [];
      const observedEntries: ObservedQueryEntry[] = [];
      if (!onStatusChange) {
        const embedsKey = orpc.notes.resolveEmbeds.key();
        await queryClient.cancelQueries({ queryKey: embedsKey });
        if (!isSameOrgContext(originOrg, activeSlugRef)) {
          setPendingStatus((prev) =>
            prev && prev.originOrg === originOrg && prev.taskId === targetTaskId ? null : prev,
          );
          return {
            originOrg,
            taskId: targetTaskId,
            previousStatus,
            attemptedStatus: nextStatus,
            touchedEntries,
            observedEntries,
            abortedOrgSwitch: true,
          };
        }
        for (const [key, old] of queryClient.getQueriesData<NoteEmbedsResolveOutput>({ queryKey: embedsKey })) {
          if (!old) continue;
          const entry = findQueryCacheEntry(queryClient, key);
          if (entry) observedEntries.push({ key, entry });
          const nextData = applyOptimisticEmbedTaskStatus(old, targetTaskId, previousStatus, nextStatus);
          if (nextData === old) continue;
          touchedEntries.push({ key, entry });
          queryClient.setQueryData<NoteEmbedsResolveOutput>(key, (current) =>
            current === undefined
              ? undefined
              : applyOptimisticEmbedTaskStatus(current, targetTaskId, previousStatus, nextStatus),
          );
        }
      }
      return {
        originOrg,
        taskId: targetTaskId,
        previousStatus,
        attemptedStatus: nextStatus,
        touchedEntries,
        observedEntries,
        abortedOrgSwitch: false,
      };
    },
    onError: (err, _nextStatus, context) => {
      const originOrg = context?.originOrg ?? slug;
      const targetTaskId = context?.taskId ?? task.id;
      setPendingStatus((prev) =>
        prev && prev.originOrg === originOrg && prev.taskId === targetTaskId ? null : prev,
      );
      if (!context || context.abortedOrgSwitch || !isSameOrgContext(originOrg, activeSlugRef)) {
        return;
      }
      if (wasObservedCacheCleared(queryClient, context.observedEntries)) {
        return;
      }
      if (!onStatusChange) {
        for (const { key, entry } of context.touchedEntries) {
          if (!isSameQueryCacheEntry(queryClient, key, entry)) continue;
          queryClient.setQueryData<NoteEmbedsResolveOutput>(key, (old) =>
            old === undefined
              ? undefined
              : applyOptimisticEmbedTaskStatus(
                  old,
                  targetTaskId,
                  context.attemptedStatus,
                  context.previousStatus,
                ),
          );
        }
        void invalidateRelatedEmbedQueries(originOrg, context.observedEntries);
      }
      setMutationError({ originOrg, taskId: targetTaskId, error: err });
      toast(errorMessage(err), 'error');
    },
    onSuccess: async (_data, _nextStatus, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!context || context.abortedOrgSwitch || !isSameOrgContext(originOrg, activeSlugRef)) {
        return;
      }
      if (wasObservedCacheCleared(queryClient, context.observedEntries)) {
        return;
      }
      if (onStatusChange) return;
      await invalidateRelatedEmbedQueries(originOrg, context.observedEntries);
    },
    onSettled: (_data, _err, _nextStatus, context) => {
      const originOrg = context?.originOrg ?? slug;
      const targetTaskId = context?.taskId ?? task.id;
      setPendingStatus((prev) =>
        prev && prev.originOrg === originOrg && prev.taskId === targetTaskId ? null : prev,
      );
    },
  });

  const isPendingThisCard =
    statusMutation.isPending && pendingStatus?.originOrg === slug && pendingStatus?.taskId === task.id;
  const effectiveStatus =
    pendingStatus && pendingStatus.originOrg === slug && pendingStatus.taskId === task.id
      ? pendingStatus.status
      : task.status;
  const visibleMutationError =
    mutationError && mutationError.originOrg === slug && mutationError.taskId === task.id
      ? mutationError.error
      : null;
  const isDone = effectiveStatus === 'done';
  const isCrossedOut = effectiveStatus === 'done' || effectiveStatus === 'cancelled';
  const canEdit = interactive && task.canEditStatus;

  const handleStatusChange = (nextStatus: NoteEmbedTaskStatus) => {
    if (!canEdit || isPendingThisCard || nextStatus === effectiveStatus) return;
    statusMutation.mutate(nextStatus);
  };

  const hasMeta =
    task.priority !== null ||
    Boolean(task.assigneeName?.trim()) ||
    task.due !== null ||
    Boolean(task.projectId && task.projectName);

  return (
    <div
      data-testid={`note-embed-task-${task.id}`}
      className="space-y-2 rounded-lg border border-border bg-card p-3.5 text-sm text-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          {canEdit && (
            <button
              type="button"
              disabled={isPendingThisCard}
              aria-pressed={isDone}
              aria-label={
                isDone
                  ? t('reopenTaskAria', { title: task.title })
                  : t('completeTaskAria', { title: task.title })
              }
              onClick={() => handleStatusChange(isDone ? 'todo' : 'done')}
              data-testid={`note-embed-task-toggle-${task.id}`}
              className="inline-flex shrink-0 items-center justify-center rounded-md p-0.5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 max-md:min-h-11 max-md:min-w-11"
            >
              <span
                aria-hidden="true"
                className={cn(
                  'inline-flex size-5 items-center justify-center rounded-full border transition-colors',
                  isDone
                    ? 'border-success/50 bg-success/10 text-success'
                    : 'border-border text-muted-foreground hover:border-primary',
                )}
              >
                {isDone && <ProjectIcon name="check" className="size-3.5" />}
              </span>
            </button>
          )}
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {task.taskKey && (
              <Badge variant="outline" className="shrink-0 font-mono text-xs" data-testid="note-embed-task-key">
                {task.taskKey}
              </Badge>
            )}
            {interactive ? (
              <Link
                to="/$slug/tasks/$id"
                params={{ slug, id: task.id }}
                data-testid="note-embed-task-title"
                className={cn(
                  'inline-flex min-w-0 items-center font-medium break-words hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11',
                  isCrossedOut ? 'text-muted-foreground line-through' : 'text-foreground',
                )}
              >
                {task.title}
              </Link>
            ) : (
              <span
                data-testid="note-embed-task-title"
                className={cn(
                  'min-w-0 font-medium break-words',
                  isCrossedOut ? 'text-muted-foreground line-through' : 'text-foreground',
                )}
              >
                {task.title}
              </span>
            )}
          </div>
        </div>

        <div className="shrink-0">
          {canEdit ? (
            <Popover open={statusPopoverOpen} onOpenChange={setStatusPopoverOpen}>
              <PopoverTrigger
                disabled={isPendingThisCard}
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isPendingThisCard}
                    aria-label={`${tTasks(`status.${effectiveStatus}`)}, ${t('changeStatusAria', { title: task.title })}`}
                    data-testid={`note-embed-task-status-select-${task.id}`}
                    data-status={effectiveStatus}
                    className="h-7 gap-1.5 px-2.5 text-xs max-md:min-h-11"
                  />
                }
              >
                <Badge variant={taskStatusVariant(effectiveStatus)} className="pointer-events-none px-1.5 py-0 text-xs">
                  {tTasks(`status.${effectiveStatus}`)}
                </Badge>
                <ProjectIcon name="arrowDown" className="size-3.5 text-muted-foreground" />
              </PopoverTrigger>
              <PopoverContent
                align="end"
                aria-label={t('changeStatusAria', { title: task.title })}
                data-testid={`note-embed-task-status-popover-${task.id}`}
                className="w-48 max-w-[calc(100vw-2rem)] space-y-1 p-1.5"
              >
                {TASK_STATUSES.map((status) => {
                  const active = status === effectiveStatus;
                  return (
                    <Button
                      key={status}
                      type="button"
                      variant={active ? 'secondary' : 'ghost'}
                      size="sm"
                      aria-pressed={active}
                      data-testid={`note-embed-task-status-option-${status}`}
                      onClick={() => {
                        setStatusPopoverOpen(false);
                        handleStatusChange(status);
                      }}
                      className="w-full justify-between text-xs max-md:min-h-11"
                    >
                      <span>{tTasks(`status.${status}`)}</span>
                      {active && <ProjectIcon name="check" className="size-3.5" />}
                    </Button>
                  );
                })}
              </PopoverContent>
            </Popover>
          ) : (
            <Badge
              variant={taskStatusVariant(effectiveStatus)}
              data-testid={`note-embed-task-status-badge-${task.id}`}
            >
              {tTasks(`status.${effectiveStatus}`)}
            </Badge>
          )}
        </div>
      </div>

      {hasMeta && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
          {task.priority !== null && (
            <Badge variant={PRIORITY_BADGE_VARIANT[task.priority]} data-testid="note-embed-task-priority">
              <ProjectIcon name={PRIORITY_ICON_NAME[task.priority]} className="size-3" />
              <span>{tProjects(`softwareMeta.priorities.${task.priority}`)}</span>
            </Badge>
          )}
          {task.assigneeName?.trim() && (
            <span className="inline-flex items-center gap-1" data-testid="note-embed-task-assignee">
              <ProjectIcon name="user" className="size-3.5" />
              <span>{task.assigneeName.trim()}</span>
            </span>
          )}
          {task.due !== null && (
            <span
              className={cn(
                'inline-flex items-center gap-1 tabular-nums',
                isTaskOverdue({ due: task.due, status: effectiveStatus }) && 'font-medium text-destructive',
              )}
              data-testid="note-embed-task-due"
            >
              <ProjectIcon name="calendar" className="size-3.5" />
              <span>{t('dueOn', { date: formatIsoDateLabel(task.due, f.date) })}</span>
            </span>
          )}
          {task.projectId && task.projectName && (
            interactive ? (
              <Link
                to="/$slug/projects/$id"
                params={{ slug, id: task.projectId }}
                data-testid="note-embed-task-project-chip"
                className="inline-flex max-w-48 items-center rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
              >
                <Badge variant="outline" className="max-w-full hover:bg-muted">
                  <span className="truncate">{task.projectName}</span>
                </Badge>
              </Link>
            ) : (
              <Badge variant="outline" className="max-w-48" data-testid="note-embed-task-project-chip">
                <span className="truncate">{task.projectName}</span>
              </Badge>
            )
          )}
        </div>
      )}

      {visibleMutationError !== null && <ErrorText>{errorMessage(visibleMutationError)}</ErrorText>}
    </div>
  );
}

export interface NoteProjectEmbedCardProps {
  slug: string;
  project: NoteEmbeddedProject;
  interactive?: boolean | undefined;
}

export function NoteProjectEmbedCard({
  slug,
  project,
  interactive = true,
}: NoteProjectEmbedCardProps) {
  const t = useTranslations('notes.embeds');
  const tTasks = useTranslations('tasks');
  const tProjects = useTranslations('projects');
  const f = useFormat();
  const previewListId = useId();
  const [previewExpanded, setPreviewExpanded] = useState(false);

  const pct =
    project.totalTaskCount > 0 ? Math.round((project.doneTaskCount / project.totalTaskCount) * 100) : 0;
  const previewTasks = project.previewTasks.slice(0, NOTE_EMBED_PROJECT_PREVIEW_TASKS_MAX);

  return (
    <div
      data-testid={`note-embed-project-${project.id}`}
      className="space-y-2.5 rounded-lg border border-border bg-card p-3.5 text-sm text-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ProjectIcon name="board" className="size-4 text-muted-foreground" />
          {interactive ? (
            <Link
              to="/$slug/projects/$id"
              params={{ slug, id: project.id }}
              data-testid="note-embed-project-title"
              className="inline-flex min-w-0 items-center font-semibold text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
            >
              <span className="truncate">{project.name}</span>
            </Link>
          ) : (
            <span data-testid="note-embed-project-title" className="min-w-0 truncate font-semibold text-foreground">
              {project.name}
            </span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Badge variant={projectStatusVariant(project.status)} data-testid="note-embed-project-status">
            {tProjects(`status.${project.status}`)}
          </Badge>
          {project.healthStatus !== null && (
            <Badge variant={projectHealthVariant(project.healthStatus)} data-testid="note-embed-project-health">
              {tProjects(`portfolio.health.${project.healthStatus}`)}
            </Badge>
          )}
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
          <span>
            {tProjects('card.openTasks', { count: String(project.openTaskCount) })} ·{' '}
            {tProjects('card.doneTasks', { count: String(project.doneTaskCount) })}
          </span>
          <div className="flex flex-wrap items-center gap-2.5">
            {project.targetOn && (
              <span className="inline-flex items-center gap-1" data-testid="note-embed-project-target">
                <ProjectIcon name="calendar" className="size-3.5" />
                <span>{t('targetOn', { date: formatIsoDateLabel(project.targetOn, f.date) })}</span>
              </span>
            )}
            <span className="font-medium text-foreground" data-testid="note-embed-project-progress-text">
              {t('progressCount', {
                done: String(project.doneTaskCount),
                total: String(project.totalTaskCount),
                pct: String(pct),
              })}
            </span>
          </div>
        </div>
        <div
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={project.name}
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          data-testid="note-embed-project-progress-bar"
        >
          <div
            className={cn(
              'h-full rounded-full transition-all',
              pct === 100 && project.totalTaskCount > 0 ? 'bg-success' : 'bg-primary',
            )}
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>

      {interactive && previewTasks.length > 0 && (
        <div className="space-y-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={previewExpanded}
            aria-controls={previewListId}
            onClick={() => setPreviewExpanded((prev) => !prev)}
            data-testid={`note-embed-project-preview-toggle-${project.id}`}
            className="h-auto px-2 py-1 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11"
          >
            <ProjectIcon name={previewExpanded ? 'arrowUp' : 'arrowDown'} className="size-3.5" />
            <span>
              {previewExpanded
                ? t('hidePreviewTasks')
                : t('showPreviewTasks', { count: String(previewTasks.length) })}
            </span>
          </Button>
          {previewExpanded && (
            <ul
              id={previewListId}
              aria-label={t('previewTasksLabel')}
              data-testid={`note-embed-project-preview-list-${project.id}`}
              className="space-y-1 border-t border-border/60 pt-2"
            >
              {previewTasks.map((item) => (
                <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <Link
                    to="/$slug/tasks/$id"
                    params={{ slug, id: item.id }}
                    data-testid={`note-embed-project-preview-task-${item.id}`}
                    className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
                  >
                    <span className="truncate">{item.title}</span>
                  </Link>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {item.priority && (
                      <Badge variant={PRIORITY_BADGE_VARIANT[item.priority]}>
                        <ProjectIcon name={PRIORITY_ICON_NAME[item.priority]} className="size-3" />
                        <span>{tProjects(`softwareMeta.priorities.${item.priority}`)}</span>
                      </Badge>
                    )}
                    <Badge variant={taskStatusVariant(item.status)}>{tTasks(`status.${item.status}`)}</Badge>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

export function NoteUnavailableEmbedCard() {
  const t = useTranslations('notes.embeds');
  return (
    <div
      role="note"
      data-testid="note-embed-unavailable"
      className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-xs text-muted-foreground"
    >
      <ProjectIcon name="file" className="size-3.5 text-muted-foreground" />
      <span>{t('unavailable')}</span>
    </div>
  );
}

export function NotePublicRedactedEmbedCard() {
  const tPublic = useTranslations('publicNote');
  return (
    <div
      role="note"
      data-testid="note-embed-public-redacted"
      className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-xs text-muted-foreground"
    >
      <ProjectIcon name="file" className="size-3.5 text-muted-foreground" />
      <span>{tPublic('embeddedItemHidden')}</span>
    </div>
  );
}
