// SPDX-License-Identifier: AGPL-3.0-only
// Team weekly workload grid, capacity editor, and 1-click rebalance dialog (/o/$slug/projects?tab=workload, #2602, #5461).
import {
  PROJECT_TASK_ESTIMATE_MAX_MINUTES,
  PROJECT_TASK_ESTIMATE_MIN_MINUTES,
  PROJECT_WORKLOAD_HORIZONS,
  PROJECT_WORKLOAD_MAX_ACTIVE_TASKS,
  PROJECT_WORKLOAD_MIN_ACTIVE_TASKS,
  PROJECT_WORKLOAD_TASKS_LIMIT,
  isCalendarDate,
  type ProjectSeat,
  type ProjectWorkloadCell,
  type ProjectWorkloadHorizon,
  type ProjectWorkloadMemberRow,
  type ProjectWorkloadRebalanceAssistResult,
  type ProjectWorkloadRebalanceProposal,
  type ProjectWorkloadSummary,
  type ProjectWorkloadTaskItem,
} from '@ludy/kernel-contract';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { memberLabel, refreshProjectQueries, seatOptionLabel } from './project-task-dialog.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { Empty, ErrorText, FieldError, ListSkeleton, fieldControl, fieldErrorId } from './ui.tsx';
import { taskDueDay, taskDueFromDay } from '../lib/agents.ts';
import { errorMessage, orpc } from '../lib/api.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import { addLocalDateDays } from '../lib/project-timeline.ts';
import { saveTimeCsvFile } from '../lib/projects-time.ts';
import {
  formatShortDayMonth,
  formatWorkloadDays,
  formatWorkloadHours,
  parseMaxActiveTasks,
  parseTaskEstimateMinutes,
  parseWeeklyHoursToMinutes,
  removeWorkloadProposal,
  shiftWorkloadAnchor,
  summarizeWeekHolidays,
  workloadUsagePct,
} from '../lib/projects-workload.ts';
import { taskTitleHidden, taskTitleText } from '../lib/task-title.ts';

const ESTIMATE_PRESETS = [
  { minutes: 30, label: '30m' },
  { minutes: 60, label: '1h' },
  { minutes: 120, label: '2h' },
  { minutes: 240, label: '4h' },
  { minutes: 480, label: '8h' },
] as const;

function WorkloadTaskPill({
  task,
  onSelect,
  compact = false,
}: {
  task: ProjectWorkloadTaskItem;
  onSelect: (task: ProjectWorkloadTaskItem) => void;
  compact?: boolean;
}) {
  const t = useTranslations('projects');
  const title = taskTitleText(task);
  const hidden = taskTitleHidden(task);

  return (
    <button
      type="button"
      onClick={() => onSelect(task)}
      data-testid={`workload-task-pill-${task.id}`}
      className={cn(
        'flex min-h-11 w-full flex-col items-start justify-center gap-1 rounded-lg border bg-background px-2.5 py-2 text-left text-xs transition-colors hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
        task.isOverdue || task.onLeaveConflict
          ? 'border-destructive/50'
          : task.isBlocked || task.onHolidayConflict
            ? 'border-warning/50'
            : 'border-border',
      )}
    >
      <span className="sr-only">{t('workload.rebalanceButtonPrefix')} </span>
      <div className="flex w-full items-start justify-between gap-1.5">
        <span className="line-clamp-2 font-medium text-foreground">
          {title}
          {hidden && (
            <span className="ml-1 text-xs font-normal text-warning">
              ({hidden})
            </span>
          )}
        </span>
        {task.estimatedMinutes !== null && (
          <Badge variant="secondary" className="shrink-0 tabular-nums">
            {t('workload.estimateTag', { hours: formatWorkloadHours(task.estimatedMinutes) })}
          </Badge>
        )}
      </div>
      {!compact && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
          <span className="truncate">{task.projectName}</span>
          {task.dueDate && <span>· {formatShortDayMonth(task.dueDate)}</span>}
          {task.isOverdue && (
            <Badge variant="destructive" className="h-4 px-1 text-xs">
              {t('workload.overdueTag')}
            </Badge>
          )}
          {task.onLeaveConflict && (
            <Badge
              variant="destructive"
              className="h-4 px-1 text-xs"
              data-testid={`workload-task-leave-conflict-${task.id}`}
            >
              {t('workload.onLeaveConflictTag')}
            </Badge>
          )}
          {task.onHolidayConflict && (
            <Badge
              variant="warning"
              className="h-4 px-1 text-xs"
              data-testid={`workload-task-holiday-conflict-${task.id}`}
            >
              {t('workload.onHolidayConflictTag')}
            </Badge>
          )}
          {task.isBlocked && (
            <Badge variant="warning" className="h-4 px-1 text-xs">
              {t('workload.blockedTag')}
            </Badge>
          )}
          {task.checkedOut && (
            <Badge variant="warning" className="h-4 px-1 text-xs">
              {t('timeline.checkedOutTag')}
            </Badge>
          )}
        </div>
      )}
    </button>
  );
}

