// SPDX-License-Identifier: AGPL-3.0-only
// Project Calendar View (Month & Week) with HTML5 drag-and-drop & keyboard/mobile due-date rescheduling,
// milestones, collapsible Unscheduled tasks panel, quick date task creation, and @Vy schedule risk panel
// (Wave 19C Slice 3, Refs #8920, #8915).
import { useQueryClient } from '@tanstack/react-query';
import { useId, useMemo, useState, type DragEvent, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  isCalendarDate,
  type ProjectMilestone,
  type ProjectScheduleAssistResult,
  type ProjectScheduleAssistSuggestion,
  type ProjectSeat,
  type ProjectTaskCard,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { cn } from '@ludy/ui/lib/utils';
import { taskDueDay, taskDueFromDay } from '../../lib/agents.ts';
import { errorMessage } from '../../lib/api.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import { todayLocalDate } from '../../lib/note-editor-commands.ts';
import { downloadProjectCalendarIcs } from '../../lib/project-calendar-ics.ts';
import { isOptimisticTaskPending } from '../../lib/project-optimistic.ts';
import {
  addCalendarDays,
  bucketCalendarItems,
  buildMonthGrid,
  buildReschedulePayload,
  buildWeekGrid,
  formatCalendarDateShort,
  formatCalendarDayMonth,
  formatCalendarRangeLabel,
  shiftCalendarAnchor,
  type CalendarDayCell,
  type ProjectCalendarMode,
} from '../../lib/project-calendar.ts';
import type { ProjectDisplayPrefs } from '../../lib/project-display-prefs.ts';
import { isTaskOverdue } from '../../lib/projects.ts';
import { taskTitleText } from '../../lib/task-title.ts';
import { toast } from '../../lib/toast.ts';
import { DateInput, datesBlockSave } from '../date-input.tsx';
import { ErrorText } from '../ui.tsx';
import { ProjectCalendarSyncPopover } from './project-calendar-sync-popover.tsx';
import { ProjectScheduleAssistPanel } from './project-schedule-assist-panel.tsx';

export interface ProjectCalendarViewProps {
  projectId: string;
  projectName?: string | null | undefined;
  orgSlug?: string | null | undefined;
  tasksTruncated?: boolean | undefined;
  tasks: readonly ProjectTaskCard[];
  milestones: readonly ProjectMilestone[];
  seats: readonly ProjectSeat[];
  displayPrefs: ProjectDisplayPrefs;
  canWrite: boolean;
  savingTaskId: string | null;
  creatingTask: boolean;
  saveError?: unknown;
  onResetSaveError?: (() => void) | undefined;
  onRescheduleTask: (
    input: { taskId: string; startOn?: string | null | undefined; due: string | null },
    onSuccess?: () => void,
  ) => void;
  onCreateTaskOnDate: (input: { title: string; due: string }, onSuccess?: () => void) => void;
  onEditTask: (task: ProjectTaskCard) => void;
  /** Optional overrides for deterministic unit/SSR testing. */
  todayOverride?: string | undefined;
  timeZoneOverride?: string | undefined;
  initialMode?: ProjectCalendarMode | undefined;
  initialUnscheduledOpen?: boolean | undefined;
  initialVyPanelOpen?: boolean | undefined;
  vyPanelOpen?: boolean | undefined;
  onVyPanelOpenChange?: ((open: boolean) => void) | undefined;
  hideVyTrigger?: boolean | undefined;
  initialScheduleAssistResult?: ProjectScheduleAssistResult | null | undefined;
}

const MAX_MONTH_VISIBLE_ITEMS = 4;
const CALENDAR_DRAG_MIME = 'application/x-ludy-calendar-task';

const WEEKDAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

const STATUS_DOT_CLASS: Record<ProjectTaskCard['status'], string> = {
  todo: 'bg-muted-foreground',
  in_progress: 'bg-primary',
  waiting: 'bg-warning',
  in_review: 'bg-proposal',
  done: 'bg-success',
  cancelled: 'bg-muted-foreground/60',
};

const PRIORITY_DOT_CLASS: Record<NonNullable<ProjectTaskCard['priority']>, string> = {
  urgent: 'bg-destructive',
  high: 'bg-warning',
  medium: 'bg-primary',
  low: 'bg-muted-foreground',
  none: 'bg-transparent',
};

function seatDisplayName(seat: ProjectSeat): string {
  if (seat.holder?.type === 'user') {
    return seat.holder.displayName?.trim() || seat.holder.email || seat.title;
  }
  return seat.title;
}

interface TaskQuickReschedulePopoverProps {
  task: ProjectTaskCard;
  today: string;
  timeZone: string;
  locale: 'vi' | 'en';
  disabled: boolean;
  busy: boolean;
  triggerTestId: string;
  triggerLabel?: string | undefined;
  compact?: boolean | undefined;
  onReschedule: (nextDueDay: string | null, onDone: () => void) => void;
}

function TaskQuickReschedulePopover({
  task,
  today,
  timeZone,
  locale,
  disabled,
  busy,
  triggerTestId,
  triggerLabel,
  compact = false,
  onReschedule,
}: TaskQuickReschedulePopoverProps) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const dateInputId = useId();
  const [open, setOpen] = useState(false);
  const currentDueDay = taskDueDay(task.due, timeZone);
  const [customDate, setCustomDate] = useState(() => currentDueDay || today);

  const safeTitle = taskTitleText(task);
  const tomorrow = addCalendarDays(today, 1);
  const nextWeek = addCalendarDays(today, 7);

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      setCustomDate(taskDueDay(task.due, timeZone) || today);
    }
  };

  const applyDay = (day: string | null) => {
    if (disabled || busy) return;
    onReschedule(day, () => setOpen(false));
  };

  const handleCustomSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
    if (submitBtn && datesBlockSave(submitBtn)) return;
    const trimmed = customDate.trim();
    if (!trimmed || !isCalendarDate(trimmed)) return;
    applyDay(trimmed);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        disabled={disabled}
        data-testid={triggerTestId}
        aria-label={t('calendar.rescheduleTaskAria', { title: safeTitle })}
        render={
          <button
            type="button"
            className={cn(
              'inline-flex shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40',
              compact ? 'min-h-11 min-w-11 md:min-h-6 md:min-w-6' : 'min-h-11 gap-1 px-2 text-xs md:min-h-7',
            )}
          />
        }
      >
        <ProjectIcon name="calendar" className="size-3.5" />
        {triggerLabel && <span>{triggerLabel}</span>}
      </PopoverTrigger>
      <PopoverContent
        align="end"
        data-testid={`calendar-reschedule-popover-${task.id}`}
        className="w-72 p-3"
      >
        <div className="space-y-2.5" data-date-block="">
          <div className="space-y-0.5">
            <PopoverTitle className="text-xs font-semibold">{t('calendar.rescheduleTitle')}</PopoverTitle>
            <p className="truncate text-xs text-muted-foreground">{safeTitle}</p>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              data-testid="calendar-quick-date-today"
              onClick={() => applyDay(today)}
              className="min-h-11 px-2 text-xs md:min-h-8"
            >
              {t('calendar.quickToday')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              data-testid="calendar-quick-date-tomorrow"
              onClick={() => applyDay(tomorrow)}
              className="min-h-11 px-2 text-xs md:min-h-8"
            >
              {t('calendar.quickTomorrow')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              data-testid="calendar-quick-date-next-week"
              onClick={() => applyDay(nextWeek)}
              className="min-h-11 px-2 text-xs md:min-h-8"
            >
              {t('calendar.quickNextWeek')}
            </Button>
          </div>

          <form onSubmit={handleCustomSubmit} className="space-y-2 border-t border-border pt-2.5">
            <div className="space-y-1">
              <Label htmlFor={dateInputId} className="text-xs text-muted-foreground">
                {t('calendar.customDateLabel')}
              </Label>
              <DateInput
                id={dateInputId}
                data-testid="calendar-reschedule-date-input"
                value={customDate}
                onChange={setCustomDate}
                disabled={busy}
                inputClassName="h-11 text-xs md:h-8"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-1.5">
              {currentDueDay ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  data-testid="calendar-reschedule-clear"
                  onClick={() => applyDay(null)}
                  className="min-h-11 px-2 text-xs text-destructive hover:text-destructive md:min-h-8"
                >
                  {t('calendar.clearDue')}
                </Button>
              ) : (
                <span className="text-xs text-muted-foreground">
                  {formatCalendarDateShort(customDate || today, locale)}
                </span>
              )}
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setOpen(false)}
                  className="min-h-11 px-2 text-xs md:min-h-8"
                >
                  {tc('cancel')}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  disabled={busy || !isCalendarDate(customDate)}
                  data-testid="calendar-reschedule-save"
                  className="min-h-11 px-3 text-xs md:min-h-8"
                >
                  {t('calendar.saveDue')}
                </Button>
              </div>
            </div>
          </form>
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface QuickCreateDatePopoverProps {
  date: string;
  locale: 'vi' | 'en';
  timeZone: string;
  creating: boolean;
  triggerTestId: string;
  triggerLabel?: string | undefined;
  onResetSaveError?: (() => void) | undefined;
  onCreate: (input: { title: string; due: string }, onSuccess: () => void) => void;
}

