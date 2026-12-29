// SPDX-License-Identifier: AGPL-3.0-only
// Inline click-to-edit metadata & accessible Popover select pickers for Projects (#7977, #9216).
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  PROJECT_TASK_TITLE_MAX,
  type ProjectColumn,
  type ProjectMilestone,
  type ProjectSeat,
  type ProjectTaskCard,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon, type ProjectIconName } from '@ludy/ui/components/project-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { TASK_STATUSES, taskDueDay, taskDueFromDay, type TaskStatus } from '../lib/agents.ts';
import { errorMessage, orpc } from '../lib/api.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import { isImeComposingEvent } from '../lib/project-board-shortcuts.ts';
import {
  applyOptimisticTaskFieldPatch,
  captureCurrentOrg,
  commitOptimisticTaskFieldBaseline,
  finishOptimisticTaskFieldPatch,
  invalidateClientProjectQueries,
  isOptimisticTaskPending,
  isSameOrgContext,
  readLatestTaskRevision,
  rollbackOptimisticTaskFieldPatch,
  serializeTaskMutation,
  updateOptimisticTaskRevision,
  type OptimisticFieldContext,
} from '../lib/project-optimistic.ts';
import {
  COLUMN_COLOR_DOT_CLASS,
  PRIORITY_BADGE_VARIANT,
  PRIORITY_ICON_NAME,
  PROJECT_TASK_PRIORITIES,
  isTaskOverdue,
  resolveBoardColumnId,
  taskStatusVariant,
} from '../lib/projects.ts';
import { useRootAssigneeLabel } from '../lib/root-assignee.ts';
import { taskTitleHidden, taskTitleText } from '../lib/task-title.ts';
import { toast } from '../lib/toast.ts';
import { refreshProjectQueries, seatOptionLabel } from './project-task-dialog.tsx';
import { isTaskStaleRevision, taskRevisionPrecondition } from './task-checklist.tsx';

export const STATUS_DOT_CLASS: Record<TaskStatus, string> = {
  todo: 'bg-muted-foreground/50',
  in_progress: 'bg-primary',
  waiting: 'bg-warning',
  in_review: 'bg-proposal',
  done: 'bg-success',
  cancelled: 'bg-muted-foreground/30',
};

function focusElementDeferred(el: { focus?: (opts?: FocusOptions) => void } | null | undefined): void {
  if (!el || typeof el.focus !== 'function') return;
  const run = () => {
    try {
      el.focus?.({ preventScroll: true });
    } catch {
      el.focus?.();
    }
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(run);
  } else {
    run();
  }
}

function handlePopoverOptionListKeyDown(
  e: KeyboardEvent<HTMLElement>,
  onEscapeClose: () => void,
): void {
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    onEscapeClose();
    return;
  }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') {
    return;
  }
  const container = e.currentTarget;
  if (typeof container.querySelectorAll !== 'function') return;
  const nodes = Array.from(container.querySelectorAll('button:not([disabled])'));
  const buttons = nodes.filter(
    (node): node is HTMLElement => typeof (node as { focus?: unknown }).focus === 'function',
  );
  if (buttons.length === 0) return;
  e.preventDefault();
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  const curIdx = buttons.findIndex((btn) => btn === activeEl);
  let nextIdx = 0;
  if (e.key === 'Home') {
    nextIdx = 0;
  } else if (e.key === 'End') {
    nextIdx = buttons.length - 1;
  } else if (e.key === 'ArrowDown') {
    nextIdx = curIdx >= 0 ? (curIdx + 1) % buttons.length : 0;
  } else {
    nextIdx = curIdx >= 0 ? (curIdx - 1 + buttons.length) % buttons.length : buttons.length - 1;
  }
  buttons[nextIdx]?.focus();
}

export interface InlinePopoverOption<T extends string = string> {
  value: T;
  label: string;
  iconName?: ProjectIconName | undefined;
  iconClassName?: string | undefined;
  dotClass?: string | undefined;
  testId?: string | undefined;
}

