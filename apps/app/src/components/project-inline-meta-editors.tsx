// SPDX-License-Identifier: AGPL-3.0-only
// Inline click-to-edit metadata popovers for Board cards and List rows (Wave 16B Slice 3, #7977).
import { useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type {
  ProjectMilestone,
  ProjectSeat,
  ProjectTaskCard,
  ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { taskDueDay, taskDueFromDay } from '../lib/agents.ts';
import { errorMessage, orpc } from '../lib/api.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import {
  PRIORITY_BADGE_VARIANT,
  PRIORITY_ICON_NAME,
  PROJECT_TASK_PRIORITIES,
  isTaskOverdue,
} from '../lib/projects.ts';
import { useRootAssigneeLabel } from '../lib/root-assignee.ts';
import { toast } from '../lib/toast.ts';
import { refreshProjectQueries, seatOptionLabel } from './project-task-dialog.tsx';
import { isTaskStaleRevision, taskRevisionPrecondition } from './task-checklist.tsx';

function formatSeatDisplay(
  assigneePositionId: string | null,
  seats: readonly ProjectSeat[],
  rootLabel: string,
  unknownLabel: string,
): { label: string; isAgent: boolean } {
  if (assigneePositionId === null) return { label: rootLabel, isAgent: false };
  const seat = seats.find((s) => s.id === assigneePositionId);
  if (!seat) return { label: unknownLabel, isAgent: false };
  if (seat.holder?.type === 'agent') {
    const who = seat.holder.name?.trim();
    return { label: who ? `${seat.title} · ${who}` : seat.title, isAgent: true };
  }
  if (seat.holder?.type === 'user') {
    const who = seat.holder.displayName?.trim() || seat.holder.email?.trim();
    return { label: who ? `${seat.title} · ${who}` : seat.title, isAgent: false };
  }
  return { label: seat.title, isAgent: false };
}

export function InlinePriorityEditor({
  task,
  projectId,
  canEdit,
  hideWhenUnsetUntilHover = false,
  onPrioritySaved,
}: {
  task: ProjectTaskCard;
  projectId?: string | undefined;
  canEdit: boolean;
  hideWhenUnsetUntilHover?: boolean | undefined;
  onPrioritySaved?: ((taskId: string, priority: ProjectTaskPriority) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const [open, setOpen] = useState(false);
  const priority: ProjectTaskPriority = task.priority ?? 'none';
  const editable = canEdit && !task.checkedOut && (projectId !== undefined || onPrioritySaved !== undefined);

  const setMetadata = useMutation(
    orpc.projects.task.setMetadata.mutationOptions({
      onSuccess: () => {
        void refreshProjectQueries();
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const priorityLabel = t(`softwareMeta.priorities.${priority}`);

  if (!editable) {
    if (priority === 'none') return null;
    return (
      <Badge
        variant={PRIORITY_BADGE_VARIANT[priority]}
        className="h-5 gap-1 px-1.5 text-xs"
        aria-label={`${t('softwareMeta.priorityLabel')}: ${priorityLabel}`}
        data-testid="task-priority-badge"
      >
        <ProjectIcon name={PRIORITY_ICON_NAME[priority]} className="size-3" />
        <span>{priorityLabel}</span>
      </Badge>
    );
  }

  const handleSelect = (nextPriority: ProjectTaskPriority) => {
    setOpen(false);
    if (nextPriority === priority) return;
    if (onPrioritySaved) {
      onPrioritySaved(task.id, nextPriority);
      return;
    }
    if (!projectId) return;
    setMetadata.mutate({
      projectId,
      taskId: task.id,
      priority: nextPriority,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid="task-priority-badge"
        data-empty={priority === 'none' ? 'true' : undefined}
        aria-label={t('inlineMeta.editPriorityAria', { value: priorityLabel })}
        onClick={(e) => e.stopPropagation()}
        render={
          <button
            type="button"
            disabled={setMetadata.isPending}
            className={cn(
              'inline-flex min-h-11 items-center rounded-md transition-opacity focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 md:min-h-5',
              priority === 'none' &&
                'border border-dashed border-border/80 bg-transparent px-1.5 text-xs text-muted-foreground hover:border-foreground/30 hover:bg-muted/50 hover:text-foreground',
              hideWhenUnsetUntilHover &&
                priority === 'none' &&
                !open &&
                'md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 focus-visible:opacity-100',
            )}
          />
        }
      >
        {priority === 'none' ? (
          <span>{t('inlineMeta.addPriority')}</span>
        ) : (
          <Badge variant={PRIORITY_BADGE_VARIANT[priority]} className="h-5 gap-1 px-1.5 text-xs">
            <ProjectIcon name={PRIORITY_ICON_NAME[priority]} className="size-3" />
            <span>{priorityLabel}</span>
          </Badge>
        )}
      </PopoverTrigger>
      <PopoverContent
        data-testid="inline-priority-popover"
        aria-label={t('softwareMeta.priorityLabel')}
        align="start"
        className="w-44 p-1"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="space-y-0.5" role="group" aria-label={t('softwareMeta.priorityLabel')}>
          {PROJECT_TASK_PRIORITIES.map((level) => {
            const active = level === priority;
            return (
              <button
                key={level}
                type="button"
                aria-pressed={active}
                data-testid={`inline-priority-option-${level}`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleSelect(level);
                }}
                className={cn(
                  'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                  active ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted',
                )}
              >
                <span className="inline-flex items-center gap-1.5">
                  {level !== 'none' && (
                    <ProjectIcon name={PRIORITY_ICON_NAME[level]} className="size-3.5 shrink-0" />
                  )}
                  <span>{t(`softwareMeta.priorities.${level}`)}</span>
                </span>
                {active && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function InlineAssigneeEditor({
  task,
  seats,
  canEdit,
  variant = 'card',
  onAssigneeSaved,
}: {
  task: ProjectTaskCard;
  seats: readonly ProjectSeat[];
  canEdit: boolean;
  variant?: 'card' | 'list' | undefined;
  onAssigneeSaved?: ((taskId: string, assigneePositionId: string | null) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const rootAssignee = useRootAssigneeLabel();
  const [open, setOpen] = useState(false);

  const seat = formatSeatDisplay(task.assigneePositionId, seats, rootAssignee, tt('unknownPosition'));
  const editable = canEdit && !task.checkedOut;
  const selectableSeats = seats.filter((s) => s.status !== 'archived' || s.id === task.assigneePositionId);

  const updateTask = useMutation(
    orpc.tasks.update.mutationOptions({
      onSuccess: () => {
        void refreshProjectQueries();
      },
      onError: (err) => {
        if (isTaskStaleRevision(err)) void refreshProjectQueries();
        toast(errorMessage(err), 'error');
      },
    }),
  );

  if (!editable) {
    if (variant === 'list') {
      return (
        <span className="inline-flex items-center gap-1" data-testid="task-assignee-chip">
          {seat.isAgent ? (
            <ProjectIcon name="bot" className="size-3.5 text-primary" />
          ) : (
            <ProjectIcon name="user" className="size-3.5" />
          )}
          <span>{seat.label}</span>
        </span>
      );
    }
    return (
      <span
        data-testid="task-assignee-chip"
        className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-foreground"
      >
        {seat.isAgent ? (
          <ProjectIcon name="bot" className="size-3 text-primary" />
        ) : (
          <ProjectIcon name="user" className="size-3 text-muted-foreground" />
        )}
        <span className="truncate">{seat.label}</span>
      </span>
    );
  }

  const handleSelect = (nextSeatId: string | null) => {
    setOpen(false);
    if (nextSeatId === task.assigneePositionId) return;
    if (onAssigneeSaved) {
      onAssigneeSaved(task.id, nextSeatId);
      return;
    }
    updateTask.mutate({
      id: task.id,
      assigneePositionId: nextSeatId,
      ...taskRevisionPrecondition(task.revision),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid="task-assignee-chip"
        aria-label={t('inlineMeta.editAssigneeAria', { value: seat.label })}
        onClick={(e) => e.stopPropagation()}
        render={
          <button
            type="button"
            disabled={updateTask.isPending}
            className={cn(
              'inline-flex min-h-11 max-w-full items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 md:min-h-5',
              variant === 'list'
                ? 'bg-transparent px-1.5 text-muted-foreground hover:bg-muted hover:text-foreground'
                : 'bg-muted text-foreground hover:bg-muted/80',
            )}
          />
        }
      >
        {seat.isAgent ? (
          <ProjectIcon name="bot" className="size-3 shrink-0 text-primary" />
        ) : (
          <ProjectIcon name="user" className="size-3 shrink-0 text-muted-foreground" />
        )}
        <span className="truncate">{seat.label}</span>
      </PopoverTrigger>
      <PopoverContent
        data-testid="inline-assignee-popover"
        aria-label={t('modals.taskSeatLabel')}
        align="start"
        className="max-h-72 w-60 overflow-y-auto p-1"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="space-y-0.5" role="group" aria-label={t('modals.taskSeatLabel')}>
          <button
            type="button"
            aria-pressed={task.assigneePositionId === null}
            data-testid="inline-assignee-option-unassigned"
            onClick={(e) => {
              e.stopPropagation();
              handleSelect(null);
            }}
            className={cn(
              'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
              task.assigneePositionId === null
                ? 'bg-primary/10 font-medium text-primary'
                : 'text-foreground hover:bg-muted',
            )}
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <ProjectIcon name="user" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{rootAssignee}</span>
            </span>
            {task.assigneePositionId === null && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
          </button>
          {selectableSeats.map((item) => {
            const active = task.assigneePositionId === item.id;
            const isAgent = item.holder?.type === 'agent';
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                data-testid={`inline-assignee-option-${item.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleSelect(item.id);
                }}
                className={cn(
                  'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                  active ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted',
                )}
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <ProjectIcon
                    name={isAgent ? 'bot' : 'user'}
                    className={cn('size-3.5 shrink-0', isAgent ? 'text-primary' : 'text-muted-foreground')}
                  />
                  <span className="truncate">
                    {seatOptionLabel(item, t('modals.aiSeatSuffix'), t('modals.openSeatSuffix'))}
                  </span>
                </span>
                {active && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function InlineMilestoneEditor({
  task,
  projectId,
  milestones,
  canEdit,
  hideWhenUnsetUntilHover = false,
  onMilestoneSaved,
}: {
  task: ProjectTaskCard;
  projectId?: string | undefined;
  milestones: readonly ProjectMilestone[];
  canEdit: boolean;
  hideWhenUnsetUntilHover?: boolean | undefined;
  onMilestoneSaved?: ((taskId: string, milestoneId: string | null) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const [open, setOpen] = useState(false);

  const selectableMilestones = milestones.filter(
    (m) => m.status !== 'archived' || m.id === task.milestoneId,
  );
  const editable = canEdit && !task.checkedOut && (projectId !== undefined || onMilestoneSaved !== undefined);

  const setMetadata = useMutation(
    orpc.projects.task.setMetadata.mutationOptions({
      onSuccess: () => {
        void refreshProjectQueries();
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  if (!editable) {
    if (!task.milestoneName) return null;
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Badge
              variant="outline"
              className="h-5 max-w-36 gap-1 px-1.5 text-xs"
              data-testid="task-milestone-badge"
            />
          }
        >
          <ProjectIcon name="target" className="size-3 shrink-0" />
          <span className="truncate">{task.milestoneName}</span>
        </TooltipTrigger>
        <TooltipContent>{task.milestoneName}</TooltipContent>
      </Tooltip>
    );
  }

  if (!task.milestoneName && selectableMilestones.length === 0) return null;

  const currentLabel = task.milestoneName ?? t('softwareMeta.milestoneOptionNone');

  const handleSelect = (nextMilestoneId: string | null) => {
    setOpen(false);
    if ((task.milestoneId ?? null) === nextMilestoneId) return;
    if (onMilestoneSaved) {
      onMilestoneSaved(task.id, nextMilestoneId);
      return;
    }
    if (!projectId) return;
    setMetadata.mutate({
      projectId,
      taskId: task.id,
      milestoneId: nextMilestoneId,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid="task-milestone-badge"
        data-empty={!task.milestoneName ? 'true' : undefined}
        aria-label={t('inlineMeta.editMilestoneAria', { value: currentLabel })}
        onClick={(e) => e.stopPropagation()}
        render={
          <button
            type="button"
            disabled={setMetadata.isPending}
            className={cn(
              'inline-flex min-h-11 max-w-40 items-center rounded-md transition-opacity focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 md:min-h-5',
              !task.milestoneName &&
                'border border-dashed border-border/80 bg-transparent px-1.5 text-xs text-muted-foreground hover:border-foreground/30 hover:bg-muted/50 hover:text-foreground',
              hideWhenUnsetUntilHover &&
                !task.milestoneName &&
                !open &&
                'md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 focus-visible:opacity-100',
            )}
          />
        }
      >
        {task.milestoneName ? (
          <Badge variant="outline" className="h-5 max-w-36 gap-1 px-1.5 text-xs">
            <ProjectIcon name="target" className="size-3 shrink-0" />
            <span className="truncate">{task.milestoneName}</span>
          </Badge>
        ) : (
          <span>{t('inlineMeta.addMilestone')}</span>
        )}
      </PopoverTrigger>
      <PopoverContent
        data-testid="inline-milestone-popover"
        aria-label={t('softwareMeta.milestonesLabel')}
        align="start"
        className="max-h-72 w-56 overflow-y-auto p-1"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="space-y-0.5" role="group" aria-label={t('softwareMeta.milestonesLabel')}>
          <button
            type="button"
            aria-pressed={!task.milestoneId}
            data-testid="inline-milestone-option-none"
            onClick={(e) => {
              e.stopPropagation();
              handleSelect(null);
            }}
            className={cn(
              'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
              !task.milestoneId ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted',
            )}
          >
            <span className="truncate">{t('softwareMeta.milestoneOptionNone')}</span>
            {!task.milestoneId && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
          </button>
          {selectableMilestones.map((ms) => {
            const active = task.milestoneId === ms.id;
            return (
              <button
                key={ms.id}
                type="button"
                aria-pressed={active}
                data-testid={`inline-milestone-option-${ms.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleSelect(ms.id);
                }}
                className={cn(
                  'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                  active ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted',
                )}
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <ProjectIcon name="target" className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{ms.name}</span>
                </span>
                {active && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function InlineDueDateEditor({
  task,
  canEdit,
  variant = 'card',
  onDueSaved,
}: {
  task: ProjectTaskCard;
  canEdit: boolean;
  variant?: 'card' | 'list' | undefined;
  onDueSaved?: ((taskId: string, due: string | null) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const f = useFormat();
  const [open, setOpen] = useState(false);
  const [draftDay, setDraftDay] = useState('');
  const [initialDay, setInitialDay] = useState('');

  const overdue = isTaskOverdue(task);
  const editable = canEdit && !task.checkedOut;

  const updateTask = useMutation(
    orpc.tasks.update.mutationOptions({
      onSuccess: () => {
        void refreshProjectQueries();
      },
      onError: (err) => {
        if (isTaskStaleRevision(err)) void refreshProjectQueries();
        toast(errorMessage(err), 'error');
      },
    }),
  );

  if (!editable) {
    if (!task.due) return null;
    if (variant === 'list') {
      return (
        <span
          data-testid="task-due-badge"
          className={cn('inline-flex items-center gap-1 tabular-nums', overdue && 'font-medium text-destructive')}
        >
          <ProjectIcon name="calendar" className="size-3.5" />
          <span>{overdue ? `${t('task.overdue')} · ${f.date(task.due)}` : f.date(task.due)}</span>
        </span>
      );
    }
    return (
      <Badge
        variant={overdue ? 'destructive' : 'outline'}
        className="h-5 gap-1 px-1.5 text-xs tabular-nums"
        data-testid="task-due-badge"
      >
        <ProjectIcon name="calendar" className="size-3" />
        <span>{overdue ? `${t('task.overdue')} · ${f.date(task.due)}` : f.date(task.due)}</span>
      </Badge>
    );
  }

  const dueDisplayText = task.due
    ? overdue
      ? `${t('task.overdue')} · ${f.date(task.due)}`
      : f.date(task.due)
    : t('inlineMeta.noDue');

  const commitDue = (nextDue: string | null) => {
    setOpen(false);
    if (onDueSaved) {
      onDueSaved(task.id, nextDue);
      return;
    }
    updateTask.mutate({
      id: task.id,
      due: nextDue,
      ...taskRevisionPrecondition(task.revision),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (draftDay === initialDay) {
      setOpen(false);
      return;
    }
    commitDue(taskDueFromDay(draftDay, browserTimeZone()));
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          const day = taskDueDay(task.due, browserTimeZone());
          setDraftDay(day);
          setInitialDay(day);
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger
        data-testid="task-due-badge"
        data-empty={!task.due ? 'true' : undefined}
        aria-label={t('inlineMeta.editDueAria', { value: dueDisplayText })}
        onClick={(e) => e.stopPropagation()}
        render={
          <button
            type="button"
            disabled={updateTask.isPending}
            className={cn(
              'inline-flex min-h-11 items-center rounded-md transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 md:min-h-5',
              !task.due &&
                'border border-dashed border-border/80 bg-transparent px-1.5 text-xs text-muted-foreground hover:border-foreground/30 hover:bg-muted/50 hover:text-foreground',
              task.due &&
                variant === 'list' &&
                cn(
                  'gap-1 px-1.5 text-xs tabular-nums hover:bg-muted',
                  overdue ? 'font-medium text-destructive' : 'text-muted-foreground hover:text-foreground',
                ),
            )}
          />
        }
      >
        {!task.due ? (
          <span>{t('inlineMeta.addDue')}</span>
        ) : variant === 'list' ? (
          <>
            <ProjectIcon name="calendar" className="size-3.5" />
            <span>{dueDisplayText}</span>
          </>
        ) : (
          <Badge variant={overdue ? 'destructive' : 'outline'} className="h-5 gap-1 px-1.5 text-xs tabular-nums">
            <ProjectIcon name="calendar" className="size-3" />
            <span>{dueDisplayText}</span>
          </Badge>
        )}
      </PopoverTrigger>
      <PopoverContent
        data-testid="inline-due-popover"
        aria-label={t('modals.taskDueLabel')}
        align="start"
        className="w-60 p-3"
        onClick={(e) => e.stopPropagation()}
      >
        <form onSubmit={handleSubmit} className="space-y-2.5">
          <Input
            type="date"
            aria-label={t('modals.taskDueLabel')}
            value={draftDay}
            onChange={(e) => setDraftDay(e.target.value)}
            data-testid="inline-due-input"
            className="h-11 text-xs md:h-8"
          />
          <div className="flex items-center justify-between gap-2">
            {(task.due || draftDay) && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="inline-due-clear"
                className="min-h-11 text-xs md:min-h-7"
                onClick={(e) => {
                  e.stopPropagation();
                  setDraftDay('');
                  commitDue(null);
                }}
              >
                {t('inlineMeta.clearDue')}
              </Button>
            )}
            <Button
              type="submit"
              size="sm"
              data-testid="inline-due-save"
              className="ml-auto min-h-11 text-xs md:min-h-7"
            >
              {t('inlineMeta.saveDue')}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