function QuickCreateDatePopover({
  date,
  locale,
  timeZone,
  creating,
  triggerTestId,
  triggerLabel,
  onResetSaveError,
  onCreate,
}: QuickCreateDatePopoverProps) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');

  const formattedDate = formatCalendarDateShort(date, locale);

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || creating) return;
    const due = taskDueFromDay(date, timeZone);
    if (!due) return;
    onResetSaveError?.();
    onCreate({ title: trimmed, due }, () => {
      setTitle('');
      setOpen(false);
      toast(t('calendar.taskCreatedToast', { date: formattedDate }), 'success');
    });
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) onResetSaveError?.();
        else setTitle('');
      }}
    >
      <PopoverTrigger
        data-testid={triggerTestId}
        aria-label={t('calendar.addTaskOnDateAria', { date: formattedDate })}
        render={
          <button
            type="button"
            className={cn(
              'inline-flex shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              triggerLabel
                ? 'min-h-11 gap-1 border border-border bg-background px-2.5 text-xs font-medium md:min-h-7'
                : 'min-h-11 min-w-11 md:min-h-6 md:min-w-6',
            )}
          />
        }
      >
        <ProjectIcon name="plus" className="size-3.5" />
        {triggerLabel && <span>{triggerLabel}</span>}
      </PopoverTrigger>
      <PopoverContent
        align="end"
        data-testid="calendar-quick-create-popover"
        className="w-72 p-3"
      >
        <form onSubmit={handleSubmit} className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <PopoverTitle className="text-xs font-semibold">{t('calendar.quickCreateTitle')}</PopoverTitle>
            <Badge variant="outline" className="tabular-nums">
              {formattedDate}
            </Badge>
          </div>
          <div className="space-y-1">
            <Label htmlFor={inputId} className="sr-only">
              {t('modals.taskTitleLabel')}
            </Label>
            <Input
              id={inputId}
              autoFocus
              required
              maxLength={300}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('calendar.quickCreatePlaceholder')}
              data-testid="calendar-quick-create-title"
              className="h-11 text-sm md:h-8 md:text-xs"
            />
          </div>
          <div className="flex items-center justify-end gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setOpen(false)}
              className="min-h-11 px-2.5 text-xs md:min-h-8"
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={creating || title.trim().length === 0}
              data-testid="calendar-quick-create-submit"
              className="min-h-11 px-3 text-xs md:min-h-8"
            >
              {t('calendar.quickCreateSubmit')}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

