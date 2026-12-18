// SPDX-License-Identifier: AGPL-3.0-only
// Team weekly workload grid, capacity editor, and 1-click rebalance dialog (/$slug/projects?tab=workload, #2602, #5461).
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
  type ProjectWorkloadRebalanceProposalImpact,
  type ProjectWorkloadSummary,
  type ProjectWorkloadTaskItem,
  type ProjectWorkloadWeekBucket,
} from '@ludy/kernel-contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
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
import {
  ProjectWorkloadHeatmap,
  WORKLOAD_DRAG_MIME,
  WorkloadCellDrillDownDrawer,
  WorkloadTaskPill,
} from './projects/project-workload-heatmap.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { Empty, ErrorText, FieldError, ListSkeleton, fieldControl, fieldErrorId } from './ui.tsx';
import { taskDueDay, taskDueFromDay } from '../lib/agents.ts';
import { errorMessage, orpc } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import { captureCurrentOrg, isSameOrgContext } from '../lib/project-optimistic.ts';
import { addLocalDateDays } from '../lib/project-timeline.ts';
import { saveTimeCsvFile } from '../lib/projects-time.ts';
import {
  evaluateWorkloadDrop,
  filterWorkloadMembers,
  formatShortDayMonth,
  formatWorkloadDays,
  formatWorkloadHours,
  isWorkloadStaleRevisionError,
  parseMaxActiveTasks,
  parseTaskEstimateMinutes,
  parseWeeklyHoursToMinutes,
  readWorkloadUrlParams,
  removeWorkloadProposal,
  removeWorkloadProposals,
  shiftWorkloadAnchor,
  summarizeWeekHolidays,
  workloadUsagePct,
  type ProjectWorkloadQuickFilter,
  type ProjectWorkloadViewMode,
  type WorkloadDropConfirmReason,
} from '../lib/projects-workload.ts';
import { taskTitleHidden, taskTitleText } from '../lib/task-title.ts';