function MemberCapacityDialog({
  member,
  onClose,
}: {
  member: ProjectWorkloadMemberRow;
  onClose: () => void;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const name = memberLabel(member);
  const [hoursText, setHoursText] = useState(() => formatWorkloadHours(member.capacity.weeklyMinutes));
  const [tasksText, setTasksText] = useState(() =>
    member.capacity.maxActiveTasks === null ? '' : String(member.capacity.maxActiveTasks),
  );
  const [hoursError, setHoursError] = useState(false);
  const [tasksError, setTasksError] = useState(false);

  const upsert = useMutation(
    orpc.projects.upsertCapacity.mutationOptions({
      onSuccess: async () => {
        await refreshProjectQueries();
        onClose();
      },
    }),
  );

  const hoursField = fieldControl(`capacity-hours-${member.userId}`, { error: hoursError });
  const tasksField = fieldControl(`capacity-tasks-${member.userId}`, { error: tasksError });
  const parsedMinutes = parseWeeklyHoursToMinutes(hoursText);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (upsert.isPending) return;
    const weeklyMinutes = parseWeeklyHoursToMinutes(hoursText);
    const maxActiveTasks = parseMaxActiveTasks(tasksText);
    const badHours = weeklyMinutes === null;
    const badTasks = maxActiveTasks === undefined;
    setHoursError(badHours);
    setTasksError(badTasks);
    if (badHours || badTasks || weeklyMinutes === null || maxActiveTasks === undefined) return;

    upsert.mutate({
      userId: member.userId,
      weeklyMinutes,
      maxActiveTasks,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !upsert.isPending && onClose()}>
      <DialogContent closeLabel={tc('close')} data-testid="workload-capacity-dialog">
        <DialogHeader>
          <DialogTitle>{t('workload.capacityDialogTitle', { name })}</DialogTitle>
          <DialogDescription>{t('workload.capacityDialogDescription')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={hoursField.id}>{t('workload.weeklyHoursLabel')}</Label>
            <Input
              {...hoursField}
              type="number"
              min={1}
              max={84}
              step={0.5}
              inputMode="decimal"
              className="min-h-11"
              value={hoursText}
              onChange={(e) => {
                setHoursText(e.target.value);
                if (hoursError) setHoursError(false);
              }}
            />
            {parsedMinutes !== null && (
              <p className="text-xs text-muted-foreground tabular-nums">
                {t('workload.weeklyMinutesPreview', { minutes: String(parsedMinutes) })}
              </p>
            )}
            <FieldError id={hoursField.id}>{hoursError ? t('workload.invalidWeeklyHours') : null}</FieldError>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={tasksField.id}>{t('workload.maxActiveTasksLabel')}</Label>
            <Input
              {...tasksField}
              type="number"
              min={PROJECT_WORKLOAD_MIN_ACTIVE_TASKS}
              max={PROJECT_WORKLOAD_MAX_ACTIVE_TASKS}
              step={1}
              inputMode="numeric"
              className="min-h-11"
              placeholder={t('workload.maxActiveTasksPlaceholder')}
              value={tasksText}
              onChange={(e) => {
                setTasksText(e.target.value);
                if (tasksError) setTasksError(false);
              }}
            />
            <FieldError id={tasksField.id}>{tasksError ? t('workload.invalidMaxTasks') : null}</FieldError>
          </div>

          {upsert.error && <ErrorText>{errorMessage(upsert.error)}</ErrorText>}

          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" className="min-h-11" disabled={upsert.isPending} onClick={onClose}>
              {tc('cancel')}
            </Button>
            <Button type="submit" className="min-h-11" loading={upsert.isPending} data-testid="workload-capacity-save">
              {upsert.isPending ? t('workload.savingCapacity') : t('workload.saveCapacity')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface RebalanceValidationError {
  target: 'due' | 'estimate' | 'all';
  message: string;
}

export function RebalanceTaskDialog({
  task,
  seats,
  timeZone,
  today,
  canWrite,
  onClose,
  initialValidationError = null,
}: {
  task: ProjectWorkloadTaskItem;
  seats: readonly ProjectSeat[];
  timeZone: string;
  today: string;
  canWrite: boolean;
  onClose: () => void;
  initialValidationError?: RebalanceValidationError | null;
}) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const tc = useTranslations('common');
  const baseId = useId();
  const validationErrorId = fieldErrorId(`${baseId}-validation`);
  const initialSeat = task.assigneePositionId ?? '';
  const initialDueOn = task.due ? (task.dueDate ?? taskDueDay(task.due, timeZone)) : '';
  const initialEstimateText = task.estimatedMinutes === null ? '' : String(task.estimatedMinutes);

  const [seatId, setSeatId] = useState(initialSeat);
  const [dueOn, setDueOn] = useState(initialDueOn);
  const [estimateText, setEstimateText] = useState(initialEstimateText);
  const [validationError, setValidationError] = useState<RebalanceValidationError | null>(initialValidationError);

  const rebalance = useMutation(
    orpc.projects.rebalanceTask.mutationOptions({
      onSuccess: async () => {
        await refreshProjectQueries();
        onClose();
      },
    }),
  );

  const lockedByAgent = Boolean(task.checkedOut);
  const editable = canWrite && !lockedByAgent && !rebalance.isPending;
  const safeTitle = taskTitleText(task);
  const activeSeats = seats.filter((s) => s.status !== 'archived' || s.id === task.assigneePositionId);
  const seatInvalid = validationError?.target === 'all';
  const dueInvalid = validationError?.target === 'due' || validationError?.target === 'all';
  const estimateInvalid = validationError?.target === 'estimate' || validationError?.target === 'all';

  const shiftDuePlusWeek = () => {
    const base = dueOn.trim() && isCalendarDate(dueOn.trim()) ? dueOn.trim() : today;
    setDueOn(addLocalDateDays(base, 7));
    setValidationError(null);
  };

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!editable) return;
    if (hasInvalidDate(e.currentTarget)) {
      setValidationError({ target: 'due', message: t('timeline.invalidDateFormatError') });
      return;
    }

    const nextSeat = seatId || null;
    const prevSeat = task.assigneePositionId ?? null;
    const cleanDue = dueOn.trim();
    if (cleanDue && !isCalendarDate(cleanDue)) {
      setValidationError({ target: 'due', message: t('timeline.invalidDateFormatError') });
      return;
    }
    const parsedEstimate = parseTaskEstimateMinutes(estimateText);
    if (parsedEstimate === undefined) {
      setValidationError({ target: 'estimate', message: t('modals.taskEstimateInvalid') });
      return;
    }

    const seatChanged = nextSeat !== prevSeat;
    const dueChanged = cleanDue !== initialDueOn;
    const estimateChanged = parsedEstimate !== (task.estimatedMinutes ?? null);

    if (!seatChanged && !dueChanged && !estimateChanged) {
      setValidationError({ target: 'all', message: t('workload.rebalanceNoChange') });
      return;
    }

    setValidationError(null);
    rebalance.mutate({
      projectId: task.projectId,
      taskId: task.id,
      ...(seatChanged ? { assigneePositionId: nextSeat } : {}),
      ...(dueChanged ? { due: cleanDue ? taskDueFromDay(cleanDue, timeZone) : null } : {}),
      ...(estimateChanged
        ? {
            estimatedMinutes: parsedEstimate,
            expectedEstimatedMinutes: task.estimatedMinutes ?? null,
          }
        : {}),
      expectedRevision: task.revision,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !rebalance.isPending && onClose()}>
      <DialogContent closeLabel={tc('close')} data-testid="workload-rebalance-dialog">
        <DialogHeader>
          <DialogTitle>{canWrite ? t('workload.rebalanceDialogTitle') : t('workload.rebalanceViewTitle')}</DialogTitle>
          <DialogDescription>
            {t('workload.rebalanceDialogDescription', { title: safeTitle })}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} noValidate className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="outline">{t('workload.rebalanceProjectLabel', { name: task.projectName })}</Badge>
            <Badge variant="secondary">{tt(`status.${task.status}`)}</Badge>
          </div>

          {!canWrite && (
            <Alert>
              <AlertDescription>{t('workload.rebalanceReadOnlyNotice')}</AlertDescription>
            </Alert>
          )}
          {lockedByAgent && (
            <Alert className="border-warning/40 bg-warning/10">
              <AlertDescription>{t('workload.rebalanceCheckedOutNotice')}</AlertDescription>
            </Alert>
          )}
          {task.onLeaveConflict && (
            <Alert className="border-destructive/40 bg-destructive/10">
              <AlertDescription>{t('workload.rebalanceLeaveConflictNotice')}</AlertDescription>
            </Alert>
          )}
          {task.onHolidayConflict && (
            <Alert className="border-warning/40 bg-warning/10">
              <AlertDescription>{t('workload.rebalanceHolidayConflictNotice')}</AlertDescription>
            </Alert>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={`${baseId}-seat`}>{t('workload.rebalanceSeatLabel')}</Label>
            <NativeSelect
              id={`${baseId}-seat`}
              className="w-full [&>select]:min-h-11"
              disabled={!editable}
              aria-invalid={seatInvalid || undefined}
              aria-describedby={seatInvalid ? validationErrorId : undefined}
              value={seatId}
              onChange={(e) => {
                setSeatId(e.target.value);
                setValidationError(null);
              }}
              data-testid="workload-rebalance-seat"
            >
              <NativeSelectOption value="">{t('workload.rebalanceUnassignedOption')}</NativeSelectOption>
              {activeSeats.map((s) => (
                <NativeSelectOption key={s.id} value={s.id}>
                  {seatOptionLabel(s, t('modals.aiSeatSuffix'), t('modals.openSeatSuffix'))}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${baseId}-due`}>{t('workload.rebalanceDueLabel')}</Label>
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-40 flex-1">
                <DateInput
                  id={`${baseId}-due`}
                  disabled={!editable}
                  aria-invalid={dueInvalid || undefined}
                  aria-describedby={dueInvalid ? validationErrorId : undefined}
                  value={dueOn}
                  onChange={(next) => {
                    setDueOn(next);
                    setValidationError(null);
                  }}
                />
              </div>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 shrink-0"
                disabled={!editable}
                onClick={shiftDuePlusWeek}
                data-testid="workload-rebalance-shift-week"
              >
                {t('workload.rebalanceShiftWeek')}
              </Button>
              {dueOn && (
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11 shrink-0"
                  disabled={!editable}
                  onClick={() => {
                    setDueOn('');
                    setValidationError(null);
                  }}
                >
                  {t('workload.rebalanceClearDue')}
                </Button>
              )}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${baseId}-estimate`}>{t('workload.rebalanceEstimateLabel')}</Label>
            <Input
              id={`${baseId}-estimate`}
              type="number"
              min={PROJECT_TASK_ESTIMATE_MIN_MINUTES}
              max={PROJECT_TASK_ESTIMATE_MAX_MINUTES}
              step={15}
              inputMode="numeric"
              className="min-h-11"
              disabled={!editable}
              aria-invalid={estimateInvalid || undefined}
              aria-describedby={estimateInvalid ? validationErrorId : undefined}
              placeholder={t('workload.rebalanceEstimatePlaceholder')}
              value={estimateText}
              onChange={(e) => {
                setEstimateText(e.target.value);
                setValidationError(null);
              }}
              data-testid="workload-rebalance-estimate"
            />
            <div className="flex flex-wrap gap-1.5">
              {ESTIMATE_PRESETS.map((preset) => (
                <Button
                  key={preset.minutes}
                  type="button"
                  size="sm"
                  variant={estimateText === String(preset.minutes) ? 'secondary' : 'outline'}
                  className="min-h-11 px-3 tabular-nums"
                  disabled={!editable}
                  onClick={() => {
                    setEstimateText(String(preset.minutes));
                    setValidationError(null);
                  }}
                >
                  {t('workload.rebalanceEstimatePreset', { label: preset.label })}
                </Button>
              ))}
            </div>
          </div>

          {validationError && <ErrorText id={validationErrorId}>{validationError.message}</ErrorText>}
          {rebalance.error && <ErrorText>{errorMessage(rebalance.error)}</ErrorText>}

          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" className="min-h-11" disabled={rebalance.isPending} onClick={onClose}>
              {tc('cancel')}
            </Button>
            {canWrite && (
              <Button
                type="submit"
                className="min-h-11"
                disabled={lockedByAgent}
                loading={rebalance.isPending}
                data-testid="workload-rebalance-save"
              >
                {rebalance.isPending ? t('workload.rebalanceSaving') : t('workload.rebalanceSave')}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function WorkloadCellSummary({
  cell,
  member,
  onSelectTask,
}: {
  cell: ProjectWorkloadCell;
  member: ProjectWorkloadMemberRow;
  onSelectTask: (task: ProjectWorkloadTaskItem) => void;
}) {
  const t = useTranslations('projects');
  const effectiveCap = cell.effectiveWeeklyMinutes;
  const baseCap = member.capacity.weeklyMinutes;
  const capacityReduced = effectiveCap < baseCap;
  const pct = workloadUsagePct(cell.estimatedMinutes, effectiveCap);

  return (
    <div
      className={cn(
        'space-y-2 rounded-lg border bg-card p-2.5',
        cell.overloaded ? 'border-destructive/50' : 'border-border/70',
      )}
      data-testid={`workload-cell-${member.userId}-${cell.weekStart}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs tabular-nums">
        <span className="font-semibold text-foreground">
          {formatWorkloadHours(cell.estimatedMinutes)}h / {formatWorkloadHours(effectiveCap)}h
        </span>
        {cell.overloaded && (
          <Badge
            variant="destructive"
            title={cell.overloadReasons
              .map((r) => (r === 'minutes' ? t('workload.overloadedMinutesReason') : t('workload.overloadedTasksReason')))
              .join(', ')}
            data-testid={`workload-overloaded-badge-${member.userId}-${cell.weekStart}`}
          >
            {t('workload.overloadedBadge')}
          </Badge>
        )}
      </div>

      {(capacityReduced || cell.leaveDays > 0 || cell.holidayDays > 0) && (
        <div className="flex flex-wrap items-center gap-1 text-xs tabular-nums">
          {capacityReduced && (
            <Badge
              variant="outline"
              className="tabular-nums"
              data-testid={`workload-effective-cap-${member.userId}-${cell.weekStart}`}
            >
              {t('workload.effectiveVsBaseCapacity', {
                effective: formatWorkloadHours(effectiveCap),
                base: formatWorkloadHours(baseCap),
              })}
            </Badge>
          )}
          {cell.leaveDays > 0 && (
            <Badge
              variant="warning"
              className="tabular-nums"
              data-testid={`workload-leave-pill-${member.userId}-${cell.weekStart}`}
            >
              {t('workload.leaveDaysPill', { days: formatWorkloadDays(cell.leaveDays) })}
            </Badge>
          )}
          {cell.holidayDays > 0 && (
            <Badge
              variant="secondary"
              className="tabular-nums"
              data-testid={`workload-holiday-pill-${member.userId}-${cell.weekStart}`}
            >
              {t('workload.holidayDaysPill', { days: String(cell.holidayDays) })}
            </Badge>
          )}
        </div>
      )}

      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
        <div
          className={cn(
            'h-full rounded-full transition-all',
            cell.overloaded ? 'bg-destructive' : pct >= 85 ? 'bg-warning' : 'bg-primary',
          )}
          style={{ width: `${pct}%` }}
        />
      </div>

      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
        <span>
          {t('workload.statusBreakdown', {
            todo: String(cell.todoTasks),
            inProgress: String(cell.inProgressTasks),
            blocked: String(cell.blockedTasks),
          })}
        </span>
        {cell.loggedMinutes > 0 && (
          <span>{t('workload.loggedHoursLabel', { hours: formatWorkloadHours(cell.loggedMinutes) })}</span>
        )}
        {cell.storyPoints > 0 && <span>{t('workload.pointsLabel', { points: String(cell.storyPoints) })}</span>}
        {cell.unestimatedTasks > 0 && (
          <span>{t('workload.unestimatedHint', { count: String(cell.unestimatedTasks) })}</span>
        )}
      </div>

      {cell.tasks.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('workload.noTasksInCell')}</p>
      ) : (
        <div className="space-y-1.5">
          {cell.tasks.map((task) => (
            <WorkloadTaskPill key={task.id} task={task} onSelect={onSelectTask} />
          ))}
        </div>
      )}
    </div>
  );
}

function WorkloadAssistSection({
  assistState,
  canWriteTasks,
  applyingProposalId,
  applyError,
  onApply,
  onDismiss,
  onClose,
}: {
  assistState: ProjectWorkloadRebalanceAssistResult;
  canWriteTasks: boolean;
  applyingProposalId: string | null;
  applyError: unknown;
  onApply: (proposal: ProjectWorkloadRebalanceProposal) => void;
  onDismiss: (proposalId: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations('projects');
  const hasProposals = assistState.proposals.length > 0;
  const isDeterministic =
    hasProposals && (assistState.ai !== 'used' || assistState.proposals.every((p) => p.source === 'deterministic'));
  const deterministicBannerKey: 'off' | 'paused' | 'budget' | 'refused' | 'failed' | 'empty' =
    assistState.ai === 'off' ||
    assistState.ai === 'paused' ||
    assistState.ai === 'budget' ||
    assistState.ai === 'refused' ||
    assistState.ai === 'failed'
      ? assistState.ai
      : 'empty';
  const unavailableKey = assistState.ai === 'used' ? 'empty' : assistState.ai;

  return (
    <ProposalSurface
      as="section"
      proposed={hasProposals && !isDeterministic}
      aria-label={t('workload.assistTitle')}
      className="space-y-3"
      data-testid="workload-assist-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <CoworkerAttribution
          coworker="gm"
          title={t('workload.assistTitle')}
          titleAs="h3"
          badgeLabel={
            hasProposals
              ? isDeterministic
                ? t('workload.assistDeterministicBadge')
                : t('workload.assistProposalBadge')
              : undefined
          }
          badgeVariant={isDeterministic ? 'secondary' : 'proposal'}
          badgeTestId="workload-assist-badge"
          source={
            hasProposals
              ? isDeterministic
                ? t('workload.assistDeterministicSubtitle')
                : t('workload.assistSubtitle')
              : null
          }
          tag={hasProposals ? (isDeterministic ? 'rule' : 'ai') : null}
        />
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="min-h-11 shrink-0"
          onClick={onClose}
          data-testid="workload-assist-close"
        >
          <ProjectIcon name="remove" />
          {t('workload.assistClose')}
        </Button>
      </div>

      {applyError ? <ErrorText>{errorMessage(applyError)}</ErrorText> : null}

      {isDeterministic ? (
        <Alert data-testid="workload-assist-deterministic-banner">
          <AlertDescription data-testid={`workload-assist-deterministic-${deterministicBannerKey}`}>
            {t(`workload.assistDeterministicBanner.${deterministicBannerKey}` as never)}
          </AlertDescription>
        </Alert>
      ) : null}

      {!hasProposals ? (
        <Alert>
          <AlertDescription data-testid={`workload-assist-unavailable-${unavailableKey}`}>
            {t(`workload.assistUnavailable.${unavailableKey}` as never)}
          </AlertDescription>
        </Alert>
      ) : (
        <ul className="space-y-2.5">
          {assistState.proposals.map((proposal) => {
            const title = taskTitleText({ title: proposal.taskTitle, tainted: proposal.taskTainted });
            const hidden = taskTitleHidden({ title: proposal.taskTitle, tainted: proposal.taskTainted });
            const isApplying = applyingProposalId === proposal.proposalId;
            return (
              <li
                key={proposal.proposalId}
                className={cn(
                  'flex flex-col gap-3 rounded-lg border bg-background p-3 sm:flex-row sm:items-center sm:justify-between',
                  isDeterministic ? 'border-border' : 'border-dashed border-proposal/60',
                )}
                data-testid={`workload-assist-proposal-${proposal.taskId}`}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={isDeterministic ? 'secondary' : 'proposal'}>
                      {isDeterministic ? t('workload.assistDeterministicBadge') : t('workload.assistProposalBadge')}
                    </Badge>
                    <Badge variant="outline">{t(`workload.assistMoveKind.${proposal.moveKind}` as never)}</Badge>
                    {proposal.resolvesLeaveConflict && (
                      <Badge variant="warning" data-testid={`workload-assist-conflict-leave-${proposal.taskId}`}>
                        {t('workload.assistAvoidLeaveBadge')}
                      </Badge>
                    )}
                    {proposal.resolvesHolidayConflict && (
                      <Badge variant="warning" data-testid={`workload-assist-conflict-holiday-${proposal.taskId}`}>
                        {t('workload.assistAvoidHolidayBadge')}
                      </Badge>
                    )}
                    <span className="text-xs text-muted-foreground">{proposal.projectName}</span>
                  </div>
                  <p className="font-medium text-foreground">
                    {title}
                    {hidden && (
                      <span className="ml-1 text-xs font-normal text-warning">
                        ({hidden})
                      </span>
                    )}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground tabular-nums">
                    {proposal.targetAssigneeLabel && (
                      <span>{t('workload.assistMoveAssignee', { seat: proposal.targetAssigneeLabel })}</span>
                    )}
                    {proposal.proposedDue && (
                      <span>{t('workload.assistShiftDue', { date: formatShortDayMonth(proposal.proposedDue) })}</span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">{proposal.reason}</p>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {canWriteTasks && (
                    <Button
                      type="button"
                      size="sm"
                      className="min-h-11"
                      disabled={applyingProposalId !== null}
                      loading={isApplying}
                      onClick={() => onApply(proposal)}
                      data-testid={`workload-assist-apply-${proposal.taskId}`}
                    >
                      <ProjectIcon name="check" />
                      {isApplying ? t('workload.assistApplying') : t('workload.assistApply')}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    disabled={applyingProposalId !== null}
                    onClick={() => onDismiss(proposal.proposalId)}
                    data-testid={`workload-assist-dismiss-${proposal.taskId}`}
                  >
                    <ProjectIcon name="remove" />
                    {t('workload.assistDismiss')}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </ProposalSurface>
  );
}

export function ProjectWorkloadView({
  slug,
  summary,
  horizon,
  selectedProjectId,
  onHorizonChange,
  onNavigateWeek,
  onResetToday,
  onProjectChange,
  initialAssistState = null,
}: {
  slug: string;
  summary: ProjectWorkloadSummary;
  horizon: ProjectWorkloadHorizon;
  selectedProjectId: string;
  onHorizonChange: (next: ProjectWorkloadHorizon) => void;
  onNavigateWeek: (direction: -1 | 1) => void;
  onResetToday: () => void;
  onProjectChange: (projectId: string) => void;
  initialAssistState?: ProjectWorkloadRebalanceAssistResult | null;
}) {
  const t = useTranslations('projects');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [unscheduledOpen, setUnscheduledOpen] = useState(false);
  const [editingCapacityFor, setEditingCapacityFor] = useState<ProjectWorkloadMemberRow | null>(null);
  const [rebalancingTask, setRebalancingTask] = useState<ProjectWorkloadTaskItem | null>(null);
  const [assistState, setAssistState] = useState<ProjectWorkloadRebalanceAssistResult | null>(initialAssistState);
  const [applyingProposalId, setApplyingProposalId] = useState<string | null>(null);
  const [assistNotice, setAssistNotice] = useState<string | null>(null);
  const [assistError, setAssistError] = useState<unknown>(null);
  const [exportStatus, setExportStatus] = useState<{ count: number; truncated: boolean } | null>(null);
  const assistEpochRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      assistEpochRef.current += 1;
    };
  }, []);

  const filterInput = {
    horizon,
    weekStart: summary.window.startDate,
    ...(selectedProjectId ? { projectId: selectedProjectId } : {}),
    timeZone: summary.timeZone,
  };

  const assistMutation = useMutation(orpc.projects.workloadRebalanceAssist.mutationOptions());

  const applyProposalMutation = useMutation(
    orpc.projects.rebalanceTask.mutationOptions({
      onSettled: () => {
        if (mountedRef.current) setApplyingProposalId(null);
      },
    }),
  );

  const exportCsvMutation = useMutation(
    orpc.projects.exportWorkloadCsv.mutationOptions({
      onSuccess: (file) => {
        saveTimeCsvFile(file.filename, file.csv);
        setExportStatus({ count: file.rowCount, truncated: file.truncated });
      },
    }),
  );

  const clearTransientOverlays = () => {
    assistEpochRef.current += 1;
    assistMutation.reset();
    applyProposalMutation.reset();
    setAssistError(null);
    setAssistState(null);
    setAssistNotice(null);
    setExportStatus(null);
  };

  const handleRequestAssist = async () => {
    applyProposalMutation.reset();
    setAssistError(null);
    if (!summary.canWriteTasks) {
      setAssistState({ ai: 'forbidden', proposals: [] });
      return;
    }
    if (assistMutation.isPending) return;
    const epoch = assistEpochRef.current;
    try {
      const res = await assistMutation.mutateAsync({ ...filterInput, language: locale });
      if (!mountedRef.current || epoch !== assistEpochRef.current) return;
      setAssistNotice(null);
      setAssistState(res);
    } catch (err) {
      if (!mountedRef.current || epoch !== assistEpochRef.current) return;
      setAssistError(err);
    }
  };

  const handleApplyProposal = async (proposal: ProjectWorkloadRebalanceProposal) => {
    if (!summary.canWriteTasks || applyingProposalId !== null) return;
    const epoch = assistEpochRef.current;
    setApplyingProposalId(proposal.proposalId);
    try {
      await applyProposalMutation.mutateAsync({
        projectId: proposal.projectId,
        taskId: proposal.taskId,
        ...(proposal.targetAssigneePositionId !== null
          ? { assigneePositionId: proposal.targetAssigneePositionId }
          : {}),
        ...(proposal.proposedDue !== null ? { due: taskDueFromDay(proposal.proposedDue, summary.timeZone) } : {}),
        expectedRevision: proposal.revision,
        idempotencyKey: crypto.randomUUID(),
      });
      if (mountedRef.current && epoch === assistEpochRef.current) {
        setAssistState((prev) => {
          if (!prev) return prev;
          const remaining = removeWorkloadProposal(prev.proposals, proposal.taskId);
          return remaining.length === 0 ? null : { ...prev, proposals: remaining };
        });
        setAssistNotice(t('workload.assistAppliedNotice'));
      }
      await refreshProjectQueries();
    } catch {
      // Error surfaced via applyProposalMutation.error unless cleared by clearTransientOverlays().
    }
  };

  const handleDismissProposal = (proposalId: string) => {
    applyProposalMutation.reset();
    setAssistState((prev) => {
      if (!prev) return prev;
      const remaining = removeWorkloadProposal(prev.proposals, proposalId);
      return remaining.length === 0 ? null : { ...prev, proposals: remaining };
    });
  };

  const overdueHint = t('workload.colOverdueHint');

  return (
    <div className="space-y-4" data-testid="project-workload-panel">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold tracking-tight text-foreground">{t('workload.title')}</h2>
            <Badge
              variant={summary.hrSyncStatus === 'synced' ? 'secondary' : 'outline'}
              data-testid="workload-hr-sync-badge"
              data-hr-sync-status={summary.hrSyncStatus}
            >
              {summary.hrSyncStatus === 'synced'
                ? t('workload.hrSyncSynced')
                : summary.hrSyncStatus === 'self_only'
                  ? t('workload.hrSyncSelfOnly')
                  : t('workload.hrSyncHolidayOnly')}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('workload.subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border bg-card p-0.5" role="group" aria-label={t('workload.horizonLabel')}>
            {PROJECT_WORKLOAD_HORIZONS.map((h) => (
              <Button
                key={h}
                type="button"
                size="sm"
                variant={horizon === h ? 'secondary' : 'ghost'}
                className="min-h-11 px-3"
                aria-pressed={horizon === h}
                onClick={() => {
                  clearTransientOverlays();
                  onHorizonChange(h);
                }}
                data-testid={`workload-horizon-${h}`}
              >
                {t(`workload.horizon${h}` as never)}
              </Button>
            ))}
          </div>

          <div className="inline-flex items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 px-3"
              aria-label={t('workload.prevPeriod')}
              onClick={() => {
                clearTransientOverlays();
                onNavigateWeek(-1);
              }}
              data-testid="workload-prev-week"
            >
              <ProjectIcon name="back" />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 px-3"
              onClick={() => {
                clearTransientOverlays();
                onResetToday();
              }}
              data-testid="workload-today"
            >
              {t('workload.today')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 px-3"
              aria-label={t('workload.nextPeriod')}
              onClick={() => {
                clearTransientOverlays();
                onNavigateWeek(1);
              }}
              data-testid="workload-next-week"
            >
              <ProjectIcon name="back" className="rotate-180" />
            </Button>
          </div>

          <NativeSelect
            aria-label={t('workload.projectFilterLabel')}
            className="w-full sm:w-56 [&>select]:min-h-11"
            value={selectedProjectId}
            onChange={(e) => {
              clearTransientOverlays();
              onProjectChange(e.target.value);
            }}
            data-testid="workload-project-filter"
          >
            <NativeSelectOption value="">{t('workload.allProjects')}</NativeSelectOption>
            {summary.projects.map((p) => (
              <NativeSelectOption key={p.id} value={p.id}>
                {p.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>

          <Button
            type="button"
            size="sm"
            variant={unscheduledOpen ? 'secondary' : 'outline'}
            className="min-h-11 tabular-nums"
            aria-expanded={unscheduledOpen}
            onClick={() => setUnscheduledOpen((prev) => !prev)}
            data-testid="workload-unscheduled-toggle"
          >
            <ProjectIcon name="calendar" />
            {t('workload.unscheduledToggle', { count: String(summary.unscheduled.totalCount) })}
          </Button>

          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 border-proposal/50 text-proposal hover:bg-proposal/10"
            loading={assistMutation.isPending}
            disabled={assistMutation.isPending}
            onClick={() => {
              void handleRequestAssist();
            }}
            data-testid="workload-ai-propose"
          >
            <NavIcon name="appAi" className="size-4 text-proposal" />
            {assistMutation.isPending ? t('workload.assistProposing') : t('workload.assistPropose')}
          </Button>

          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            loading={exportCsvMutation.isPending}
            disabled={exportCsvMutation.isPending}
            onClick={() => {
              if (exportCsvMutation.isPending) return;
              exportCsvMutation.mutate(filterInput);
            }}
            data-testid="workload-export-csv"
          >
            <ProjectIcon name="download" />
            {exportCsvMutation.isPending ? t('workload.exportingCsv') : t('workload.exportCsv')}
          </Button>
        </div>
      </div>

      {assistError ? <ErrorText>{errorMessage(assistError)}</ErrorText> : null}
      {exportCsvMutation.error ? <ErrorText>{errorMessage(exportCsvMutation.error)}</ErrorText> : null}
      {assistNotice ? (
        <Alert className="border-success/40 bg-success/10">
          <AlertDescription data-testid="workload-assist-applied-notice">{assistNotice}</AlertDescription>
        </Alert>
      ) : null}
      {exportStatus ? (
        <p className="text-xs text-muted-foreground tabular-nums" data-testid="workload-export-status">
          {exportStatus.truncated
            ? t('workload.exportCsvTruncated', { count: String(exportStatus.count) })
            : t('workload.exportCsvDone', { count: String(exportStatus.count) })}
        </p>
      ) : null}
      {assistState ? (
        <WorkloadAssistSection
          assistState={assistState}
          canWriteTasks={summary.canWriteTasks}
          applyingProposalId={applyingProposalId}
          applyError={applyProposalMutation.error}
          onApply={(proposal) => {
            void handleApplyProposal(proposal);
          }}
          onDismiss={handleDismissProposal}
          onClose={() => {
            assistEpochRef.current += 1;
            applyProposalMutation.reset();
            setAssistError(null);
            setAssistState(null);
          }}
        />
      ) : null}

      {summary.totals.hiddenByEntityCount > 0 && (
        <Alert>
          <AlertDescription>
            {t('detail.hiddenEntitiesBanner', { count: String(summary.totals.hiddenByEntityCount) })}
          </AlertDescription>
        </Alert>
      )}
      {summary.truncated && (
        <p className="text-xs text-muted-foreground">
          {t('workload.truncatedNotice', { count: String(PROJECT_WORKLOAD_TASKS_LIMIT) })}
        </p>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" data-testid="workload-kpi-strip">
        <Card padding="sm">
          <p className="text-xs text-muted-foreground">{t('workload.kpiOverloaded')}</p>
          <p className={cn('mt-1 text-xl font-semibold tabular-nums', summary.totals.overloadedMembersCount > 0 ? 'text-destructive' : 'text-foreground')}>
            {summary.totals.overloadedMembersCount}
          </p>
        </Card>
        <Card padding="sm">
          <p className="text-xs text-muted-foreground">{t('workload.kpiOverdue')}</p>
          <p className={cn('mt-1 text-xl font-semibold tabular-nums', summary.totals.overdueTasks > 0 ? 'text-destructive' : 'text-foreground')}>
            {summary.totals.overdueTasks}
          </p>
        </Card>
        <Card padding="sm">
          <p className="text-xs text-muted-foreground">{t('workload.kpiBlocked')}</p>
          <p className={cn('mt-1 text-xl font-semibold tabular-nums', summary.totals.blockedTasks > 0 ? 'text-warning' : 'text-foreground')}>
            {summary.totals.blockedTasks}
          </p>
        </Card>
        <Card padding="sm">
          <p className="text-xs text-muted-foreground">{t('workload.kpiUnassigned')}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
            {summary.totals.unassignedTasks}
          </p>
        </Card>
        <Card padding="sm" className="col-span-2 sm:col-span-1">
          <p className="text-xs text-muted-foreground">{t('workload.kpiEstimatedLogged')}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
            {formatWorkloadHours(summary.totals.estimatedMinutesInWindow)}h / {formatWorkloadHours(summary.totals.loggedMinutesInWindow)}h
          </p>
        </Card>
      </div>

      {unscheduledOpen && (
        <Card padding="md" className="space-y-3" data-testid="workload-unscheduled-drawer">
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold text-foreground">{t('workload.unscheduledTitle')}</h3>
            <p className="text-xs text-muted-foreground">{t('workload.unscheduledHint')}</p>
          </div>
          {summary.unscheduled.tasks.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('workload.unscheduledEmpty')}</p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {summary.unscheduled.tasks.map((task) => (
                <WorkloadTaskPill key={task.id} task={task} onSelect={setRebalancingTask} />
              ))}
            </div>
          )}
        </Card>
      )}

      {summary.members.length === 0 ? (
        <Empty title={t('workload.noMembers')} hint="" />
      ) : (
        <>
          <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
            <Table role="grid" aria-label={t('workload.gridLabel')}>
              <TableHeader>
                <TableRow>
                  <TableHead className="min-w-56">{t('workload.colMember')}</TableHead>
                  <TableHead
                    className="w-36"
                    title={overdueHint}
                    aria-label={`${t('workload.colOverdue')}. ${overdueHint}`}
                  >
                    {t('workload.colOverdue')}
                  </TableHead>
                  {summary.window.weeks.map((week) => {
                    const weekHolidays = summarizeWeekHolidays(summary.window.holidays, week.weekStart, week.weekEnd);
                    return (
                      <TableHead key={week.weekStart} className="min-w-60 align-top tabular-nums">
                        <div>{t('workload.weekLabel', { week: String(week.isoWeek) })}</div>
                        <div className="text-xs font-normal text-muted-foreground">
                          {t('workload.weekRange', {
                            start: formatShortDayMonth(week.weekStart),
                            end: formatShortDayMonth(week.weekEnd),
                          })}
                        </div>
                        {weekHolidays.length > 0 && (
                          <div className="mt-1 flex flex-wrap gap-1">
                            {weekHolidays.map((h) => (
                              <Badge
                                key={h.key}
                                variant={h.kind === 'holiday' ? 'warning' : 'secondary'}
                                className="max-w-full whitespace-normal text-left text-xs font-normal"
                                data-testid={`workload-week-holiday-${h.dates[0]}`}
                              >
                                {h.kind === 'holiday'
                                  ? t('workload.weekHolidayBadge', { date: h.dateRangeLabel, name: h.name })
                                  : t('workload.weekCompensatoryBadge', { date: h.dateRangeLabel, name: h.name })}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </TableHead>
                    );
                  })}
                </TableRow>
              </TableHeader>
              <TableBody>
                {summary.members.map((member) => {
                  const name = memberLabel(member);
                  const capHours = formatWorkloadHours(member.capacity.weeklyMinutes);
                  const capLabel = member.capacity.maxActiveTasks === null
                    ? t('workload.capacityNoTaskCapHint', { hours: capHours })
                    : member.capacity.hasOverride
                      ? t('workload.capacityCustomHint', { hours: capHours, tasks: String(member.capacity.maxActiveTasks) })
                      : t('workload.capacityDefaultHint', { hours: capHours, tasks: String(member.capacity.maxActiveTasks) });

                  return (
                    <TableRow key={member.userId} data-testid={`workload-member-row-${member.userId}`}>
                      <TableCell className="align-top">
                        <div className="space-y-1.5">
                          <div className="font-medium text-foreground">{name}</div>
                          {member.positionTitles.length > 0 && (
                            <p className="text-xs text-muted-foreground">{member.positionTitles.join(', ')}</p>
                          )}
                          <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums text-muted-foreground">
                            <span>{capLabel}</span>
                            {member.unscheduledCount > 0 && (
                              <Badge variant="outline">
                                {t('workload.unscheduledCountChip', { count: String(member.unscheduledCount) })}
                              </Badge>
                            )}
                          </div>
                          {member.capacity.canEdit && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11"
                              aria-label={t('workload.editCapacityOf', { name })}
                              onClick={() => setEditingCapacityFor(member)}
                              data-testid={`workload-edit-capacity-${member.userId}`}
                            >
                              <ProjectIcon name="edit" />
                              {t('workload.editCapacity')}
                            </Button>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="align-top">
                        {member.overdue.openTasks === 0 ? (
                          <span className="text-xs text-muted-foreground tabular-nums">0</span>
                        ) : (
                          <div className="space-y-1.5">
                            <Badge
                              variant="destructive"
                              className="tabular-nums"
                              title={overdueHint}
                              aria-label={`${t('workload.overdueCountChip', { count: String(member.overdue.openTasks) })}. ${overdueHint}`}
                            >
                              {t('workload.overdueCountChip', { count: String(member.overdue.openTasks) })}
                            </Badge>
                            {member.overdue.tasks.map((task) => (
                              <WorkloadTaskPill key={task.id} task={task} compact onSelect={setRebalancingTask} />
                            ))}
                          </div>
                        )}
                      </TableCell>
                      {member.weeks.map((cell) => (
                        <TableCell key={cell.weekStart} className="align-top">
                          <WorkloadCellSummary cell={cell} member={member} onSelectTask={setRebalancingTask} />
                        </TableCell>
                      ))}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>

          <div className="space-y-3 md:hidden" data-testid="workload-mobile-cards">
            {summary.members.map((member) => {
              const name = memberLabel(member);
              const capHours = formatWorkloadHours(member.capacity.weeklyMinutes);
              const capLabel = member.capacity.maxActiveTasks === null
                ? t('workload.capacityNoTaskCapHint', { hours: capHours })
                : member.capacity.hasOverride
                  ? t('workload.capacityCustomHint', { hours: capHours, tasks: String(member.capacity.maxActiveTasks) })
                  : t('workload.capacityDefaultHint', { hours: capHours, tasks: String(member.capacity.maxActiveTasks) });
              return (
                <Card key={member.userId} padding="md" className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="truncate font-semibold text-foreground">{name}</h3>
                      {member.positionTitles.length > 0 && (
                        <p className="text-xs text-muted-foreground">{member.positionTitles.join(', ')}</p>
                      )}
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                        <span>{capLabel}</span>
                        {member.unscheduledCount > 0 && (
                          <Badge variant="outline">
                            {t('workload.unscheduledCountChip', { count: String(member.unscheduledCount) })}
                          </Badge>
                        )}
                      </div>
                    </div>
                    {member.capacity.canEdit && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 shrink-0"
                        aria-label={t('workload.editCapacityOf', { name })}
                        onClick={() => setEditingCapacityFor(member)}
                      >
                        {t('workload.editCapacity')}
                      </Button>
                    )}
                  </div>

                  {member.overdue.openTasks > 0 && (
                    <div className="space-y-1.5">
                      <Badge
                        variant="destructive"
                        className="tabular-nums"
                        title={overdueHint}
                        aria-label={`${t('workload.overdueCountChip', { count: String(member.overdue.openTasks) })}. ${overdueHint}`}
                      >
                        {t('workload.overdueCountChip', { count: String(member.overdue.openTasks) })}
                      </Badge>
                      {member.overdue.tasks.map((task) => (
                        <WorkloadTaskPill key={task.id} task={task} onSelect={setRebalancingTask} />
                      ))}
                    </div>
                  )}

                  <div className="space-y-2">
                    {member.weeks.map((cell, idx) => {
                      const week = summary.window.weeks[idx];
                      const weekHolidays = week
                        ? summarizeWeekHolidays(summary.window.holidays, week.weekStart, week.weekEnd)
                        : [];
                      return (
                        <div key={cell.weekStart} className="space-y-1">
                          {week && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <p className="text-xs font-medium text-muted-foreground tabular-nums">
                                {t('workload.weekLabel', { week: String(week.isoWeek) })} ({formatShortDayMonth(week.weekStart)} - {formatShortDayMonth(week.weekEnd)})
                              </p>
                              {weekHolidays.map((h) => (
                                <Badge
                                  key={h.key}
                                  variant={h.kind === 'holiday' ? 'warning' : 'secondary'}
                                  className="text-xs font-normal"
                                >
                                  {h.kind === 'holiday'
                                    ? t('workload.weekHolidayBadge', { date: h.dateRangeLabel, name: h.name })
                                    : t('workload.weekCompensatoryBadge', { date: h.dateRangeLabel, name: h.name })}
                                </Badge>
                              ))}
                            </div>
                          )}
                          <WorkloadCellSummary cell={cell} member={member} onSelectTask={setRebalancingTask} />
                        </div>
                      );
                    })}
                  </div>
                </Card>
              );
            })}
          </div>
        </>
      )}

      <Card padding="md" className="space-y-3" data-testid="workload-unassigned-section">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              {t('workload.unassignedTitle')} ({summary.unassigned.totalOpenTasks})
            </h3>
            <p className="text-xs text-muted-foreground">{t('workload.unassignedHint')}</p>
          </div>
          {summary.unassigned.overdueCount > 0 && (
            <Badge
              variant="destructive"
              className="tabular-nums"
              title={overdueHint}
              aria-label={`${t('workload.overdueCountChip', { count: String(summary.unassigned.overdueCount) })}. ${overdueHint}`}
            >
              {t('workload.overdueCountChip', { count: String(summary.unassigned.overdueCount) })}
            </Badge>
          )}
        </div>
        {summary.unassigned.tasks.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('workload.unassignedEmpty')}</p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {summary.unassigned.tasks.map((task) => (
              <WorkloadTaskPill key={task.id} task={task} onSelect={setRebalancingTask} />
            ))}
          </div>
        )}
      </Card>

      {summary.aiAgents.length > 0 && (
        <Card padding="md" className="space-y-3" data-testid="workload-ai-agents-strip">
          <div>
            <h3 className="text-sm font-semibold text-foreground">{t('workload.aiAgentsTitle')}</h3>
            <p className="text-xs text-muted-foreground">{t('workload.aiAgentsHint')}</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {summary.aiAgents.map((agent) => (
              <div key={agent.positionId} className="space-y-1.5 rounded-lg border bg-muted/20 p-3 text-xs tabular-nums">
                <div className="flex items-center justify-between gap-2 font-medium text-foreground">
                  <span className="inline-flex items-center gap-1.5 truncate">
                    <ProjectIcon name="bot" className="size-3.5" />
                    {agent.positionTitle}
                  </span>
                  <Badge variant="secondary">{agent.openTasks}</Badge>
                </div>
                {agent.tasks.slice(0, 3).map((task) => (
                  <div key={task.id} className="flex items-center justify-between gap-2 text-muted-foreground">
                    <Link
                      to="/o/$slug/projects/$id"
                      params={{ slug, id: task.projectId }}
                      className="truncate hover:underline"
                    >
                      {taskTitleText(task)}
                    </Link>
                    {task.estimatedMinutes !== null && (
                      <span>{t('workload.estimateTag', { hours: formatWorkloadHours(task.estimatedMinutes) })}</span>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </Card>
      )}

      {editingCapacityFor && (
        <MemberCapacityDialog
          member={editingCapacityFor}
          onClose={() => setEditingCapacityFor(null)}
        />
      )}

      {rebalancingTask && (
        <RebalanceTaskDialog
          task={rebalancingTask}
          seats={summary.seats}
          timeZone={summary.timeZone}
          today={summary.today}
          canWrite={summary.canWriteTasks}
          onClose={() => setRebalancingTask(null)}
        />
      )}
    </div>
  );
}

export function ProjectWorkloadPanel({ orgSlug }: { orgSlug: string }) {
  const timeZone = browserTimeZone();
  const [horizon, setHorizon] = useState<ProjectWorkloadHorizon>('2w');
  const [weekStart, setWeekStart] = useState<string | undefined>(undefined);
  const [selectedProjectId, setSelectedProjectId] = useState('');

  const query = useQuery(
    orpc.projects.workloadSummary.queryOptions({
      input: {
        horizon,
        ...(weekStart ? { weekStart } : {}),
        ...(selectedProjectId ? { projectId: selectedProjectId } : {}),
        timeZone,
      },
    }),
  );

  if (query.isPending) {
    return <ListSkeleton />;
  }
  if (query.error || !query.data) {
    return <ErrorText>{errorMessage(query.error)}</ErrorText>;
  }

  return (
    <ProjectWorkloadView
      slug={orgSlug}
      summary={query.data}
      horizon={horizon}
      selectedProjectId={selectedProjectId}
      onHorizonChange={setHorizon}
      onNavigateWeek={(dir) => setWeekStart((prev) => shiftWorkloadAnchor(prev ?? query.data.window.startDate, horizon, dir))}
      onResetToday={() => setWeekStart(undefined)}
      onProjectChange={setSelectedProjectId}
    />
  );
}