export function ProjectCalendarView({
  projectId,
  projectName,
  orgSlug,
  tasksTruncated = false,
  tasks,
  milestones,
  seats,
  displayPrefs,
  canWrite,
  savingTaskId,
  creatingTask,
  saveError,
  onResetSaveError,
  onRescheduleTask,
  onCreateTaskOnDate,
  onEditTask,
  todayOverride,
  timeZoneOverride,
  initialMode = 'month',
  initialUnscheduledOpen = false,
  initialVyPanelOpen = false,
  vyPanelOpen: controlledVyPanelOpen,
  onVyPanelOpenChange,
  hideVyTrigger = false,
  initialScheduleAssistResult,
}: ProjectCalendarViewProps) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const activeQueryClient = useQueryClient();
  const isPendingCreateTask = (taskId: string) => isOptimisticTaskPending(activeQueryClient, taskId);
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const timeZone = useMemo(() => timeZoneOverride ?? browserTimeZone(), [timeZoneOverride]);
  const today = useMemo(() => todayOverride ?? todayLocalDate(timeZone), [todayOverride, timeZone]);

  const [mode, setMode] = useState<ProjectCalendarMode>(initialMode);
  const [anchorDate, setAnchorDate] = useState<string>(today);
  const [unscheduledOpen, setUnscheduledOpen] = useState(initialUnscheduledOpen);
  const [internalVyPanelOpen, setInternalVyPanelOpen] = useState(initialVyPanelOpen);
  const vyPanelOpen = controlledVyPanelOpen ?? internalVyPanelOpen;
  const setVyPanelOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(vyPanelOpen) : next;
    if (controlledVyPanelOpen === undefined) {
      setInternalVyPanelOpen(resolved);
    }
    onVyPanelOpenChange?.(resolved);
  };
  const [expandedDates, setExpandedDates] = useState<ReadonlySet<string>>(() => new Set());
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const [dragOverDate, setDragOverDate] = useState<string | null>(null);
  const [appliedSuggestionKeys, setAppliedSuggestionKeys] = useState<ReadonlySet<string>>(() => new Set());

  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const seatNameById = useMemo(() => new Map(seats.map((seat) => [seat.id, seatDisplayName(seat)])), [seats]);

  const bucketed = useMemo(
    () =>
      bucketCalendarItems(tasks, milestones, {
        timeZone,
        showCompleted: displayPrefs.showCompleted,
        showMilestones: displayPrefs.properties.milestone,
      }),
    [tasks, milestones, timeZone, displayPrefs.showCompleted, displayPrefs.properties.milestone],
  );

  const cells = useMemo<CalendarDayCell[]>(
    () => (mode === 'month' ? buildMonthGrid(anchorDate, today) : buildWeekGrid(anchorDate, today)),
    [mode, anchorDate, today],
  );

  const rangeLabel = useMemo(
    () => formatCalendarRangeLabel(anchorDate, mode, locale),
    [anchorDate, mode, locale],
  );

  const mobileAgendaCells = useMemo(() => {
    const visibleRangeCells =
      mode === 'month' ? cells.filter((cell) => cell.inCurrentMonth) : cells;
    return visibleRangeCells.filter((cell) => {
      if (cell.isToday) return true;
      const bucket = bucketed.byDate.get(cell.date);
      return Boolean(bucket && (bucket.tasks.length > 0 || bucket.milestones.length > 0));
    });
  }, [cells, mode, bucketed.byDate]);

  const performReschedule = (
    task: Pick<ProjectTaskCard, 'id' | 'startOn' | 'due' | 'checkedOut'>,
    nextDueDay: string | null,
    onDone?: () => void,
  ) => {
    if (!canWrite || task.checkedOut || isPendingCreateTask(task.id)) return;
    const currentDueDay = taskDueDay(task.due, timeZone) || null;
    const currentStart = task.startOn && isCalendarDate(task.startOn) ? task.startOn : null;
    const payload = buildReschedulePayload(task, nextDueDay, timeZone);
    if (currentDueDay === nextDueDay && payload.startOn === currentStart) {
      onDone?.();
      return;
    }
    onResetSaveError?.();
    onRescheduleTask(
      {
        taskId: task.id,
        startOn: payload.startOn,
        due: payload.due,
      },
      () => {
        toast(
          nextDueDay
            ? t('calendar.rescheduledToast', { date: formatCalendarDateShort(nextDueDay, locale) })
            : t('calendar.clearedDueToast'),
          'success',
        );
        onDone?.();
      },
    );
  };

  const handleDragStart = (event: DragEvent<HTMLElement>, task: ProjectTaskCard) => {
    if (!canWrite || task.checkedOut || isPendingCreateTask(task.id)) {
      event.preventDefault();
      return;
    }
    setDraggingTaskId(task.id);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(CALENDAR_DRAG_MIME, task.id);
      event.dataTransfer.setData('text/plain', task.id);
    }
  };

  const handleDragEnd = () => {
    setDraggingTaskId(null);
    setDragOverDate(null);
  };

  const handleDayDragOver = (event: DragEvent<HTMLElement>, date: string) => {
    if (!canWrite || !draggingTaskId) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    if (dragOverDate !== date) {
      setDragOverDate(date);
    }
  };

  const handleDayDrop = (event: DragEvent<HTMLElement>, targetDate: string) => {
    event.preventDefault();
    setDragOverDate(null);
    if (!canWrite) return;
    const transferredId = event.dataTransfer?.getData(CALENDAR_DRAG_MIME) || '';
    const droppedId =
      draggingTaskId && (!transferredId || transferredId === draggingTaskId)
        ? draggingTaskId
        : transferredId;
    setDraggingTaskId(null);
    if (!droppedId) return;
    const task = tasksById.get(droppedId);
    if (!task || task.checkedOut || isPendingCreateTask(task.id)) return;
    performReschedule(task, targetDate);
  };

  const handleApplySuggestion = (suggestion: ProjectScheduleAssistSuggestion) => {
    if (!canWrite) return;
    const existing = tasksById.get(suggestion.taskId);
    if (existing?.checkedOut || isPendingCreateTask(suggestion.taskId)) return;
    const due = taskDueFromDay(suggestion.suggestedDue, timeZone);
    if (!due) return;
    const payload =
      existing !== undefined
        ? buildReschedulePayload(existing, suggestion.suggestedDue, timeZone)
        : { startOn: undefined, due };
    onResetSaveError?.();
    onRescheduleTask(
      {
        taskId: suggestion.taskId,
        ...(payload.startOn !== undefined ? { startOn: payload.startOn } : {}),
        due: payload.due,
      },
      () => {
        setAppliedSuggestionKeys(
          (prev) => new Set([...prev, `${suggestion.taskId}:${suggestion.suggestedDue}`]),
        );
        toast(
          t('calendar.vyAssist.appliedToast', {
            date: formatCalendarDateShort(suggestion.suggestedDue, locale),
          }),
          'success',
        );
      },
    );
  };

  const toggleDateExpand = (date: string) => {
    setExpandedDates((prev) => {
      const next = new Set(prev);
      if (next.has(date)) next.delete(date);
      else next.add(date);
      return next;
    });
  };

  const handleExportSnapshotIcs = () => {
    const appOrigin = typeof window !== 'undefined' ? (window.location?.origin ?? '') : '';
    const result = downloadProjectCalendarIcs({
      projectId,
      projectName,
      orgSlug,
      tasks,
      milestones,
      includeMilestones: displayPrefs.properties.milestone !== false,
      includeTasks: true,
      showCompleted: displayPrefs.showCompleted,
      privacyMasked: false,
      origin: appOrigin,
      locale,
    });
    if (!result.exported) {
      toast(tasksTruncated ? t('detail.truncated', { count: String(tasks.length) }) : t('calendar.exportIcsEmpty'), 'success');
      return;
    }
    toast(
      tasksTruncated
        ? t('calendar.exportIcsSuccessTruncated', { count: String(result.count) })
        : t('calendar.exportIcsSuccess', { count: String(result.count) }),
      'success',
    );
  };

  const renderUnscheduledPanel = (panelTestId: string, itemPrefix: string) => (
    <Card
      data-testid={panelTestId}
      className="flex flex-col gap-2.5 border-border bg-card p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h2 className="text-xs font-semibold text-foreground">{t('calendar.unscheduledTitle')}</h2>
          <Badge variant="secondary" className="tabular-nums">
            {bucketed.unscheduled.length}
          </Badge>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={() => setUnscheduledOpen(false)}
          aria-label={t('calendar.closeUnscheduledAria')}
          className="min-h-11 min-w-11 md:min-h-7 md:min-w-7"
        >
          <ProjectIcon name="remove" className="size-3.5" />
        </Button>
      </div>

      {bucketed.unscheduled.length === 0 ? (
        <p data-testid="calendar-unscheduled-empty" className="py-4 text-center text-xs text-muted-foreground">
          {t('calendar.unscheduledEmpty')}
        </p>
      ) : (
        <ul className="space-y-1.5">
          {bucketed.unscheduled.map((task) => {
            const safeTitle = taskTitleText(task);
            const pendingCreate = isPendingCreateTask(task.id);
            const draggable = canWrite && !task.checkedOut && !pendingCreate;
            const priority = task.priority ?? 'none';
            const assigneeName = task.assigneePositionId ? seatNameById.get(task.assigneePositionId) : null;
            return (
              <li
                key={task.id}
                data-testid={`${itemPrefix}-${task.id}`}
                data-pending-create={pendingCreate ? 'true' : undefined}
                aria-busy={pendingCreate ? 'true' : undefined}
                draggable={draggable}
                onDragStart={(e) => handleDragStart(e, task)}
                onDragEnd={handleDragEnd}
                className={cn(
                  'flex items-center justify-between gap-1.5 rounded-md border border-border bg-background p-2 text-xs transition-colors',
                  draggable && 'cursor-grab active:cursor-grabbing hover:border-primary/40',
                  pendingCreate && 'opacity-85',
                  draggingTaskId === task.id && 'opacity-50',
                )}
              >
                <button
                  type="button"
                  disabled={pendingCreate}
                  onClick={() => {
                    if (!pendingCreate) onEditTask(task);
                  }}
                  className="flex min-h-11 min-w-0 flex-1 flex-col items-start justify-center gap-0.5 rounded text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default md:min-h-7"
                >
                  <div className="flex w-full items-center gap-1.5">
                    {displayPrefs.properties.priority && priority !== 'none' && (
                      <span
                        aria-hidden="true"
                        className={cn('size-2 shrink-0 rounded-full', PRIORITY_DOT_CLASS[priority])}
                      />
                    )}
                    {displayPrefs.properties.id && task.taskKey && (
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">
                        {task.taskKey}
                      </span>
                    )}
                    <span className="truncate font-medium text-foreground">{safeTitle}</span>
                  </div>
                  {displayPrefs.properties.assignee && assigneeName && (
                    <span className="truncate text-xs text-muted-foreground">{assigneeName}</span>
                  )}
                </button>
                {canWrite && (
                  <TaskQuickReschedulePopover
                    task={task}
                    today={today}
                    timeZone={timeZone}
                    locale={locale}
                    disabled={!canWrite || task.checkedOut || pendingCreate}
                    busy={savingTaskId === task.id}
                    triggerTestId={
                      itemPrefix === 'calendar-unscheduled-task'
                        ? `calendar-schedule-trigger-${task.id}`
                        : `calendar-mobile-schedule-trigger-${task.id}`
                    }
                    compact
                    onReschedule={(nextDay, onDone) => performReschedule(task, nextDay, onDone)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );

  return (
    <section
      data-testid="project-calendar-view"
      aria-label={t('calendar.regionLabel')}
      className="space-y-3"
    >
      {/* Compact Plane/Asana-style calendar header bar */}
      <div
        data-testid="calendar-header"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2"
      >
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            size="sm"
            value={mode}
            onValueChange={(next) => setMode(next as ProjectCalendarMode)}
            aria-label={t('calendar.modeLabel')}
          >
            <SegmentedControlItem value="month" data-testid="calendar-mode-month">
              {t('calendar.modeMonth')}
            </SegmentedControlItem>
            <SegmentedControlItem value="week" data-testid="calendar-mode-week">
              {t('calendar.modeWeek')}
            </SegmentedControlItem>
          </SegmentedControl>

          <div className="flex items-center gap-1" role="group" aria-label={t('calendar.navLabel')}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAnchorDate((cur) => shiftCalendarAnchor(cur, mode, -1))}
              aria-label={mode === 'month' ? t('calendar.prevMonthAria') : t('calendar.prevWeekAria')}
              data-testid="calendar-nav-prev"
              className="min-h-11 min-w-11 px-2 text-xs md:min-h-8 md:min-w-8"
            >
              <span aria-hidden="true">‹</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAnchorDate(today)}
              data-testid="calendar-nav-today"
              className="min-h-11 px-2.5 text-xs md:min-h-8"
            >
              {t('calendar.today')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAnchorDate((cur) => shiftCalendarAnchor(cur, mode, 1))}
              aria-label={mode === 'month' ? t('calendar.nextMonthAria') : t('calendar.nextWeekAria')}
              data-testid="calendar-nav-next"
              className="min-h-11 min-w-11 px-2 text-xs md:min-h-8 md:min-w-8"
            >
              <span aria-hidden="true">›</span>
            </Button>
          </div>

          <h2
            data-testid="calendar-range-label"
            className="text-sm font-semibold tabular-nums text-foreground"
          >
            {rangeLabel}
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleExportSnapshotIcs}
            title={t('calendar.exportIcsAria')}
            data-testid="calendar-export-ics-btn"
            className="min-h-11 gap-1.5 px-2.5 text-xs md:min-h-8"
          >
            <ProjectIcon name="download" className="size-3.5" />
            <span>{t('calendar.exportIcsBtn')}</span>
          </Button>

          <ProjectCalendarSyncPopover projectId={projectId} />

          <Button
            type="button"
            variant={unscheduledOpen ? 'secondary' : 'outline'}
            size="sm"
            aria-expanded={unscheduledOpen}
            onClick={() => setUnscheduledOpen((prev) => !prev)}
            data-testid="calendar-unscheduled-toggle"
            className="min-h-11 gap-1.5 px-2.5 text-xs md:min-h-8"
          >
            <ProjectIcon name="clock" className="size-3.5" />
            <span>{t('calendar.unscheduledToggle', { count: String(bucketed.unscheduled.length) })}</span>
          </Button>

          {!hideVyTrigger && (
            <Button
              type="button"
              variant={vyPanelOpen ? 'default' : 'outline'}
              size="sm"
              aria-expanded={vyPanelOpen}
              onClick={() => setVyPanelOpen((prev) => !prev)}
              data-testid="calendar-vy-schedule-btn"
              className="min-h-11 gap-1.5 px-2.5 text-xs md:min-h-8"
            >
              <ProjectIcon name="sparkles" className="size-3.5" />
              <span>{t('calendar.vyScheduleBtn')}</span>
            </Button>
          )}
        </div>
      </div>

      {saveError !== undefined && saveError !== null && (
        <ErrorText>{errorMessage(saveError)}</ErrorText>
      )}

      {tasksTruncated && (
        <p data-testid="calendar-truncated-notice" className="text-xs text-muted-foreground">
          {t('detail.truncated', { count: String(tasks.length) })}
        </p>
      )}

      {/* @Vy Schedule & Deadline Risk Assist Panel */}
      <ProjectScheduleAssistPanel
        projectId={projectId}
        today={today}
        timeZone={timeZone}
        open={vyPanelOpen}
        onClose={() => setVyPanelOpen(false)}
        canWrite={canWrite}
        tasksById={tasksById}
        applyingTaskId={savingTaskId}
        appliedSuggestionKeys={appliedSuggestionKeys}
        onRefresh={() => setAppliedSuggestionKeys(new Set())}
        onApplySuggestion={handleApplySuggestion}
        initialResult={initialScheduleAssistResult}
      />

      {/* Desktop >= md: 7-column Mon-Sun Month / Week grid + optional Unscheduled sidebar */}
      <div
        className={cn(
          'hidden md:grid md:gap-3',
          unscheduledOpen ? 'lg:grid-cols-[minmax(0,1fr)_18rem]' : 'grid-cols-1',
        )}
      >
        <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-card">
          {/* Weekday header row */}
          <div
            className="grid grid-cols-7 border-b border-border bg-muted/40"
            data-testid="calendar-weekday-header"
          >
            {WEEKDAY_KEYS.map((key, idx) => (
              <div
                key={key}
                className={cn(
                  'px-2 py-2 text-center text-xs font-medium text-muted-foreground',
                  idx < 6 && 'border-r border-border',
                )}
              >
                {t(`calendar.weekdays.${key}`)}
              </div>
            ))}
          </div>

          {/* Month or Week grid body */}
          <div
            data-testid={mode === 'month' ? 'calendar-month-grid' : 'calendar-week-grid'}
            className="grid grid-cols-7"
          >
            {cells.map((cell, index) => {
              const bucket = bucketed.byDate.get(cell.date);
              const dayMilestones = bucket?.milestones ?? [];
              const dayTasks = bucket?.tasks ?? [];
              const totalItems = dayMilestones.length + dayTasks.length;
              const isExpanded = expandedDates.has(cell.date);
              const visibleMilestones =
                mode === 'month' && !isExpanded
                  ? dayMilestones.slice(0, MAX_MONTH_VISIBLE_ITEMS)
                  : dayMilestones;
              const remainingSlots =
                mode === 'month' && !isExpanded
                  ? Math.max(0, MAX_MONTH_VISIBLE_ITEMS - visibleMilestones.length)
                  : dayTasks.length;
              const visibleTasks = dayTasks.slice(0, remainingSlots);
              const hiddenCount = totalItems - (visibleMilestones.length + visibleTasks.length);
              const isDragTarget = dragOverDate === cell.date;
              const isLastRow = mode === 'week' || index >= cells.length - 7;

              return (
                <div
                  key={cell.date}
                  data-testid={`calendar-day-${cell.date}`}
                  data-date={cell.date}
                  data-in-month={cell.inCurrentMonth ? 'true' : 'false'}
                  data-today={cell.isToday ? 'true' : undefined}
                  onDragOver={(e) => handleDayDragOver(e, cell.date)}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dragOverDate === cell.date) {
                      setDragOverDate(null);
                    }
                  }}
                  onDrop={(e) => handleDayDrop(e, cell.date)}
                  className={cn(
                    'group flex min-w-0 flex-col gap-1 p-1.5 transition-colors',
                    mode === 'month' ? 'min-h-28' : 'min-h-80',
                    cell.weekdayIndex < 6 && 'border-r border-border',
                    !isLastRow && 'border-b border-border',
                    !cell.inCurrentMonth && mode === 'month' && 'bg-muted/25',
                    cell.isWeekend && cell.inCurrentMonth && 'bg-muted/15',
                    isDragTarget && 'bg-primary/10 ring-2 ring-inset ring-primary',
                  )}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span
                      className={cn(
                        'inline-flex h-6 min-w-6 items-center justify-center rounded-full px-1.5 text-xs font-medium tabular-nums',
                        cell.isToday
                          ? 'bg-primary text-primary-foreground'
                          : cell.inCurrentMonth || mode === 'week'
                            ? 'text-foreground'
                            : 'text-muted-foreground',
                      )}
                    >
                      {mode === 'week'
                        ? formatCalendarDayMonth(cell.date, locale)
                        : cell.dayOfMonth}
                    </span>

                    {canWrite && (
                      <QuickCreateDatePopover
                        date={cell.date}
                        locale={locale}
                        timeZone={timeZone}
                        creating={creatingTask}
                        triggerTestId={`calendar-add-task-${cell.date}`}
                        onResetSaveError={onResetSaveError}
                        onCreate={onCreateTaskOnDate}
                      />
                    )}
                  </div>

                  {/* Milestones on this date */}
                  {visibleMilestones.map((milestone) => (
                    <div
                      key={milestone.id}
                      data-testid={`calendar-milestone-${milestone.id}`}
                      className="flex items-center gap-1 rounded border border-proposal/40 bg-proposal/10 px-1.5 py-0.5 text-xs font-medium text-foreground"
                    >
                      <ProjectIcon name="flag" className="size-3 shrink-0 text-proposal" />
                      <span className="truncate">{milestone.name}</span>
                    </div>
                  ))}

                  {/* Task chips (Month) or richer cards (Week) */}
                  {visibleTasks.map((task) => {
                    const safeTitle = taskTitleText(task);
                    const pendingCreate = isPendingCreateTask(task.id);
                    const draggable = canWrite && !task.checkedOut && !pendingCreate;
                    const priority = task.priority ?? 'none';
                    const overdue = isTaskOverdue(task);
                    const assigneeName = task.assigneePositionId
                      ? seatNameById.get(task.assigneePositionId)
                      : null;

                    if (mode === 'week') {
                      return (
                        <div
                          key={task.id}
                          data-testid={`calendar-task-${task.id}`}
                          data-pending-create={pendingCreate ? 'true' : undefined}
                          aria-busy={pendingCreate ? 'true' : undefined}
                          data-task-date={cell.date}
                          draggable={draggable}
                          onDragStart={(e) => handleDragStart(e, task)}
                          onDragEnd={handleDragEnd}
                          className={cn(
                            'rounded-md border bg-background p-2 text-xs shadow-2xs transition-colors',
                            overdue ? 'border-destructive/45' : 'border-border',
                            draggable && 'cursor-grab active:cursor-grabbing hover:border-primary/45',
                            pendingCreate && 'opacity-85',
                            draggingTaskId === task.id && 'opacity-50',
                          )}
                        >
                          <div className="flex items-start justify-between gap-1">
                            <button
                              type="button"
                              disabled={pendingCreate}
                              onClick={() => {
                                if (!pendingCreate) onEditTask(task);
                              }}
                              className="min-w-0 flex-1 space-y-1 rounded text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default"
                            >
                              <div className="flex flex-wrap items-center gap-1">
                                <span
                                  aria-hidden="true"
                                  className={cn('size-2 shrink-0 rounded-full', STATUS_DOT_CLASS[task.status])}
                                />
                                {displayPrefs.properties.priority && priority !== 'none' && (
                                  <span
                                    aria-hidden="true"
                                    className={cn('size-2 shrink-0 rounded-full', PRIORITY_DOT_CLASS[priority])}
                                  />
                                )}
                                {displayPrefs.properties.id && task.taskKey && (
                                  <span className="font-mono text-xs text-muted-foreground">
                                    {task.taskKey}
                                  </span>
                                )}
                              </div>
                              <p
                                className={cn(
                                  'line-clamp-2 font-medium leading-snug text-foreground',
                                  task.status === 'done' && 'line-through text-muted-foreground',
                                )}
                              >
                                {safeTitle}
                              </p>
                              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                <span>{tt(`status.${task.status}`)}</span>
                                {displayPrefs.properties.assignee && assigneeName && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="truncate">{assigneeName}</span>
                                  </>
                                )}
                              </div>
                            </button>

                            {canWrite && (
                              <TaskQuickReschedulePopover
                                task={task}
                                today={today}
                                timeZone={timeZone}
                                locale={locale}
                                disabled={!canWrite || task.checkedOut || pendingCreate}
                                busy={savingTaskId === task.id}
                                triggerTestId={`calendar-reschedule-trigger-${task.id}`}
                                compact
                                onReschedule={(nextDay, onDone) => performReschedule(task, nextDay, onDone)}
                              />
                            )}
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={task.id}
                        data-testid={`calendar-task-${task.id}`}
                        data-pending-create={pendingCreate ? 'true' : undefined}
                        aria-busy={pendingCreate ? 'true' : undefined}
                        data-task-date={cell.date}
                        draggable={draggable}
                        onDragStart={(e) => handleDragStart(e, task)}
                        onDragEnd={handleDragEnd}
                        className={cn(
                          'flex items-center justify-between gap-0.5 rounded border bg-background px-1.5 py-0.5 text-xs transition-colors',
                          overdue ? 'border-destructive/45' : 'border-border',
                          draggable && 'cursor-grab active:cursor-grabbing hover:border-primary/45',
                          pendingCreate && 'opacity-85',
                          draggingTaskId === task.id && 'opacity-50',
                        )}
                      >
                        <button
                          type="button"
                          disabled={pendingCreate}
                          onClick={() => {
                            if (!pendingCreate) onEditTask(task);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-1 rounded py-0.5 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default"
                        >
                          <span
                            aria-hidden="true"
                            className={cn('size-1.5 shrink-0 rounded-full', STATUS_DOT_CLASS[task.status])}
                          />
                          {displayPrefs.properties.priority && priority !== 'none' && (
                            <span
                              aria-hidden="true"
                              className={cn('size-1.5 shrink-0 rounded-full', PRIORITY_DOT_CLASS[priority])}
                            />
                          )}
                          {displayPrefs.properties.id && task.taskKey && (
                            <span className="hidden shrink-0 font-mono text-xs text-muted-foreground xl:inline">
                              {task.taskKey}
                            </span>
                          )}
                          <span
                            className={cn(
                              'truncate font-medium text-foreground',
                              task.status === 'done' && 'line-through text-muted-foreground',
                            )}
                          >
                            {safeTitle}
                          </span>
                        </button>

                        {canWrite && (
                          <TaskQuickReschedulePopover
                            task={task}
                            today={today}
                            timeZone={timeZone}
                            locale={locale}
                            disabled={!canWrite || task.checkedOut || pendingCreate}
                            busy={savingTaskId === task.id}
                            triggerTestId={`calendar-reschedule-trigger-${task.id}`}
                            compact
                            onReschedule={(nextDay, onDone) => performReschedule(task, nextDay, onDone)}
                          />
                        )}
                      </div>
                    );
                  })}

                  {mode === 'month' && hiddenCount > 0 && (
                    <button
                      type="button"
                      data-testid={`calendar-more-${cell.date}`}
                      onClick={() => toggleDateExpand(cell.date)}
                      className="rounded px-1.5 py-0.5 text-left text-xs font-medium text-primary hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      {t('calendar.moreItems', { count: String(hiddenCount) })}
                    </button>
                  )}
                  {mode === 'month' && isExpanded && totalItems > MAX_MONTH_VISIBLE_ITEMS && (
                    <button
                      type="button"
                      data-testid={`calendar-less-${cell.date}`}
                      onClick={() => toggleDateExpand(cell.date)}
                      className="rounded px-1.5 py-0.5 text-left text-xs font-medium text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      {t('calendar.showLess')}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {unscheduledOpen &&
          renderUnscheduledPanel('calendar-unscheduled-panel', 'calendar-unscheduled-task')}
      </div>

      {/* Mobile < md (375px): zero-overflow vertical day-grouped agenda list */}
      <div data-testid="calendar-mobile-agenda" className="space-y-3 md:hidden">
        {unscheduledOpen &&
          renderUnscheduledPanel(
            'calendar-mobile-unscheduled-panel',
            'calendar-mobile-unscheduled-task',
          )}

        {mobileAgendaCells.length === 0 ? (
          <Card className="space-y-2 p-4 text-center">
            <p className="text-xs text-muted-foreground">{t('calendar.agendaEmpty')}</p>
            {canWrite && (
              <div className="flex justify-center">
                <QuickCreateDatePopover
                  date={today}
                  locale={locale}
                  timeZone={timeZone}
                  creating={creatingTask}
                  triggerTestId={`calendar-mobile-add-task-${today}`}
                  triggerLabel={t('calendar.addTaskShort')}
                  onResetSaveError={onResetSaveError}
                  onCreate={onCreateTaskOnDate}
                />
              </div>
            )}
          </Card>
        ) : (
          mobileAgendaCells.map((cell) => {
            const bucket = bucketed.byDate.get(cell.date);
            const dayMilestones = bucket?.milestones ?? [];
            const dayTasks = bucket?.tasks ?? [];
            const weekdayKey = WEEKDAY_KEYS[cell.weekdayIndex] ?? 'mon';

            return (
              <Card
                key={cell.date}
                data-testid={`calendar-agenda-day-${cell.date}`}
                className={cn(
                  'space-y-2 p-3',
                  cell.isToday && 'border-primary/45 bg-primary/5',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-semibold text-foreground">
                      {t(`calendar.weekdays.${weekdayKey}`)},{' '}
                      {formatCalendarDateShort(cell.date, locale)}
                    </span>
                    {cell.isToday && <Badge variant="brand">{t('calendar.today')}</Badge>}
                  </div>
                  {canWrite && (
                    <QuickCreateDatePopover
                      date={cell.date}
                      locale={locale}
                      timeZone={timeZone}
                      creating={creatingTask}
                      triggerTestId={`calendar-mobile-add-task-${cell.date}`}
                      triggerLabel={t('calendar.addTaskShort')}
                      onResetSaveError={onResetSaveError}
                      onCreate={onCreateTaskOnDate}
                    />
                  )}
                </div>

                {dayMilestones.map((milestone) => (
                  <div
                    key={milestone.id}
                    data-testid={`calendar-mobile-milestone-${milestone.id}`}
                    className="flex items-center gap-1.5 rounded-md border border-proposal/40 bg-proposal/10 px-2.5 py-2 text-xs font-medium text-foreground"
                  >
                    <ProjectIcon name="flag" className="size-3.5 shrink-0 text-proposal" />
                    <span className="truncate">{milestone.name}</span>
                  </div>
                ))}

                {dayTasks.length === 0 && dayMilestones.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('calendar.noTasksOnDay')}</p>
                ) : (
                  <ul className="space-y-1.5">
                    {dayTasks.map((task) => {
                      const safeTitle = taskTitleText(task);
                      const pendingCreate = isPendingCreateTask(task.id);
                      const priority = task.priority ?? 'none';
                      const overdue = isTaskOverdue(task);
                      const assigneeName = task.assigneePositionId
                        ? seatNameById.get(task.assigneePositionId)
                        : null;
                      return (
                        <li
                          key={task.id}
                          data-testid={`calendar-mobile-task-${task.id}`}
                          data-pending-create={pendingCreate ? 'true' : undefined}
                          aria-busy={pendingCreate ? 'true' : undefined}
                          className={cn(
                            'flex items-center justify-between gap-1.5 rounded-md border bg-background px-2.5 py-1.5',
                            overdue ? 'border-destructive/45' : 'border-border',
                            pendingCreate && 'opacity-85',
                          )}
                        >
                          <button
                            type="button"
                            disabled={pendingCreate}
                            onClick={() => {
                              if (!pendingCreate) onEditTask(task);
                            }}
                            className="flex min-h-11 min-w-0 flex-1 flex-col items-start justify-center gap-0.5 rounded text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default"
                          >
                            <div className="flex w-full items-center gap-1.5">
                              <span
                                aria-hidden="true"
                                className={cn('size-2 shrink-0 rounded-full', STATUS_DOT_CLASS[task.status])}
                              />
                              {displayPrefs.properties.priority && priority !== 'none' && (
                                <span
                                  aria-hidden="true"
                                  className={cn('size-2 shrink-0 rounded-full', PRIORITY_DOT_CLASS[priority])}
                                />
                              )}
                              {displayPrefs.properties.id && task.taskKey && (
                                <span className="shrink-0 font-mono text-xs text-muted-foreground">
                                  {task.taskKey}
                                </span>
                              )}
                              <span
                                className={cn(
                                  'truncate text-sm font-medium text-foreground',
                                  task.status === 'done' && 'line-through text-muted-foreground',
                                )}
                              >
                                {safeTitle}
                              </span>
                            </div>
                            <span className="text-xs text-muted-foreground">
                              {tt(`status.${task.status}`)}
                              {displayPrefs.properties.assignee && assigneeName ? ` · ${assigneeName}` : ''}
                            </span>
                          </button>

                          {canWrite && (
                            <TaskQuickReschedulePopover
                              task={task}
                              today={today}
                              timeZone={timeZone}
                              locale={locale}
                              disabled={!canWrite || task.checkedOut || pendingCreate}
                              busy={savingTaskId === task.id}
                              triggerTestId={`calendar-mobile-reschedule-trigger-${task.id}`}
                              compact
                              onReschedule={(nextDay, onDone) => performReschedule(task, nextDay, onDone)}
                            />
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Card>
            );
          })
        )}
      </div>
    </section>
  );
}