const ESTIMATE_PRESETS = [
  { minutes: 30, label: '30m' },
  { minutes: 60, label: '1h' },
  { minutes: 120, label: '2h' },
  { minutes: 240, label: '4h' },
  { minutes: 480, label: '8h' },
] as const;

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
  initialSeatId,
  initialDueDate,
  dropConfirmationNotice = null,
}: {
  task: ProjectWorkloadTaskItem;
  seats: readonly ProjectSeat[];
  timeZone: string;
  today: string;
  canWrite: boolean;
  onClose: () => void;
  initialValidationError?: RebalanceValidationError | null | undefined;
  initialSeatId?: string | null | undefined;
  initialDueDate?: string | null | undefined;
  dropConfirmationNotice?: string | null | undefined;
}) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const tc = useTranslations('common');
  const queryClient = useQueryClient();
  const baseId = useId();
  const validationErrorId = fieldErrorId(`${baseId}-validation`);
  const prevSeat = task.assigneePositionId ?? null;
  const prevDueOn = task.due ? (task.dueDate ?? taskDueDay(task.due, timeZone)) : '';
  const initialSeat = initialSeatId !== undefined ? (initialSeatId ?? '') : (prevSeat ?? '');
  const initialDueOn = initialDueDate !== undefined ? (initialDueDate ?? '') : prevDueOn;
  const initialEstimateText = task.estimatedMinutes === null ? '' : String(task.estimatedMinutes);

  const [seatId, setSeatId] = useState(initialSeat);
  const [dueOn, setDueOn] = useState(initialDueOn);
  const [estimateText, setEstimateText] = useState(initialEstimateText);
  const [validationError, setValidationError] = useState<RebalanceValidationError | null>(initialValidationError);
  const submitGuardRef = useRef<{ originOrg: string | null; originEpoch: number } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const rebalance = useMutation(
    orpc.projects.rebalanceTask.mutationOptions({
      onSuccess: async () => {
        const guard = submitGuardRef.current;
        const stale =
          guard !== null &&
          (!isSameOrgContext(guard.originOrg) || getCacheEpoch(queryClient) !== guard.originEpoch);
        if (!stale) {
          await refreshProjectQueries();
        }
        if (mountedRef.current) onClose();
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
    const dueChanged = cleanDue !== prevDueOn;
    const estimateChanged = parsedEstimate !== (task.estimatedMinutes ?? null);

    if (!seatChanged && !dueChanged && !estimateChanged) {
      setValidationError({ target: 'all', message: t('workload.rebalanceNoChange') });
      return;
    }

    setValidationError(null);
    submitGuardRef.current = {
      originOrg: captureCurrentOrg(),
      originEpoch: getCacheEpoch(queryClient),
    };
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

          {dropConfirmationNotice && (
            <Alert className="border-warning/40 bg-warning/10" data-testid="workload-rebalance-drop-notice">
              <AlertDescription>{dropConfirmationNotice}</AlertDescription>
            </Alert>
          )}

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
  week,
  canWriteTasks,
  draggingTaskId,
  onSelectTask,
  onDragStartTask,
  onDragEndTask,
  onDropTaskOnCell,
}: {
  cell: ProjectWorkloadCell;
  member: ProjectWorkloadMemberRow;
  week?: ProjectWorkloadWeekBucket | undefined;
  canWriteTasks: boolean;
  draggingTaskId: string | null;
  onSelectTask: (task: ProjectWorkloadTaskItem) => void;
  onDragStartTask: (task: ProjectWorkloadTaskItem) => void;
  onDragEndTask: () => void;
  onDropTaskOnCell?:
    | ((
        taskId: string,
        member: ProjectWorkloadMemberRow,
        cell: ProjectWorkloadCell,
        week: ProjectWorkloadWeekBucket,
      ) => void)
    | undefined;
}) {
  const t = useTranslations('projects');
  const [dragOver, setDragOver] = useState(false);
  const effectiveCap = cell.effectiveWeeklyMinutes;
  const baseCap = member.capacity.weeklyMinutes;
  const capacityReduced = effectiveCap < baseCap;
  const pct = workloadUsagePct(cell.estimatedMinutes, effectiveCap);

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!canWriteTasks || !week || !onDropTaskOnCell) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    setDragOver(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null;
    if (next && typeof e.currentTarget.contains === 'function' && e.currentTarget.contains(next)) {
      return;
    }
    setDragOver(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (!canWriteTasks || !week || !onDropTaskOnCell) return;
    const droppedId =
      e.dataTransfer?.getData(WORKLOAD_DRAG_MIME) ||
      e.dataTransfer?.getData('text/plain') ||
      draggingTaskId ||
      '';
    if (!droppedId) return;
    onDropTaskOnCell(droppedId, member, cell, week);
  };

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={cn(
        'space-y-2 rounded-lg border bg-card p-2.5',
        cell.overloaded ? 'border-destructive/50' : 'border-border/70',
        dragOver && 'ring-2 ring-primary',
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
            <WorkloadTaskPill
              key={task.id}
              task={task}
              canDrag={canWriteTasks}
              onSelect={onSelectTask}
              onDragStartTask={onDragStartTask}
              onDragEndTask={onDragEndTask}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ProposalImpactChips({
  taskId,
  impact,
  testIdPrefix = 'workload-assist-impact',
}: {
  taskId: string;
  impact: ProjectWorkloadRebalanceProposalImpact;
  testIdPrefix?: string | undefined;
}) {
  const t = useTranslations('projects');
  const hasFrom = impact.fromPctBefore !== null && impact.fromPctAfter !== null;
  const hasTo = impact.toPctBefore !== null && impact.toPctAfter !== null;
  if (!hasFrom && !hasTo) return null;

  const sameMemberDifferentWeeks = Boolean(
    impact.fromMemberLabel &&
      impact.toMemberLabel &&
      impact.fromMemberLabel === impact.toMemberLabel &&
      impact.fromWeekStart &&
      impact.toWeekStart &&
      impact.fromWeekStart !== impact.toWeekStart,
  );

  const fromVariant =
    hasFrom && impact.fromPctAfter! < impact.fromPctBefore!
      ? impact.fromPctAfter! <= 100
        ? 'success'
        : 'warning'
      : 'outline';
  const toVariant =
    hasTo && impact.toPctAfter! > 100
      ? 'destructive'
      : hasTo && impact.toPctAfter! >= 80
        ? 'warning'
        : 'secondary';

  const formatChip = (
    label: string | null,
    weekStart: string | null,
    before: number,
    after: number,
  ): string => {
    if (sameMemberDifferentWeeks && label && weekStart) {
      return t('workload.assistImpactChipWithWeek', {
        label,
        week: formatShortDayMonth(weekStart),
        before: String(before),
        after: String(after),
      });
    }
    if (label) {
      return t('workload.assistImpactChip', {
        label,
        before: String(before),
        after: String(after),
      });
    }
    return t('workload.assistImpactChipAnonymous', {
      before: String(before),
      after: String(after),
    });
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs tabular-nums" data-testid={`${testIdPrefix}-${taskId}`}>
      {hasFrom && (
        <Badge variant={fromVariant} className="tabular-nums" data-testid={`${testIdPrefix}-from-${taskId}`}>
          {formatChip(impact.fromMemberLabel, impact.fromWeekStart, impact.fromPctBefore!, impact.fromPctAfter!)}
        </Badge>
      )}
      {hasTo && (
        <Badge variant={toVariant} className="tabular-nums" data-testid={`${testIdPrefix}-to-${taskId}`}>
          {formatChip(impact.toMemberLabel, impact.toWeekStart, impact.toPctBefore!, impact.toPctAfter!)}
        </Badge>
      )}
    </div>
  );
}

function WorkloadAssistSection({
  assistState,
  canWriteTasks,
  applyingProposalId,
  batchApplying,
  selectedProposalIds,
  applyError,
  onToggleProposal,
  onToggleAll,
  onRequestBatchApply,
  onReloadStale,
  onApply,
  onDismiss,
  onClose,
}: {
  assistState: ProjectWorkloadRebalanceAssistResult;
  canWriteTasks: boolean;
  applyingProposalId: string | null;
  batchApplying: boolean;
  selectedProposalIds: ReadonlySet<string>;
  applyError: unknown;
  onToggleProposal: (proposalId: string, selected: boolean) => void;
  onToggleAll: (selectAll: boolean) => void;
  onRequestBatchApply: () => void;
  onReloadStale: () => void;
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
  const isBusy = applyingProposalId !== null || batchApplying;
  const selectedCount = assistState.proposals.filter((p) => selectedProposalIds.has(p.proposalId)).length;
  const allSelected = hasProposals && selectedCount === assistState.proposals.length;
  const isStaleError = isWorkloadStaleRevisionError(applyError);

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

      {isStaleError ? (
        <Alert className="border-warning/50 bg-warning/10" data-testid="workload-assist-stale-alert">
          <AlertDescription className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span>{t('workload.assistStaleRevisionTitle')}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 shrink-0"
              onClick={onReloadStale}
              data-testid="workload-assist-stale-reload"
            >
              {t('workload.assistStaleReload')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : applyError ? (
        <ErrorText>{errorMessage(applyError)}</ErrorText>
      ) : null}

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
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 px-3 py-1.5">
            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-xs font-medium text-foreground">
              <Checkbox
                checked={allSelected}
                indeterminate={selectedCount > 0 && !allSelected}
                disabled={!canWriteTasks || isBusy}
                onCheckedChange={(checked) => onToggleAll(checked === true)}
                data-testid="workload-assist-select-all"
              />
              <span className="tabular-nums">
                {t('workload.assistSelectAll', {
                  selected: String(selectedCount),
                  total: String(assistState.proposals.length),
                })}
              </span>
            </label>
            <Button
              type="button"
              size="sm"
              className="min-h-11 shrink-0 tabular-nums"
              disabled={!canWriteTasks || selectedCount === 0 || isBusy}
              loading={batchApplying}
              onClick={onRequestBatchApply}
              data-testid="workload-assist-batch-apply"
            >
              <ProjectIcon name="check" />
              {batchApplying
                ? t('workload.assistBatchApplying', { count: String(selectedCount) })
                : t('workload.assistBatchApply', { count: String(selectedCount) })}
            </Button>
          </div>

          <ul className="space-y-2.5">
            {assistState.proposals.map((proposal) => {
              const title = taskTitleText({ title: proposal.taskTitle, tainted: proposal.taskTainted });
              const hidden = taskTitleHidden({ title: proposal.taskTitle, tainted: proposal.taskTainted });
              const isApplying = applyingProposalId === proposal.proposalId;
              const isSelected = selectedProposalIds.has(proposal.proposalId);
              return (
                <li
                  key={proposal.proposalId}
                  className={cn(
                    'flex flex-col gap-3 rounded-lg border bg-background p-3 sm:flex-row sm:items-center sm:justify-between',
                    isDeterministic ? 'border-border' : 'border-dashed border-proposal/60',
                  )}
                  data-testid={`workload-assist-proposal-${proposal.taskId}`}
                >
                  <div className="flex min-w-0 items-start gap-2.5">
                    <label className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center">
                      <Checkbox
                        checked={isSelected}
                        disabled={!canWriteTasks || isBusy}
                        aria-label={t('workload.assistSelectProposal', { title })}
                        onCheckedChange={(checked) => onToggleProposal(proposal.proposalId, checked === true)}
                        data-testid={`workload-assist-select-${proposal.taskId}`}
                      />
                    </label>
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
                      {proposal.impact ? (
                        <ProposalImpactChips taskId={proposal.taskId} impact={proposal.impact} />
                      ) : null}
                      <p className="text-xs text-muted-foreground">{proposal.reason}</p>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {canWriteTasks && (
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-11"
                        disabled={isBusy}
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
                      disabled={isBusy}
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
        </>
      )}
    </ProposalSurface>
  );
}

interface RebalanceDialogRequest {
  task: ProjectWorkloadTaskItem;
  initialSeatId?: string | null | undefined;
  initialDueDate?: string | null | undefined;
  dropConfirmationNotice?: string | null | undefined;
}

function findSummaryTaskById(
  summary: ProjectWorkloadSummary,
  taskId: string,
): ProjectWorkloadTaskItem | null {
  for (const member of summary.members) {
    for (const cell of member.weeks) {
      const hit = cell.tasks.find((item) => item.id === taskId);
      if (hit) return hit;
    }
    const overdueHit = member.overdue.tasks.find((item) => item.id === taskId);
    if (overdueHit) return overdueHit;
    const unschedHit = member.unscheduledTasks.find((item) => item.id === taskId);
    if (unschedHit) return unschedHit;
  }
  const unassignedHit = summary.unassigned.tasks.find((item) => item.id === taskId);
  if (unassignedHit) return unassignedHit;
  return summary.unscheduled.tasks.find((item) => item.id === taskId) ?? null;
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
  initialViewMode,
  initialQuickFilter,
}: {
  slug: string;
  summary: ProjectWorkloadSummary;
  horizon: ProjectWorkloadHorizon;
  selectedProjectId: string;
  onHorizonChange: (next: ProjectWorkloadHorizon) => void;
  onNavigateWeek: (direction: -1 | 1) => void;
  onResetToday: () => void;
  onProjectChange: (projectId: string) => void;
  initialAssistState?: ProjectWorkloadRebalanceAssistResult | null | undefined;
  initialViewMode?: ProjectWorkloadViewMode | undefined;
  initialQuickFilter?: ProjectWorkloadQuickFilter | undefined;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const queryClient = useQueryClient();
  const [viewMode, setViewMode] = useState<ProjectWorkloadViewMode>(
    () => initialViewMode ?? readWorkloadUrlParams().view ?? 'detail',
  );
  const [quickFilter, setQuickFilter] = useState<ProjectWorkloadQuickFilter>(
    () => initialQuickFilter ?? readWorkloadUrlParams().filter ?? 'all',
  );
  const [memberSearch, setMemberSearch] = useState('');
  const [unscheduledOpen, setUnscheduledOpen] = useState(false);
  const [editingCapacityFor, setEditingCapacityFor] = useState<ProjectWorkloadMemberRow | null>(null);
  const [rebalanceRequest, setRebalanceRequest] = useState<RebalanceDialogRequest | null>(null);
  const [drillDownTarget, setDrillDownTarget] = useState<{ userId: string; weekStart: string } | null>(null);
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const [dropNotice, setDropNotice] = useState<string | null>(null);
  const [dropError, setDropError] = useState<string | null>(null);
  const [assistState, setAssistState] = useState<ProjectWorkloadRebalanceAssistResult | null>(initialAssistState);
  const [selectedProposalIds, setSelectedProposalIds] = useState<Set<string>>(
    () => new Set((initialAssistState?.proposals ?? []).map((p) => p.proposalId)),
  );
  const [applyingProposalId, setApplyingProposalId] = useState<string | null>(null);
  const [batchApplying, setBatchApplying] = useState(false);
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [assistNotice, setAssistNotice] = useState<string | null>(null);
  const [assistError, setAssistError] = useState<unknown>(null);
  const [exportStatus, setExportStatus] = useState<{ count: number; truncated: boolean } | null>(null);
  const assistEpochRef = useRef(0);
  const dropInFlightRef = useRef(false);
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

  const batchApplyMutation = useMutation(
    orpc.projects.rebalanceBatch.mutationOptions({
      onSettled: () => {
        if (mountedRef.current) setBatchApplying(false);
      },
    }),
  );

  const dropMoveMutation = useMutation(orpc.projects.rebalanceTask.mutationOptions());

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
    batchApplyMutation.reset();
    dropMoveMutation.reset();
    setAssistError(null);
    setAssistState(null);
    setSelectedProposalIds(new Set());
    setBatchConfirmOpen(false);
    setAssistNotice(null);
    setDropNotice(null);
    setDropError(null);
    setDrillDownTarget(null);
    setExportStatus(null);
  };

  const openRebalanceForTask = (task: ProjectWorkloadTaskItem) => {
    setRebalanceRequest({ task });
  };

  const dropConfirmMessage = (reason: WorkloadDropConfirmReason | undefined, memberName: string): string => {
    switch (reason) {
      case 'multi_seat':
        return t('workload.dropConfirmMultiSeat', { name: memberName });
      case 'unavailable':
        return t('workload.dropConfirmUnavailable', { name: memberName });
      case 'leave_conflict':
        return t('workload.dropConfirmLeaveConflict', { name: memberName });
      case 'holiday_conflict':
        return t('workload.dropConfirmHolidayConflict');
      case 'overloaded':
      default:
        return t('workload.dropConfirmOverloaded', { name: memberName });
    }
  };

  const handleDropTaskOnCell = async (
    taskId: string,
    member: ProjectWorkloadMemberRow,
    cell: ProjectWorkloadCell,
    week: ProjectWorkloadWeekBucket,
  ) => {
    setDraggingTaskId(null);
    if (!summary.canWriteTasks || dropInFlightRef.current || dropMoveMutation.isPending) return;
    const task = findSummaryTaskById(summary, taskId);
    if (!task || task.checkedOut) return;

    const decision = evaluateWorkloadDrop({
      task,
      member,
      cell,
      week,
      seats: summary.seats,
      today: summary.today,
    });
    const targetName = memberLabel(member);

    if (decision.kind === 'noop') return;

    if (decision.kind === 'reject_no_seat') {
      setDropNotice(null);
      setDropError(t('workload.dropNoActiveSeatError', { name: targetName }));
      return;
    }

    if (decision.kind === 'confirm_dialog') {
      setDropNotice(null);
      setDropError(null);
      setRebalanceRequest({
        task,
        initialSeatId: decision.targetSeatId,
        initialDueDate: decision.targetDueDate,
        dropConfirmationNotice: dropConfirmMessage(decision.reason, targetName),
      });
      return;
    }

    const prevSeat = task.assigneePositionId ?? null;
    const prevDue = task.due ? (task.dueDate ?? taskDueDay(task.due, summary.timeZone)) : '';
    const seatChanged = decision.targetSeatId !== prevSeat;
    const dueChanged = decision.targetDueDate !== prevDue;
    if (!seatChanged && !dueChanged) return;

    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
    dropInFlightRef.current = true;
    setDropError(null);
    setDropNotice(null);

    try {
      await dropMoveMutation.mutateAsync({
        projectId: task.projectId,
        taskId: task.id,
        ...(seatChanged ? { assigneePositionId: decision.targetSeatId } : {}),
        ...(dueChanged ? { due: taskDueFromDay(decision.targetDueDate, summary.timeZone) } : {}),
        expectedRevision: task.revision,
        idempotencyKey: crypto.randomUUID(),
      });
      if (
        !mountedRef.current ||
        !isSameOrgContext(originOrg) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      setDropNotice(
        t('workload.dropMovedNotice', {
          title: taskTitleText(task),
          name: targetName,
          date: formatShortDayMonth(decision.targetDueDate),
        }),
      );
      await refreshProjectQueries();
    } catch (err) {
      if (
        !mountedRef.current ||
        !isSameOrgContext(originOrg) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      setDropError(errorMessage(err));
    } finally {
      dropInFlightRef.current = false;
    }
  };

  const handleRequestAssist = async () => {
    applyProposalMutation.reset();
    batchApplyMutation.reset();
    setBatchConfirmOpen(false);
    setAssistError(null);
    if (!summary.canWriteTasks) {
      setAssistState({ ai: 'forbidden', proposals: [] });
      setSelectedProposalIds(new Set());
      return;
    }
    if (assistMutation.isPending) return;
    const epoch = assistEpochRef.current;
    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
    try {
      const res = await assistMutation.mutateAsync({ ...filterInput, language: locale });
      if (
        !mountedRef.current ||
        epoch !== assistEpochRef.current ||
        !isSameOrgContext(originOrg) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      setAssistNotice(null);
      setAssistState(res);
      setSelectedProposalIds(new Set(res.proposals.map((p) => p.proposalId)));
    } catch (err) {
      if (
        !mountedRef.current ||
        epoch !== assistEpochRef.current ||
        !isSameOrgContext(originOrg) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      setAssistError(err);
    }
  };

  const handleApplyProposal = async (proposal: ProjectWorkloadRebalanceProposal) => {
    if (!summary.canWriteTasks || applyingProposalId !== null || batchApplying) return;
    batchApplyMutation.reset();
    const epoch = assistEpochRef.current;
    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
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
      if (
        !mountedRef.current ||
        !isSameOrgContext(originOrg) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      if (epoch === assistEpochRef.current) {
        setAssistState((prev) => {
          if (!prev) return prev;
          const remaining = removeWorkloadProposal(prev.proposals, proposal.proposalId);
          return remaining.length === 0 ? null : { ...prev, proposals: remaining };
        });
        setSelectedProposalIds((prev) => {
          if (!prev.has(proposal.proposalId)) return prev;
          const next = new Set(prev);
          next.delete(proposal.proposalId);
          return next;
        });
        setAssistNotice(t('workload.assistAppliedNotice'));
      }
      await refreshProjectQueries();
    } catch {
      // Error surfaced via applyProposalMutation.error unless cleared by clearTransientOverlays().
    }
  };

  const handleToggleProposal = (proposalId: string, selected: boolean) => {
    setSelectedProposalIds((prev) => {
      const next = new Set(prev);
      if (selected) next.add(proposalId);
      else next.delete(proposalId);
      return next;
    });
  };

  const handleToggleAllProposals = (selectAll: boolean) => {
    if (!assistState) return;
    setSelectedProposalIds(selectAll ? new Set(assistState.proposals.map((p) => p.proposalId)) : new Set());
  };

  const selectedAssistProposals = assistState
    ? assistState.proposals.filter((p) => selectedProposalIds.has(p.proposalId))
    : [];

  const handleConfirmBatchApply = async () => {
    if (!summary.canWriteTasks || batchApplying || applyingProposalId !== null || selectedAssistProposals.length === 0) {
      return;
    }
    const applicable = selectedAssistProposals.filter(
      (p) => p.targetAssigneePositionId !== null || p.proposedDue !== null,
    );
    const moves = applicable.map((proposal) => ({
      projectId: proposal.projectId,
      taskId: proposal.taskId,
      ...(proposal.targetAssigneePositionId !== null
        ? { assigneePositionId: proposal.targetAssigneePositionId }
        : {}),
      ...(proposal.proposedDue !== null ? { due: taskDueFromDay(proposal.proposedDue, summary.timeZone) } : {}),
      expectedRevision: proposal.revision,
    }));
    if (moves.length === 0) return;

    const appliedIds = new Set(applicable.map((p) => p.proposalId));
    applyProposalMutation.reset();
    const epoch = assistEpochRef.current;
    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
    setBatchApplying(true);
    try {
      await batchApplyMutation.mutateAsync({
        moves,
        idempotencyKey: crypto.randomUUID(),
      });
      if (
        !mountedRef.current ||
        !isSameOrgContext(originOrg) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      setBatchConfirmOpen(false);
      if (epoch === assistEpochRef.current) {
        setAssistState((prev) => {
          if (!prev) return prev;
          const remaining = removeWorkloadProposals(prev.proposals, appliedIds);
          return remaining.length === 0 ? null : { ...prev, proposals: remaining };
        });
        setSelectedProposalIds((prev) => {
          const next = new Set(prev);
          for (const id of appliedIds) next.delete(id);
          return next;
        });
        setAssistNotice(t('workload.assistBatchAppliedNotice', { count: moves.length }));
      }
      await refreshProjectQueries();
    } catch {
      if (
        !mountedRef.current ||
        !isSameOrgContext(originOrg) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      setBatchConfirmOpen(false);
    }
  };

  const handleReloadAfterStale = async () => {
    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
    assistEpochRef.current += 1;
    applyProposalMutation.reset();
    batchApplyMutation.reset();
    setBatchConfirmOpen(false);
    setAssistError(null);
    setAssistState(null);
    setSelectedProposalIds(new Set());
    if (!isSameOrgContext(originOrg) || getCacheEpoch(queryClient) !== originEpoch) {
      return;
    }
    await refreshProjectQueries();
  };

  const handleDismissProposal = (proposalId: string) => {
    applyProposalMutation.reset();
    batchApplyMutation.reset();
    setAssistState((prev) => {
      if (!prev) return prev;
      const remaining = removeWorkloadProposal(prev.proposals, proposalId);
      return remaining.length === 0 ? null : { ...prev, proposals: remaining };
    });
    setSelectedProposalIds((prev) => {
      if (!prev.has(proposalId)) return prev;
      const next = new Set(prev);
      next.delete(proposalId);
      return next;
    });
  };

  const overdueHint = t('workload.colOverdueHint');
  const filteredMembers = filterWorkloadMembers(summary.members, {
    search: memberSearch,
    quickFilter,
  });
  const drillDownMember = drillDownTarget
    ? (summary.members.find((m) => m.userId === drillDownTarget.userId) ?? null)
    : null;
  const drillDownCell =
    drillDownMember && drillDownTarget
      ? (drillDownMember.weeks.find((c) => c.weekStart === drillDownTarget.weekStart) ?? null)
      : null;
  const drillDownWeek = drillDownTarget
    ? (summary.window.weeks.find((w) => w.weekStart === drillDownTarget.weekStart) ?? null)
    : null;
  const selectedCellKey =
    drillDownMember && drillDownCell ? `${drillDownMember.userId}::${drillDownCell.weekStart}` : null;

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
          <div
            className="inline-flex rounded-lg border bg-card p-0.5"
            role="group"
            aria-label={t('workload.viewModeLabel')}
          >
            <Button
              type="button"
              size="sm"
              variant={viewMode === 'heatmap' ? 'secondary' : 'ghost'}
              className="min-h-11 px-3"
              aria-pressed={viewMode === 'heatmap'}
              onClick={() => setViewMode('heatmap')}
              data-testid="workload-view-heatmap"
            >
              {t('workload.viewHeatmap')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={viewMode === 'detail' ? 'secondary' : 'ghost'}
              className="min-h-11 px-3"
              aria-pressed={viewMode === 'detail'}
              onClick={() => setViewMode('detail')}
              data-testid="workload-view-detail"
            >
              {t('workload.viewDetail')}
            </Button>
          </div>

          <div className="inline-flex flex-wrap rounded-lg border bg-card p-0.5" role="group" aria-label={t('workload.horizonLabel')}>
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
      {dropError ? (
        <Alert className="border-destructive/40 bg-destructive/10" data-testid="workload-drop-error">
          <AlertDescription>{dropError}</AlertDescription>
        </Alert>
      ) : null}
      {exportCsvMutation.error ? <ErrorText>{errorMessage(exportCsvMutation.error)}</ErrorText> : null}
      {dropNotice ? (
        <Alert className="border-success/40 bg-success/10" data-testid="workload-drop-notice">
          <AlertDescription>{dropNotice}</AlertDescription>
        </Alert>
      ) : null}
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
          batchApplying={batchApplying}
          selectedProposalIds={selectedProposalIds}
          applyError={batchApplyMutation.error ?? applyProposalMutation.error}
          onToggleProposal={handleToggleProposal}
          onToggleAll={handleToggleAllProposals}
          onRequestBatchApply={() => {
            if (!summary.canWriteTasks || selectedAssistProposals.length === 0 || batchApplying || applyingProposalId !== null) {
              return;
            }
            setBatchConfirmOpen(true);
          }}
          onReloadStale={() => {
            void handleReloadAfterStale();
          }}
          onApply={(proposal) => {
            void handleApplyProposal(proposal);
          }}
          onDismiss={handleDismissProposal}
          onClose={() => {
            assistEpochRef.current += 1;
            applyProposalMutation.reset();
            batchApplyMutation.reset();
            setBatchConfirmOpen(false);
            setAssistError(null);
            setAssistState(null);
            setSelectedProposalIds(new Set());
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

      <div
        className={cn(
          'grid grid-cols-2 gap-3 sm:grid-cols-3',
          summary.totals.leaveConflictTasks > 0 ? 'lg:grid-cols-6' : 'lg:grid-cols-5',
        )}
        data-testid="workload-kpi-strip"
      >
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
        {summary.totals.leaveConflictTasks > 0 && (
          <Card padding="sm" data-testid="workload-kpi-leave-conflicts">
            <p className="text-xs text-muted-foreground">{t('workload.kpiLeaveConflicts')}</p>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <p className="text-xl font-semibold text-destructive tabular-nums">
                {summary.totals.leaveConflictTasks}
              </p>
              <Badge variant="destructive" className="tabular-nums" data-testid="workload-leave-conflict-kpi-badge">
                {t('workload.kpiLeaveConflictsBadge', { count: String(summary.totals.leaveConflictTasks) })}
              </Badge>
            </div>
          </Card>
        )}
        <Card padding="sm" className="col-span-2 sm:col-span-1">
          <p className="text-xs text-muted-foreground">{t('workload.kpiEstimatedLogged')}</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
            {formatWorkloadHours(summary.totals.estimatedMinutesInWindow)}h / {formatWorkloadHours(summary.totals.loggedMinutesInWindow)}h
          </p>
        </Card>
      </div>

      <div
        className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
        data-testid="workload-quick-filter-bar"
      >
        <div className="w-full sm:max-w-xs">
          <Input
            type="search"
            className="min-h-11 w-full"
            aria-label={t('workload.searchMembersLabel')}
            placeholder={t('workload.searchMembersPlaceholder')}
            value={memberSearch}
            onChange={(e) => setMemberSearch(e.target.value)}
            data-testid="workload-member-search"
          />
        </div>
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label={t('workload.quickFilterLabel')}
        >
          <Button
            type="button"
            size="sm"
            variant={quickFilter === 'all' ? 'secondary' : 'outline'}
            className="min-h-11 px-3"
            aria-pressed={quickFilter === 'all'}
            onClick={() => setQuickFilter('all')}
            data-testid="workload-filter-all"
          >
            {t('workload.filterAll')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={quickFilter === 'overloaded' ? 'secondary' : 'outline'}
            className="min-h-11 px-3"
            aria-pressed={quickFilter === 'overloaded'}
            onClick={() => setQuickFilter((prev) => (prev === 'overloaded' ? 'all' : 'overloaded'))}
            data-testid="workload-filter-overloaded"
          >
            {t('workload.filterOverloaded')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={quickFilter === 'leave_conflict' ? 'secondary' : 'outline'}
            className="min-h-11 px-3"
            aria-pressed={quickFilter === 'leave_conflict'}
            onClick={() => setQuickFilter((prev) => (prev === 'leave_conflict' ? 'all' : 'leave_conflict'))}
            data-testid="workload-filter-leave-conflict"
          >
            {t('workload.filterLeaveConflict')}
          </Button>
        </div>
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
                <WorkloadTaskPill
                  key={task.id}
                  task={task}
                  canDrag={summary.canWriteTasks}
                  onSelect={openRebalanceForTask}
                  onDragStartTask={(item) => setDraggingTaskId(item.id)}
                  onDragEndTask={() => setDraggingTaskId(null)}
                />
              ))}
            </div>
          )}
        </Card>
      )}

      {summary.members.length === 0 ? (
        <Empty title={t('workload.noMembers')} hint="" />
      ) : filteredMembers.length === 0 ? (
        <Card padding="md" className="flex flex-col items-start gap-3" data-testid="workload-filter-empty">
          <p className="text-sm text-muted-foreground">{t('workload.noMatchingMembers')}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            onClick={() => {
              setMemberSearch('');
              setQuickFilter('all');
            }}
            data-testid="workload-clear-filters"
          >
            {t('workload.clearFilters')}
          </Button>
        </Card>
      ) : viewMode === 'heatmap' ? (
        <div className="space-y-4">
          <ProjectWorkloadHeatmap
            summary={summary}
            members={filteredMembers}
            canWriteTasks={summary.canWriteTasks}
            draggingTaskId={draggingTaskId}
            selectedCellKey={selectedCellKey}
            onSelectCell={(member, cell) => setDrillDownTarget({ userId: member.userId, weekStart: cell.weekStart })}
            onEditCapacity={setEditingCapacityFor}
            onSelectTask={openRebalanceForTask}
            onDragStartTask={(item) => setDraggingTaskId(item.id)}
            onDragEndTask={() => setDraggingTaskId(null)}
            onDropTaskOnCell={(taskId, member, cell, week) => {
              void handleDropTaskOnCell(taskId, member, cell, week);
            }}
          />
          <WorkloadCellDrillDownDrawer
            open={Boolean(drillDownMember && drillDownCell && drillDownWeek)}
            member={drillDownMember}
            cell={drillDownCell}
            week={drillDownWeek}
            canWriteTasks={summary.canWriteTasks}
            onClose={() => setDrillDownTarget(null)}
            onSelectTask={openRebalanceForTask}
            onDragStartTask={(item) => setDraggingTaskId(item.id)}
            onDragEndTask={() => setDraggingTaskId(null)}
          />
        </div>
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
                {filteredMembers.map((member) => {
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
                              <WorkloadTaskPill
                                key={task.id}
                                task={task}
                                compact
                                canDrag={summary.canWriteTasks}
                                onSelect={openRebalanceForTask}
                                onDragStartTask={(item) => setDraggingTaskId(item.id)}
                                onDragEndTask={() => setDraggingTaskId(null)}
                              />
                            ))}
                          </div>
                        )}
                      </TableCell>
                      {member.weeks.map((cell, idx) => (
                        <TableCell key={cell.weekStart} className="align-top">
                          <WorkloadCellSummary
                            cell={cell}
                            member={member}
                            week={summary.window.weeks[idx]}
                            canWriteTasks={summary.canWriteTasks}
                            draggingTaskId={draggingTaskId}
                            onSelectTask={openRebalanceForTask}
                            onDragStartTask={(item) => setDraggingTaskId(item.id)}
                            onDragEndTask={() => setDraggingTaskId(null)}
                            onDropTaskOnCell={(taskId, targetMember, targetCell, targetWeek) => {
                              void handleDropTaskOnCell(taskId, targetMember, targetCell, targetWeek);
                            }}
                          />
                        </TableCell>
                      ))}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>

          <div className="space-y-3 md:hidden" data-testid="workload-mobile-cards">
            {filteredMembers.map((member) => {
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
                        <WorkloadTaskPill
                          key={task.id}
                          task={task}
                          canDrag={summary.canWriteTasks}
                          onSelect={openRebalanceForTask}
                          onDragStartTask={(item) => setDraggingTaskId(item.id)}
                          onDragEndTask={() => setDraggingTaskId(null)}
                        />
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
                          <WorkloadCellSummary
                            cell={cell}
                            member={member}
                            week={week}
                            canWriteTasks={summary.canWriteTasks}
                            draggingTaskId={draggingTaskId}
                            onSelectTask={openRebalanceForTask}
                            onDragStartTask={(item) => setDraggingTaskId(item.id)}
                            onDragEndTask={() => setDraggingTaskId(null)}
                            onDropTaskOnCell={(taskId, targetMember, targetCell, targetWeek) => {
                              void handleDropTaskOnCell(taskId, targetMember, targetCell, targetWeek);
                            }}
                          />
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
              <WorkloadTaskPill
                key={task.id}
                task={task}
                canDrag={summary.canWriteTasks}
                onSelect={openRebalanceForTask}
                onDragStartTask={(item) => setDraggingTaskId(item.id)}
                onDragEndTask={() => setDraggingTaskId(null)}
              />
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
                      to="/$slug/projects/$id"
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

      {rebalanceRequest && (
        <RebalanceTaskDialog
          key={`${rebalanceRequest.task.id}-${rebalanceRequest.initialSeatId ?? ''}-${rebalanceRequest.initialDueDate ?? ''}`}
          task={rebalanceRequest.task}
          seats={summary.seats}
          timeZone={summary.timeZone}
          today={summary.today}
          canWrite={summary.canWriteTasks}
          initialSeatId={rebalanceRequest.initialSeatId}
          initialDueDate={rebalanceRequest.initialDueDate}
          dropConfirmationNotice={rebalanceRequest.dropConfirmationNotice}
          onClose={() => setRebalanceRequest(null)}
        />
      )}

      {batchConfirmOpen && selectedAssistProposals.length > 0 && (
        <Dialog open onOpenChange={(next) => !next && !batchApplying && setBatchConfirmOpen(false)}>
          <DialogContent closeLabel={tc('close')} data-testid="workload-assist-batch-confirm-dialog">
            <DialogHeader>
              <DialogTitle>
                {t('workload.assistBatchConfirmTitle', { count: selectedAssistProposals.length })}
              </DialogTitle>
              <DialogDescription>{t('workload.assistBatchConfirmDescription')}</DialogDescription>
            </DialogHeader>
            <ul className="max-h-72 space-y-2 overflow-y-auto py-1">
              {selectedAssistProposals.map((proposal) => (
                <li key={proposal.proposalId} className="space-y-1 rounded-lg border bg-muted/20 p-2.5 text-xs">
                  <p className="font-medium text-foreground">
                    {taskTitleText({ title: proposal.taskTitle, tainted: proposal.taskTainted })}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
                    {proposal.targetAssigneeLabel && (
                      <span>{t('workload.assistMoveAssignee', { seat: proposal.targetAssigneeLabel })}</span>
                    )}
                    {proposal.proposedDue && (
                      <span>{t('workload.assistShiftDue', { date: formatShortDayMonth(proposal.proposedDue) })}</span>
                    )}
                  </div>
                  {proposal.impact ? (
                    <ProposalImpactChips
                      taskId={proposal.taskId}
                      impact={proposal.impact}
                      testIdPrefix="workload-assist-confirm-impact"
                    />
                  ) : null}
                </li>
              ))}
            </ul>
            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={batchApplying}
                onClick={() => setBatchConfirmOpen(false)}
                data-testid="workload-assist-batch-confirm-cancel"
              >
                {tc('cancel')}
              </Button>
              <Button
                type="button"
                className="min-h-11 tabular-nums"
                disabled={!summary.canWriteTasks || batchApplying}
                loading={batchApplying}
                onClick={() => {
                  void handleConfirmBatchApply();
                }}
                data-testid="workload-assist-batch-confirm-submit"
              >
                <ProjectIcon name="check" />
                {batchApplying
                  ? t('workload.assistBatchApplying', { count: String(selectedAssistProposals.length) })
                  : t('workload.assistBatchConfirmSubmit', { count: String(selectedAssistProposals.length) })}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

function ProjectWorkloadPanelInner({ orgSlug }: { orgSlug: string }) {
  const timeZone = browserTimeZone();
  const [urlParams] = useState(() => readWorkloadUrlParams());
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
      key={orgSlug}
      slug={orgSlug}
      summary={query.data}
      horizon={horizon}
      selectedProjectId={selectedProjectId}
      initialViewMode={urlParams.view ?? 'heatmap'}
      initialQuickFilter={urlParams.filter ?? 'all'}
      onHorizonChange={setHorizon}
      onNavigateWeek={(dir) => setWeekStart((prev) => shiftWorkloadAnchor(prev ?? query.data.window.startDate, horizon, dir))}
      onResetToday={() => setWeekStart(undefined)}
      onProjectChange={setSelectedProjectId}
    />
  );
}

export function ProjectWorkloadPanel({ orgSlug }: { orgSlug: string }) {
  return <ProjectWorkloadPanelInner key={orgSlug} orgSlug={orgSlug} />;
}