/** Accessible keyboard-navigable Popover single-select picker replacing raw `<NativeSelect>` on boards/cards. */
export function InlinePopoverSelect<T extends string>({
  value,
  options,
  onValueChange,
  ariaLabel,
  placeholder = '',
  align = 'start',
  disabled = false,
  triggerTestId,
  popoverTestId,
  optionTestIdPrefix,
  triggerClassName,
  popoverClassName,
}: {
  value: T;
  options: ReadonlyArray<InlinePopoverOption<T>>;
  onValueChange: (next: T) => void;
  ariaLabel: string;
  placeholder?: string | undefined;
  align?: 'start' | 'end' | undefined;
  disabled?: boolean | undefined;
  triggerTestId?: string | undefined;
  popoverTestId?: string | undefined;
  optionTestIdPrefix?: string | undefined;
  triggerClassName?: string | undefined;
  popoverClassName?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selectedOption = options.find((opt) => opt.value === value);
  const visibleLabel = selectedOption?.label ?? placeholder;
  const computedAriaLabel = visibleLabel ? `${ariaLabel}: ${visibleLabel}` : ariaLabel;

  const closeAndReturnFocus = () => {
    setOpen(false);
    focusElementDeferred(triggerRef.current);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid={triggerTestId}
        aria-label={computedAriaLabel}
        aria-expanded={open}
        disabled={disabled}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (open && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeAndReturnFocus();
          }
        }}
        render={
          <button
            ref={triggerRef}
            type="button"
            className={cn(
              'inline-flex min-h-11 items-center justify-between gap-1.5 rounded-md border border-input bg-background px-2.5 text-left text-xs text-foreground transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 md:min-h-8',
              triggerClassName,
            )}
          />
        }
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {selectedOption?.dotClass && (
            <span className={cn('size-2 shrink-0 rounded-full', selectedOption.dotClass)} aria-hidden="true" />
          )}
          {selectedOption?.iconName && (
            <ProjectIcon
              name={selectedOption.iconName}
              className={cn('size-3.5 shrink-0', selectedOption.iconClassName ?? 'text-muted-foreground')}
            />
          )}
          <span className="truncate">{selectedOption?.label ?? placeholder}</span>
        </span>
        <svg
          viewBox="0 0 16 16"
          className="size-3.5 shrink-0 text-muted-foreground"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          aria-hidden="true"
        >
          <path d="M4.5 6L8 9.5L11.5 6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </PopoverTrigger>
      <PopoverContent
        data-testid={popoverTestId}
        aria-label={ariaLabel}
        align={align}
        className={cn('max-h-72 w-56 overflow-y-auto p-1', popoverClassName)}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => handlePopoverOptionListKeyDown(e, closeAndReturnFocus)}
      >
        <div className="space-y-0.5" role="group" aria-label={ariaLabel}>
          {options.map((opt) => {
            const active = opt.value === value;
            const optionTestId =
              opt.testId ??
              (optionTestIdPrefix
                ? `${optionTestIdPrefix}${opt.value === '' ? 'none' : opt.value}`
                : undefined);
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                data-testid={optionTestId}
                onClick={(e) => {
                  e.stopPropagation();
                  setOpen(false);
                  if (opt.value !== value) {
                    onValueChange(opt.value);
                  }
                  focusElementDeferred(triggerRef.current);
                }}
                className={cn(
                  'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                  active ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted',
                )}
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  {opt.dotClass && (
                    <span className={cn('size-2 shrink-0 rounded-full', opt.dotClass)} aria-hidden="true" />
                  )}
                  {opt.iconName && (
                    <ProjectIcon
                      name={opt.iconName}
                      className={cn('size-3.5 shrink-0', opt.iconClassName ?? 'text-muted-foreground')}
                    />
                  )}
                  <span className="truncate">{opt.label}</span>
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
  const activeQueryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const priority: ProjectTaskPriority = task.priority ?? 'none';
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editable =
    canEdit && !task.checkedOut && !pendingCreate && (projectId !== undefined || onPrioritySaved !== undefined);

  type PriorityPayload = {
    projectId: string;
    taskId: string;
    priority: ProjectTaskPriority;
    idempotencyKey: string;
  };
  type PriorityVars = {
    payload: PriorityPayload;
    originOrg: string | null;
  };
  const baseSetMetadata = orpc.projects.task.setMetadata.mutationOptions();
  const setMetadata = useMutation<unknown, unknown, PriorityVars, OptimisticFieldContext>({
    ...(baseSetMetadata.mutationKey ? { mutationKey: baseSetMetadata.mutationKey } : {}),
    mutationFn: (vars) =>
      serializeTaskMutation(activeQueryClient, vars.payload.taskId, async () => {
        if (!isSameOrgContext(vars.originOrg)) return undefined;
        if (typeof baseSetMetadata.mutationFn === 'function') {
          return (baseSetMetadata.mutationFn as (v: PriorityPayload) => Promise<unknown>)(vars.payload);
        }
        return orpc.projects.task.setMetadata.call(vars.payload);
      }),
    onMutate: (vars) =>
      applyOptimisticTaskFieldPatch(activeQueryClient, {
        taskId: vars.payload.taskId,
        projectId: vars.payload.projectId,
        field: 'priority',
        patch: { priority: vars.payload.priority },
        originOrg: vars.originOrg,
      }),
    onSuccess: (_data, vars, ctx) => {
      if (!isSameOrgContext(vars.originOrg) || !isSameOrgContext(ctx?.originOrg)) return;
      commitOptimisticTaskFieldBaseline(activeQueryClient, ctx, { priority: vars.payload.priority });
    },
    onError: (err, vars, ctx) => {
      if (!isSameOrgContext(vars.originOrg) || !isSameOrgContext(ctx?.originOrg)) return;
      rollbackOptimisticTaskFieldPatch(activeQueryClient, ctx);
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, vars, ctx) => {
      finishOptimisticTaskFieldPatch(activeQueryClient, ctx, () => {
        invalidateClientProjectQueries(activeQueryClient, refreshProjectQueries, vars.originOrg);
      });
    },
  });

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

  const closeAndFocusTrigger = () => {
    setOpen(false);
    focusElementDeferred(triggerRef.current);
  };

  const handleSelect = (nextPriority: ProjectTaskPriority) => {
    closeAndFocusTrigger();
    if (nextPriority === priority || isOptimisticTaskPending(activeQueryClient, task.id)) return;
    if (onPrioritySaved) {
      onPrioritySaved(task.id, nextPriority);
      return;
    }
    if (!projectId) return;
    setMetadata.mutate({
      payload: {
        projectId,
        taskId: task.id,
        priority: nextPriority,
        idempotencyKey: crypto.randomUUID(),
      },
      originOrg: captureCurrentOrg(),
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid="task-priority-badge"
        data-inline-editor="priority"
        data-empty={priority === 'none' ? 'true' : undefined}
        aria-label={t('inlineMeta.editPriorityAria', { value: priorityLabel })}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (open && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeAndFocusTrigger();
          }
        }}
        render={
          <button
            ref={triggerRef}
            type="button"
            className={cn(
              'inline-flex min-h-11 min-w-6 shrink-0 items-center rounded-md transition-opacity focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6',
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
        onKeyDown={(e) => handlePopoverOptionListKeyDown(e, closeAndFocusTrigger)}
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
  projectId,
  seats,
  canEdit,
  variant = 'card',
  onAssigneeSaved,
}: {
  task: ProjectTaskCard;
  projectId?: string | undefined;
  seats: readonly ProjectSeat[];
  canEdit: boolean;
  variant?: 'card' | 'list' | undefined;
  onAssigneeSaved?: ((taskId: string, assigneePositionId: string | null) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const rootAssignee = useRootAssigneeLabel();
  const activeQueryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const seat = formatSeatDisplay(task.assigneePositionId, seats, rootAssignee, tt('unknownPosition'));
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editable = canEdit && !task.checkedOut && !pendingCreate;
  const selectableSeats = seats.filter((s) => s.status !== 'archived' || s.id === task.assigneePositionId);

  type AssigneePayload = {
    id: string;
    assigneePositionId: string | null;
    expectedRevision?: number | undefined;
    idempotencyKey: string;
  };
  type AssigneeUpdateVars = {
    payload: AssigneePayload;
    originOrg: string | null;
  };
  type TaskUpdateResult = { taskId?: string; revision?: number | undefined };
  const baseUpdateTask = orpc.tasks.update.mutationOptions();
  const updateTask = useMutation<TaskUpdateResult | undefined, unknown, AssigneeUpdateVars, OptimisticFieldContext>({
    ...(baseUpdateTask.mutationKey ? { mutationKey: baseUpdateTask.mutationKey } : {}),
    mutationFn: (vars) =>
      serializeTaskMutation(activeQueryClient, vars.payload.id, async () => {
        if (!isSameOrgContext(vars.originOrg)) return undefined;
        const latestRev = readLatestTaskRevision(
          activeQueryClient,
          vars.payload.id,
          vars.payload.expectedRevision,
          projectId,
          vars.originOrg,
        );
        const rpcPayload =
          latestRev !== undefined ? { ...vars.payload, expectedRevision: latestRev } : vars.payload;
        const res =
          typeof baseUpdateTask.mutationFn === 'function'
            ? await (baseUpdateTask.mutationFn as (v: AssigneePayload) => Promise<TaskUpdateResult | undefined>)(
                rpcPayload,
              )
            : await orpc.tasks.update.call(rpcPayload);
        if (res && typeof res.revision === 'number' && isSameOrgContext(vars.originOrg)) {
          updateOptimisticTaskRevision(
            activeQueryClient,
            vars.payload.id,
            res.revision,
            projectId,
            vars.originOrg,
          );
        }
        return res;
      }),
    onMutate: (vars) =>
      applyOptimisticTaskFieldPatch(activeQueryClient, {
        taskId: vars.payload.id,
        projectId,
        field: 'assigneePositionId',
        patch: { assigneePositionId: vars.payload.assigneePositionId },
        originOrg: vars.originOrg,
      }),
    onSuccess: (res, vars, ctx) => {
      if (!isSameOrgContext(vars.originOrg) || !isSameOrgContext(ctx?.originOrg)) return;
      if (res && typeof res.revision === 'number') {
        updateOptimisticTaskRevision(
          activeQueryClient,
          vars.payload.id,
          res.revision,
          projectId,
          vars.originOrg,
        );
      }
      commitOptimisticTaskFieldBaseline(activeQueryClient, ctx, {
        assigneePositionId: vars.payload.assigneePositionId,
      });
    },
    onError: (err, vars, ctx) => {
      if (!isSameOrgContext(vars.originOrg) || !isSameOrgContext(ctx?.originOrg)) return;
      rollbackOptimisticTaskFieldPatch(activeQueryClient, ctx);
      if (isTaskStaleRevision(err)) {
        invalidateClientProjectQueries(activeQueryClient, refreshProjectQueries, vars.originOrg);
      }
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, vars, ctx) => {
      finishOptimisticTaskFieldPatch(activeQueryClient, ctx, () => {
        invalidateClientProjectQueries(activeQueryClient, refreshProjectQueries, vars.originOrg);
      });
    },
  });

  if (!editable) {
    if (variant === 'list') {
      return (
        <span className="inline-flex max-w-44 min-w-0 items-center gap-1" data-testid="task-assignee-chip">
          {seat.isAgent ? (
            <ProjectIcon name="bot" className="size-3.5 shrink-0 text-primary" />
          ) : (
            <ProjectIcon name="user" className="size-3.5 shrink-0" />
          )}
          <span className="truncate">{seat.label}</span>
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

  const closeAndFocusTrigger = () => {
    setOpen(false);
    focusElementDeferred(triggerRef.current);
  };

  const handleSelect = (nextSeatId: string | null) => {
    closeAndFocusTrigger();
    if (nextSeatId === task.assigneePositionId || isOptimisticTaskPending(activeQueryClient, task.id)) return;
    if (onAssigneeSaved) {
      onAssigneeSaved(task.id, nextSeatId);
      return;
    }
    updateTask.mutate({
      payload: {
        id: task.id,
        assigneePositionId: nextSeatId,
        ...taskRevisionPrecondition(task.revision),
        idempotencyKey: crypto.randomUUID(),
      },
      originOrg: captureCurrentOrg(),
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid="task-assignee-chip"
        data-inline-editor="assignee"
        aria-label={t('inlineMeta.editAssigneeAria', { value: seat.label })}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (open && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeAndFocusTrigger();
          }
        }}
        render={
          <button
            ref={triggerRef}
            type="button"
            className={cn(
              'inline-flex min-h-11 min-w-6 max-w-full items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6',
              variant === 'list'
                ? 'bg-transparent px-1.5 text-muted-foreground hover:bg-muted hover:text-foreground sm:max-w-44'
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
        onKeyDown={(e) => handlePopoverOptionListKeyDown(e, closeAndFocusTrigger)}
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
  const activeQueryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const selectableMilestones = milestones.filter(
    (m) => m.status !== 'archived' || m.id === task.milestoneId,
  );
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editable =
    canEdit && !task.checkedOut && !pendingCreate && (projectId !== undefined || onMilestoneSaved !== undefined);

  type MilestonePayload = {
    projectId: string;
    taskId: string;
    milestoneId: string | null;
    idempotencyKey: string;
  };
  type MilestoneVars = {
    payload: MilestonePayload;
    originOrg: string | null;
  };
  const baseSetMetadata = orpc.projects.task.setMetadata.mutationOptions();
  const setMetadata = useMutation<unknown, unknown, MilestoneVars, OptimisticFieldContext>({
    ...(baseSetMetadata.mutationKey ? { mutationKey: baseSetMetadata.mutationKey } : {}),
    mutationFn: (vars) =>
      serializeTaskMutation(activeQueryClient, vars.payload.taskId, async () => {
        if (!isSameOrgContext(vars.originOrg)) return undefined;
        if (typeof baseSetMetadata.mutationFn === 'function') {
          return (baseSetMetadata.mutationFn as (v: MilestonePayload) => Promise<unknown>)(vars.payload);
        }
        return orpc.projects.task.setMetadata.call(vars.payload);
      }),
    onMutate: (vars) => {
      const nextMilestoneName =
        vars.payload.milestoneId !== null
          ? (milestones.find((m) => m.id === vars.payload.milestoneId)?.name ?? null)
          : null;
      return applyOptimisticTaskFieldPatch(activeQueryClient, {
        taskId: vars.payload.taskId,
        projectId: vars.payload.projectId,
        field: 'milestone',
        patch: {
          milestoneId: vars.payload.milestoneId,
          milestoneName: nextMilestoneName,
        },
        originOrg: vars.originOrg,
      });
    },
    onSuccess: (_data, vars, ctx) => {
      if (!isSameOrgContext(vars.originOrg) || !isSameOrgContext(ctx?.originOrg)) return;
      const nextMilestoneName =
        vars.payload.milestoneId !== null
          ? (milestones.find((m) => m.id === vars.payload.milestoneId)?.name ?? null)
          : null;
      commitOptimisticTaskFieldBaseline(activeQueryClient, ctx, {
        milestoneId: vars.payload.milestoneId,
        milestoneName: nextMilestoneName,
      });
    },
    onError: (err, vars, ctx) => {
      if (!isSameOrgContext(vars.originOrg) || !isSameOrgContext(ctx?.originOrg)) return;
      rollbackOptimisticTaskFieldPatch(activeQueryClient, ctx);
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, vars, ctx) => {
      finishOptimisticTaskFieldPatch(activeQueryClient, ctx, () => {
        invalidateClientProjectQueries(activeQueryClient, refreshProjectQueries, vars.originOrg);
      });
    },
  });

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

  const closeAndFocusTrigger = () => {
    setOpen(false);
    focusElementDeferred(triggerRef.current);
  };

  const handleSelect = (nextMilestoneId: string | null) => {
    closeAndFocusTrigger();
    if ((task.milestoneId ?? null) === nextMilestoneId || isOptimisticTaskPending(activeQueryClient, task.id)) return;
    if (onMilestoneSaved) {
      onMilestoneSaved(task.id, nextMilestoneId);
      return;
    }
    if (!projectId) return;
    setMetadata.mutate({
      payload: {
        projectId,
        taskId: task.id,
        milestoneId: nextMilestoneId,
        idempotencyKey: crypto.randomUUID(),
      },
      originOrg: captureCurrentOrg(),
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid="task-milestone-badge"
        data-empty={!task.milestoneName ? 'true' : undefined}
        aria-label={t('inlineMeta.editMilestoneAria', { value: currentLabel })}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (open && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeAndFocusTrigger();
          }
        }}
        render={
          <button
            ref={triggerRef}
            type="button"
            className={cn(
              'inline-flex min-h-11 min-w-6 max-w-40 shrink-0 items-center rounded-md transition-opacity focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6',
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
        onKeyDown={(e) => handlePopoverOptionListKeyDown(e, closeAndFocusTrigger)}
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
  projectId,
  canEdit,
  variant = 'card',
  onDueSaved,
}: {
  task: ProjectTaskCard;
  projectId?: string | undefined;
  canEdit: boolean;
  variant?: 'card' | 'list' | undefined;
  onDueSaved?: ((taskId: string, due: string | null) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const f = useFormat();
  const activeQueryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [draftDay, setDraftDay] = useState('');
  const [initialDay, setInitialDay] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);

  const overdue = isTaskOverdue(task);
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editable = canEdit && !task.checkedOut && !pendingCreate;

  type DuePayload = {
    id: string;
    due: string | null;
    expectedRevision?: number | undefined;
    idempotencyKey: string;
  };
  type DueUpdateVars = {
    payload: DuePayload;
    originOrg: string | null;
  };
  type TaskUpdateResult = { taskId?: string; revision?: number | undefined };
  const baseUpdateTask = orpc.tasks.update.mutationOptions();
  const updateTask = useMutation<TaskUpdateResult | undefined, unknown, DueUpdateVars, OptimisticFieldContext>({
    ...(baseUpdateTask.mutationKey ? { mutationKey: baseUpdateTask.mutationKey } : {}),
    mutationFn: (vars) =>
      serializeTaskMutation(activeQueryClient, vars.payload.id, async () => {
        if (!isSameOrgContext(vars.originOrg)) return undefined;
        const latestRev = readLatestTaskRevision(
          activeQueryClient,
          vars.payload.id,
          vars.payload.expectedRevision,
          projectId,
          vars.originOrg,
        );
        const rpcPayload =
          latestRev !== undefined ? { ...vars.payload, expectedRevision: latestRev } : vars.payload;
        const res =
          typeof baseUpdateTask.mutationFn === 'function'
            ? await (baseUpdateTask.mutationFn as (v: DuePayload) => Promise<TaskUpdateResult | undefined>)(
                rpcPayload,
              )
            : await orpc.tasks.update.call(rpcPayload);
        if (res && typeof res.revision === 'number' && isSameOrgContext(vars.originOrg)) {
          updateOptimisticTaskRevision(
            activeQueryClient,
            vars.payload.id,
            res.revision,
            projectId,
            vars.originOrg,
          );
        }
        return res;
      }),
    onMutate: (vars) =>
      applyOptimisticTaskFieldPatch(activeQueryClient, {
        taskId: vars.payload.id,
        projectId,
        field: 'due',
        patch: { due: vars.payload.due },
        originOrg: vars.originOrg,
      }),
    onSuccess: (res, vars, ctx) => {
      if (!isSameOrgContext(vars.originOrg) || !isSameOrgContext(ctx?.originOrg)) return;
      if (res && typeof res.revision === 'number') {
        updateOptimisticTaskRevision(
          activeQueryClient,
          vars.payload.id,
          res.revision,
          projectId,
          vars.originOrg,
        );
      }
      commitOptimisticTaskFieldBaseline(activeQueryClient, ctx, { due: vars.payload.due });
    },
    onError: (err, vars, ctx) => {
      if (!isSameOrgContext(vars.originOrg) || !isSameOrgContext(ctx?.originOrg)) return;
      rollbackOptimisticTaskFieldPatch(activeQueryClient, ctx);
      if (isTaskStaleRevision(err)) {
        invalidateClientProjectQueries(activeQueryClient, refreshProjectQueries, vars.originOrg);
      }
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, vars, ctx) => {
      finishOptimisticTaskFieldPatch(activeQueryClient, ctx, () => {
        invalidateClientProjectQueries(activeQueryClient, refreshProjectQueries, vars.originOrg);
      });
    },
  });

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

  const closeAndFocusTrigger = () => {
    setOpen(false);
    focusElementDeferred(triggerRef.current);
  };

  const commitDue = (nextDue: string | null) => {
    closeAndFocusTrigger();
    if (isOptimisticTaskPending(activeQueryClient, task.id)) return;
    if (onDueSaved) {
      onDueSaved(task.id, nextDue);
      return;
    }
    updateTask.mutate({
      payload: {
        id: task.id,
        due: nextDue,
        ...taskRevisionPrecondition(task.revision),
        idempotencyKey: crypto.randomUUID(),
      },
      originOrg: captureCurrentOrg(),
    });
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (draftDay === initialDay) {
      closeAndFocusTrigger();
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
        onKeyDown={(e) => {
          if (open && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeAndFocusTrigger();
          }
        }}
        render={
          <button
            ref={triggerRef}
            type="button"
            className={cn(
              'inline-flex min-h-11 min-w-6 shrink-0 items-center rounded-md transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6',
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
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeAndFocusTrigger();
          }
        }}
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

/** Inline status/column Popover editor shared across Board cards and List rows (#13849). */
export function InlineStatusEditor({
  task,
  customColumns = [],
  canEdit,
  includeCancelled = true,
  variant = 'card',
  onMoveStatus,
  onMoveColumn,
  triggerTestId,
  popoverTestId,
}: {
  task: ProjectTaskCard;
  customColumns?: readonly ProjectColumn[] | undefined;
  canEdit: boolean;
  includeCancelled?: boolean | undefined;
  variant?: 'card' | 'list' | 'dot' | undefined;
  onMoveStatus?: ((taskId: string, nextStatus: TaskStatus) => void) | undefined;
  onMoveColumn?: ((taskId: string, column: ProjectColumn) => void) | undefined;
  triggerTestId?: string | undefined;
  popoverTestId?: string | undefined;
}) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const activeQueryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const statusLocked = task.checkedOut || pendingCreate;
  const hasCustomCols = customColumns.length > 0 && onMoveColumn !== undefined;
  const resolvedColId = customColumns.length > 0 ? resolveBoardColumnId(customColumns, task) : null;
  const resolvedCol = resolvedColId ? customColumns.find((c) => c.id === resolvedColId) : undefined;
  const dotClass = resolvedCol ? COLUMN_COLOR_DOT_CLASS[resolvedCol.color] : STATUS_DOT_CLASS[task.status];
  const labelText = resolvedCol ? resolvedCol.name : tt(`status.${task.status}`);
  const titleText = taskTitleText(task);
  const ariaLabel = hasCustomCols
    ? `${t('task.changeColumnOf', { title: titleText })}: ${labelText}`
    : `${t('inlineMeta.editStatusAria', { value: labelText })} (${titleText})`;
  const editable =
    canEdit &&
    !statusLocked &&
    (onMoveStatus !== undefined || (customColumns.length > 0 && onMoveColumn !== undefined));
  const resolvedTriggerTestId =
    triggerTestId ?? (variant === 'dot' ? 'list-row-status-trigger' : 'task-status-badge');
  const resolvedPopoverTestId =
    popoverTestId ?? (variant === 'dot' ? 'list-row-status-popover' : 'inline-status-popover');
  const colOptionPrefix = variant === 'dot' ? 'list-column-option-' : 'inline-column-option-';
  const statusOptionPrefix = variant === 'dot' ? 'list-status-option-' : 'inline-status-option-';
  const showCancelledOption = includeCancelled || task.status === 'cancelled' || onMoveStatus !== undefined;
  const visibleStatuses: readonly TaskStatus[] = showCancelledOption
    ? TASK_STATUSES
    : TASK_STATUSES.filter((st) => st !== 'cancelled');

  if (
    !canEdit ||
    (onMoveStatus === undefined && onMoveColumn === undefined) ||
    (variant !== 'dot' && task.checkedOut)
  ) {
    return (
      <Badge
        variant={taskStatusVariant(task.status)}
        className="h-5 shrink-0 gap-1 px-1.5 text-xs"
        data-testid={resolvedTriggerTestId}
        data-status={task.status}
      >
        <span className={cn('size-1.5 shrink-0 rounded-full', dotClass)} aria-hidden="true" />
        <span className="truncate">{labelText}</span>
      </Badge>
    );
  }

  const closeAndFocusTrigger = () => {
    setOpen(false);
    focusElementDeferred(triggerRef.current);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={!editable}
        data-testid={resolvedTriggerTestId}
        data-inline-editor="status"
        data-status={task.status}
        aria-label={ariaLabel}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (open && e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeAndFocusTrigger();
          }
        }}
        render={
          <button
            ref={triggerRef}
            type="button"
            className={cn(
              'shrink-0 rounded-md transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
              variant === 'dot'
                ? 'grid size-11 place-items-center hover:bg-muted md:size-6'
                : 'inline-flex min-h-11 min-w-6 max-w-40 items-center gap-1.5 border border-border/70 bg-muted/40 px-2 text-left text-xs font-medium text-foreground hover:bg-muted md:min-h-6',
            )}
          />
        }
      >
        {variant === 'dot' ? (
          <span className={cn('size-2.5 shrink-0 rounded-full', dotClass)} aria-hidden="true" />
        ) : (
          <>
            <span className={cn('size-2 shrink-0 rounded-full', dotClass)} aria-hidden="true" />
            <span className="truncate">{labelText}</span>
          </>
        )}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        data-testid={resolvedPopoverTestId}
        aria-label={ariaLabel}
        className="max-h-72 w-48 overflow-y-auto p-1"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => handlePopoverOptionListKeyDown(e, closeAndFocusTrigger)}
      >
        <div className="space-y-0.5" role="group" aria-label={ariaLabel}>
          {hasCustomCols && onMoveColumn ? (
            <>
              {customColumns.map((col) => {
                const active = resolvedColId === col.id && task.status !== 'cancelled';
                return (
                  <button
                    key={col.id}
                    type="button"
                    aria-pressed={active}
                    data-status={col.taskStatus}
                    data-testid={`${colOptionPrefix}${col.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!editable) return;
                      closeAndFocusTrigger();
                      if (!active) onMoveColumn(task.id, col);
                    }}
                    className={cn(
                      'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                      active ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted',
                    )}
                  >
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <span
                        className={cn('size-2 shrink-0 rounded-full', COLUMN_COLOR_DOT_CLASS[col.color])}
                        aria-hidden="true"
                      />
                      <span className="truncate">{col.name}</span>
                    </span>
                    {active && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
                  </button>
                );
              })}
              {showCancelledOption && onMoveStatus && (
                <button
                  type="button"
                  aria-pressed={task.status === 'cancelled'}
                  data-status="cancelled"
                  data-testid={`${colOptionPrefix}cancelled`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!editable) return;
                    closeAndFocusTrigger();
                    if (task.status !== 'cancelled') onMoveStatus(task.id, 'cancelled');
                  }}
                  className={cn(
                    'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                    task.status === 'cancelled'
                      ? 'bg-primary/10 font-medium text-primary'
                      : 'text-foreground hover:bg-muted',
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <span className={cn('size-2 shrink-0 rounded-full', STATUS_DOT_CLASS.cancelled)} aria-hidden="true" />
                    <span className="truncate">{tt('status.cancelled')}</span>
                  </span>
                  {task.status === 'cancelled' && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
                </button>
              )}
            </>
          ) : (
            visibleStatuses.map((st) => {
              const active = task.status === st;
              return (
                <button
                  key={st}
                  type="button"
                  aria-pressed={active}
                  data-status={st}
                  data-testid={`${statusOptionPrefix}${st}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!editable || !onMoveStatus) return;
                    closeAndFocusTrigger();
                    if (!active) onMoveStatus(task.id, st);
                  }}
                  className={cn(
                    'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                    active ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted',
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <span className={cn('size-2 shrink-0 rounded-full', STATUS_DOT_CLASS[st])} aria-hidden="true" />
                    <span className="truncate">{tt(`status.${st}`)}</span>
                  </span>
                  {active && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
                </button>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Inline task title rename with IME-safe Escape/Enter, optimistic cache patch, and mobile touch controls (#13849). */
export function InlineTitleEditor({
  slug,
  task,
  projectId,
  canEdit,
  variant = 'card',
  pendingCreate = false,
  editing,
  onEditingChange,
  returnFocusRef,
  onTitleSaved,
  linkClassName,
}: {
  slug: string;
  task: ProjectTaskCard;
  projectId?: string | undefined;
  canEdit: boolean;
  variant?: 'card' | 'list' | undefined;
  pendingCreate?: boolean | undefined;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  returnFocusRef?: RefObject<HTMLButtonElement | null> | undefined;
  onTitleSaved?: ((taskId: string, title: string) => void) | undefined;
  linkClassName?: string | undefined;
}) {
  const t = useTranslations('projects');
  const activeQueryClient = useQueryClient();
  const [draft, setDraft] = useState(task.title);
  const startTitleRef = useRef(task.title);
  const startRevisionRef = useRef<number | undefined>(task.revision);
  const prevEditingRef = useRef(false);
  const effectivePending = pendingCreate || isOptimisticTaskPending(activeQueryClient, task.id);
  const editable = canEdit && !task.checkedOut && !effectivePending;
  const displayTitle = taskTitleText(task);
  const hiddenWarning = editing ? taskTitleHidden({ title: draft, tainted: task.tainted }) : null;

  type TitlePayload = {
    id: string;
    title: string;
    expectedRevision?: number | undefined;
    idempotencyKey: string;
  };
  type TitleUpdateVars = {
    payload: TitlePayload;
    originOrg: string | null;
  };
  type TaskUpdateResult = { taskId?: string; revision?: number | undefined };
  const baseUpdateTask = orpc.tasks.update.mutationOptions();
  const updateTitle = useMutation<TaskUpdateResult | undefined, unknown, TitleUpdateVars, OptimisticFieldContext>({
    ...(baseUpdateTask.mutationKey ? { mutationKey: baseUpdateTask.mutationKey } : {}),
    mutationFn: (vars) =>
      serializeTaskMutation(activeQueryClient, vars.payload.id, async () => {
        if (!isSameOrgContext(vars.originOrg)) return undefined;
        const latestRev = readLatestTaskRevision(
          activeQueryClient,
          vars.payload.id,
          vars.payload.expectedRevision,
          projectId,
          vars.originOrg,
        );
        const rpcPayload =
          latestRev !== undefined ? { ...vars.payload, expectedRevision: latestRev } : vars.payload;
        const res =
          typeof baseUpdateTask.mutationFn === 'function'
            ? await (baseUpdateTask.mutationFn as (v: TitlePayload) => Promise<TaskUpdateResult | undefined>)(
                rpcPayload,
              )
            : await orpc.tasks.update.call(rpcPayload);
        if (res && typeof res.revision === 'number' && isSameOrgContext(vars.originOrg)) {
          updateOptimisticTaskRevision(
            activeQueryClient,
            vars.payload.id,
            res.revision,
            projectId,
            vars.originOrg,
          );
        }
        return res;
      }),
    onMutate: (vars) =>
      applyOptimisticTaskFieldPatch(activeQueryClient, {
        taskId: vars.payload.id,
        projectId,
        field: 'title',
        patch: { title: vars.payload.title },
        originOrg: vars.originOrg,
      }),
    onSuccess: (res, vars, ctx) => {
      if (!isSameOrgContext(vars.originOrg) || !isSameOrgContext(ctx?.originOrg)) return;
      if (res && typeof res.revision === 'number') {
        updateOptimisticTaskRevision(
          activeQueryClient,
          vars.payload.id,
          res.revision,
          projectId,
          vars.originOrg,
        );
      }
      commitOptimisticTaskFieldBaseline(activeQueryClient, ctx, { title: vars.payload.title });
    },
    onError: (err, vars, ctx) => {
      if (!isSameOrgContext(vars.originOrg) || !isSameOrgContext(ctx?.originOrg)) return;
      rollbackOptimisticTaskFieldPatch(activeQueryClient, ctx);
      if (isTaskStaleRevision(err)) {
        invalidateClientProjectQueries(activeQueryClient, refreshProjectQueries, vars.originOrg);
      }
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, vars, ctx) => {
      finishOptimisticTaskFieldPatch(activeQueryClient, ctx, () => {
        invalidateClientProjectQueries(activeQueryClient, refreshProjectQueries, vars.originOrg);
      });
    },
  });

  useEffect(() => {
    if (editing && !prevEditingRef.current) {
      startTitleRef.current = task.title;
      startRevisionRef.current = task.revision;
      setDraft(task.title);
    } else if (!editing) {
      setDraft(task.title);
    }
    prevEditingRef.current = editing;
  }, [editing, task.title, task.revision]);

  const cancel = () => {
    setDraft(task.title);
    onEditingChange(false);
    focusElementDeferred(returnFocusRef?.current);
  };

  const commit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const trimmed = draft.trim();
    if (!trimmed || trimmed === startTitleRef.current || isOptimisticTaskPending(activeQueryClient, task.id)) {
      cancel();
      return;
    }
    if (task.title !== startTitleRef.current) {
      toast(t('inlineMeta.renameConflict'), 'error');
      invalidateClientProjectQueries(activeQueryClient, refreshProjectQueries, captureCurrentOrg());
      cancel();
      return;
    }
    onEditingChange(false);
    focusElementDeferred(returnFocusRef?.current);
    if (onTitleSaved) {
      onTitleSaved(task.id, trimmed);
      return;
    }
    updateTitle.mutate({
      payload: {
        id: task.id,
        title: trimmed,
        ...taskRevisionPrecondition(startRevisionRef.current ?? task.revision),
        idempotencyKey: crypto.randomUUID(),
      },
      originOrg: captureCurrentOrg(),
    });
  };

  if (editing && editable) {
    return (
      <form
        data-testid="task-inline-title-form"
        onSubmit={commit}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (isImeComposingEvent(e)) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            cancel();
          }
        }}
        className={cn('min-w-0 space-y-1.5', variant === 'card' ? 'mt-1.5 w-full' : 'flex-1')}
      >
        <Input
          type="text"
          autoFocus
          maxLength={PROJECT_TASK_TITLE_MAX}
          value={draft}
          data-testid="task-inline-title-input"
          aria-label={t('inlineMeta.renameTitleAria', { title: displayTitle })}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposingEvent(e) && e.key === 'Enter') {
              e.preventDefault();
            }
          }}
          className="h-11 w-full text-sm md:h-8"
        />
        {hiddenWarning && (
          <p className="truncate text-xs text-warning" data-testid="task-inline-title-hidden-warning">
            {hiddenWarning}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="task-inline-title-cancel"
            onClick={(e) => {
              e.stopPropagation();
              cancel();
            }}
            className="min-h-11 px-2.5 text-xs md:min-h-7"
          >
            {t('inlineMeta.cancelTitle')}
          </Button>
          <Button
            type="submit"
            size="sm"
            data-testid="task-inline-title-save"
            disabled={!draft.trim()}
            className="min-h-11 px-2.5 text-xs md:min-h-7"
          >
            {t('inlineMeta.saveTitle')}
          </Button>
        </div>
      </form>
    );
  }

  if (effectivePending) {
    return (
      <span
        data-testid={variant === 'card' ? 'task-card-title' : undefined}
        className={cn(
          linkClassName,
          variant === 'list' && 'min-w-0 truncate rounded text-sm font-medium text-foreground/80',
        )}
      >
        {displayTitle}
      </span>
    );
  }

  return (
    <Link
      to="/$slug/tasks/$id"
      params={{ slug, id: task.id }}
      draggable={false}
      data-testid={variant === 'card' ? 'task-card-title' : undefined}
      className={linkClassName}
    >
      {variant === 'list' ? <span className="truncate">{displayTitle}</span> : displayTitle}
    </Link>
  );
}
