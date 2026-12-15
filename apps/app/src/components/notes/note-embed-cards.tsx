// SPDX-License-Identifier: AGPL-3.0-only
// Live Task & Project embed cards, uniform unavailable fallback, and public-note redaction placeholder (#9090, Refs #9087).
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  NOTE_EMBED_PROJECT_PREVIEW_TASKS_MAX,
  type NoteEmbedTaskStatus,
  type NoteEmbeddedProject,
  type NoteEmbeddedTask,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { TASK_STATUSES } from '../../lib/agents.ts';
import { clientForOrg, errorMessage, orpc, queryClient } from '../../lib/api.ts';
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

export interface NoteTaskEmbedCardProps {
  slug: string;
  task: NoteEmbeddedTask;
  interactive?: boolean | undefined;
  onStatusChange?: ((taskId: string, nextStatus: NoteEmbedTaskStatus) => Promise<void> | void) | undefined;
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
  const [pendingStatus, setPendingStatus] = useState<NoteEmbedTaskStatus | null>(null);
  const [mutationError, setMutationError] = useState<unknown>(null);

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
    onSuccess: async () => {
      if (onStatusChange) return;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.notes.resolveEmbeds.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.tasks.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.projects.key() }),
        queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX }),
        queryClient.invalidateQueries({ queryKey: PROJECT_CYCLE_SUMMARY_QUERY_PREFIX }),
      ]);
    },
  });

  const effectiveStatus = pendingStatus ?? task.status;
  const isDone = effectiveStatus === 'done';
  const isCrossedOut = effectiveStatus === 'done' || effectiveStatus === 'cancelled';
  const canEdit = interactive && task.canEditStatus;

  const handleStatusChange = async (nextStatus: NoteEmbedTaskStatus) => {
    if (!canEdit || statusMutation.isPending || nextStatus === effectiveStatus) return;
    setMutationError(null);
    setPendingStatus(nextStatus);
    try {
      await statusMutation.mutateAsync(nextStatus);
    } catch (err) {
      setMutationError(err);
      toast(errorMessage(err), 'error');
    } finally {
      setPendingStatus(null);
    }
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
              disabled={statusMutation.isPending}
              aria-pressed={isDone}
              aria-label={
                isDone
                  ? t('reopenTaskAria', { title: task.title })
                  : t('completeTaskAria', { title: task.title })
              }
              onClick={() => void handleStatusChange(isDone ? 'todo' : 'done')}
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
            <NativeSelect
              size="sm"
              disabled={statusMutation.isPending}
              value={effectiveStatus}
              aria-label={t('changeStatusAria', { title: task.title })}
              onChange={(e) => void handleStatusChange(e.target.value as NoteEmbedTaskStatus)}
              data-testid={`note-embed-task-status-select-${task.id}`}
              className="text-xs"
            >
              {TASK_STATUSES.map((status) => (
                <NativeSelectOption key={status} value={status}>
                  {tTasks(`status.${status}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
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

      {mutationError !== null && <ErrorText>{errorMessage(mutationError)}</ErrorText>}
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
