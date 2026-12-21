// SPDX-License-Identifier: AGPL-3.0-only
// Interactive Drag-and-Drop Hourly Timebox Calendar for My Work (#8566, Epic #8564).
// Supports Timegrid (default, 07:00-21:00, 30-min slots, 1-col Day & 7-col Week) and Agenda layouts,
// drag-and-drop scheduling & rescheduling, click-empty-slot popover (pick existing or quick-create),
// quick duration pills (15/30/45/60/90/120p) + bottom drag/keyboard resize handle,
// overlap conflict badges, Vietnamese public holiday column headers, daily planned-hours meter,
// current-time line, and keyboard-accessible unscheduled work tray.
import { Link } from '@tanstack/react-router';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { useTranslations } from 'use-intl';
import {
  TODO_DURATION_MAX,
  TODO_DURATION_MIN,
  TODO_TITLE_MAX,
  type MyWorkTask,
  type PublicHoliday,
  type TodoPriority,
  type TodoSummary,
  type WorkingHours,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../../i18n/locale.ts';
import {
  formatDayBucketShort,
  formatDayBucketWeekday,
  parseHmMinutes,
  type MyWorkCalendarItem,
  type MyWorkCalendarMode,
} from '../../lib/my-work.ts';
import { isOptimisticTodoId } from '../../lib/my-work-optimistic.ts';
import {
  TIMEBOX_DEFAULT_DURATION_MINUTES,
  TIMEBOX_DRAG_MIME,
  TIMEBOX_DURATION_PILLS,
  TIMEBOX_END_HOUR,
  TIMEBOX_HOURS,
  TIMEBOX_MIN_UNOBSCURED_TARGET_PX,
  TIMEBOX_RESIZE_STEP_MINUTES,
  TIMEBOX_SLOTS,
  TIMEBOX_SLOT_MINUTES,
  TIMEBOX_START_HOUR,
  TIMEBOX_START_MIN,
  TIMEBOX_TOTAL_MIN,
  TIMEBOX_TRAY_QUICK_DURATIONS,
  computeDayCapacityMetrics,
  computeObscuredTimeboxSlotTimes,
  computeWeeklyCapacitySummary,
  currentTimeIndicatorPosition,
  detectTimeboxConflicts,
  durationFromResizeDeltaPx,
  findNextFreeTimeboxSlot,
  formatCapacityHoursNumber,
  hasUnobscuredTargetArea,
  layoutDayTimeboxBlocks,
  parseTimeboxDragPayload,
  serializeTimeboxDragPayload,
  snapDurationMinutes,
  sumPlannedMinutes,
  vietnamHolidaysForDays,
  workingWindowsForDay,
  type BoxRect,
  type DayCapacityMetrics,
  type MinuteInterval,
  type MyWorkCalendarLayout,
  type PlannedMinutesSummary,
  type SmartFreeSlotResult,
  type TimeboxConflictInfo,
  type TimeboxDragPayload,
  type TimeboxPositionedBlock,
} from '../../lib/my-work-timebox.ts';
import { taskTitleText } from '../../lib/task-title.ts';

const PRIORITY_BADGE_VARIANT: Record<TodoPriority, 'destructive' | 'warning' | 'brand' | 'outline'> = {
  1: 'destructive',
  2: 'warning',
  3: 'brand',
  4: 'outline',
};

const DEFAULT_HOUR_HEIGHT_PX = 88; // 44px per 30-min slot (h-11)
const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect;

export interface MyWorkTimeboxCalendarProps {
  slug: string;
  locale: Locale;
  timeZone: string;
  today: string;
  calendarMode: MyWorkCalendarMode;
  calendarAnchor: string;
  days: readonly string[];
  rangeLabel: string;
  itemsByDay: Readonly<Record<string, readonly MyWorkCalendarItem[]>>;
  unscheduledTodos: readonly TodoSummary[];
  teamTasks?: readonly MyWorkTask[] | undefined;
  workingHours?: WorkingHours | null | undefined;
  writer: boolean;
  projectsActive: boolean;
  timeblockPending: boolean;
  untimeblockPending: boolean;
  creatingMeetingPrepId: string | null;
  defaultLayout?: MyWorkCalendarLayout | undefined;
  nowMs?: number | undefined;
  onTimeblockTodo: (input: {
    todoId: string;
    revision: number;
    dueOn: string;
    dueTime: string;
    durationMinutes: number;
  }) => void;
  onUntimeblockTodo: (input: { todoId: string; revision: number; title: string }) => void;
  onCreateTimeblockedTodo: (input: {
    title: string;
    dueOn: string;
    dueTime: string;
    durationMinutes: number;
  }) => void;
  onOpenEditTimeblock: (todo: TodoSummary, fallbackDay: string, fallbackTime: string) => void;
  onScheduleTeamTask: (item: MyWorkCalendarItem) => void;
  onOpenMeetingPrep: (item: MyWorkCalendarItem) => void;
  onOpenVyPlanner?: (() => void) | undefined;
  onNoFreeSlot?: (() => void) | undefined;
}

function formatPlannedSummary(
  summary: PlannedMinutesSummary,
  t: ReturnType<typeof useTranslations<'myWork'>>,
): string {
  if (summary.totalMinutes <= 0) return t('calendar.plannedZero');
  if (summary.hours === 0) return t('calendar.plannedMinutesOnly', { minutes: summary.remainingMinutes });
  if (summary.remainingMinutes === 0) return t('calendar.plannedHoursOnly', { hours: summary.hours });
  return t('calendar.plannedHoursMinutes', { hours: summary.hours, minutes: summary.remainingMinutes });
}

function calendarKindLabel(
  item: MyWorkCalendarItem,
  t: ReturnType<typeof useTranslations<'myWork'>>,
): string {
  if (item.source === 'todo') return t('calendar.todoLabel');
  if (item.source === 'team_task') return t('teamTask');
  if (item.source === 'meeting') return t('calendar.meetingLabel');
  if (item.kind === 'time_off') return t('calendar.timeOffLabel');
  if (item.kind === 'booking') return t('calendar.bookingLabel');
  return item.title === null ? t('calendar.externalBusy') : t('calendar.busyBlock');
}

function DayHeaderBadges({
  day,
  isToday,
  holiday,
  planned,
  capacity,
  t,
}: {
  day: string;
  isToday: boolean;
  holiday: PublicHoliday | undefined;
  planned: PlannedMinutesSummary;
  capacity: DayCapacityMetrics;
  t: ReturnType<typeof useTranslations<'myWork'>>;
}) {
  const usedHours = formatCapacityHoursNumber(capacity.totalLoadMinutes);
  const totalHours = formatCapacityHoursNumber(capacity.workingMinutes);
  const barWidthPct = Math.min(100, Math.max(0, capacity.utilizationPct));
  const barToneClass =
    capacity.status === 'overloaded'
      ? 'bg-destructive'
      : capacity.status === 'tight'
        ? 'bg-warning'
        : 'bg-primary';

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-1">
        {isToday && <Badge variant="brand">{t('calendar.today')}</Badge>}
        {holiday && (
          <Badge
            variant="warning"
            data-testid={`calendar-holiday-badge-${day}`}
            className="max-w-full truncate"
          >
            {holiday.name}
          </Badge>
        )}
        {capacity.status === 'off_day' && (
          <Badge
            variant="outline"
            data-testid={`calendar-capacity-off-${day}`}
          >
            {holiday ? t('calendar.capacityHolidayOff') : t('calendar.capacityDayOff')}
          </Badge>
        )}
        <Badge
          variant="secondary"
          data-testid={`calendar-planned-meter-${day}`}
          className="tabular-nums"
        >
          {formatPlannedSummary(planned, t)}
        </Badge>
      </div>
      {capacity.status !== 'off_day' && (
        <div
          data-testid={`calendar-capacity-meter-${day}`}
          data-capacity-status={capacity.status}
          className="space-y-1 pt-0.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
            <span
              data-testid={`calendar-capacity-ratio-${day}`}
              className={cn(
                'tabular-nums font-medium',
                capacity.status === 'overloaded'
                  ? 'text-destructive'
                  : capacity.status === 'tight'
                    ? 'text-warning'
                    : 'text-subtle-foreground',
              )}
            >
              {t('calendar.capacityRatio', { used: usedHours, total: totalHours })}
            </span>
            {capacity.status === 'overloaded' && (
              <Badge
                variant="destructive"
                data-testid={`calendar-overload-badge-${day}`}
              >
                {t('calendar.capacityOverloaded')}
              </Badge>
            )}
          </div>
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={barWidthPct}
            aria-label={t('calendar.capacityMeterAria', {
              day,
              used: usedHours,
              total: totalHours,
              pct: String(capacity.utilizationPct),
            })}
            data-testid={`calendar-capacity-bar-${day}`}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          >
            <div
              data-testid={`calendar-capacity-fill-${day}`}
              className={cn('h-full rounded-full transition-all motion-reduce:transition-none', barToneClass)}
              style={{ width: `${barWidthPct}%` }}
            />
          </div>
        </div>
      )}
    </div>
  );
}

/** Keyboard-accessible slot picker popover for scheduling an unscheduled personal to-do without pointer drag. */
export function UnscheduledTodoSlotPicker({
  todo,
  days,
  defaultDay,
  getSuggestedSlot,
  locale,
  pending,
  onConfirm,
}: {
  todo: TodoSummary;
  days: readonly string[];
  defaultDay: string;
  getSuggestedSlot?: (() => SmartFreeSlotResult | null) | undefined;
  locale: Locale;
  pending: boolean;
  onConfirm: (input: {
    todoId: string;
    revision: number;
    dueOn: string;
    dueTime: string;
    durationMinutes: number;
  }) => void;
}) {
  const t = useTranslations('myWork');
  const isBlocked = pending || isOptimisticTodoId(todo.id);
  const [open, setOpen] = useState(false);
  const fallbackDay = todo.dueOn && days.includes(todo.dueOn) ? todo.dueOn : defaultDay;
  const [selectedDay, setSelectedDay] = useState(fallbackDay);
  const [selectedTime, setSelectedTime] = useState(todo.dueTime ?? '09:00');
  const [durationMinutes, setDurationMinutes] = useState(
    todo.durationMinutes ?? TIMEBOX_DEFAULT_DURATION_MINUTES,
  );

  const handleOpenChange = (nextOpen: boolean) => {
    const allowedOpen = nextOpen && !isBlocked;
    if (allowedOpen && !open) {
      // Seed day and time from one consistent source only when transitioning closed -> open,
      // so background clock ticks or query refetches never overwrite active user edits.
      if (todo.dueTime) {
        setSelectedDay(fallbackDay);
        setSelectedTime(todo.dueTime);
      } else {
        const suggested = getSuggestedSlot?.() ?? null;
        setSelectedDay(suggested?.day ?? fallbackDay);
        setSelectedTime(suggested?.startTime ?? '09:00');
      }
      setDurationMinutes(todo.durationMinutes ?? TIMEBOX_DEFAULT_DURATION_MINUTES);
    }
    setOpen(allowedOpen);
  };

  const dayOptions = useMemo(() => {
    const list = [...days];
    if (selectedDay && !list.includes(selectedDay)) {
      list.unshift(selectedDay);
    }
    return list;
  }, [days, selectedDay]);

  const timeOptions = useMemo(() => {
    const list = TIMEBOX_SLOTS.map((slot) => slot.time);
    if (selectedTime && !list.includes(selectedTime)) {
      list.unshift(selectedTime);
    }
    return list;
  }, [selectedTime]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!selectedDay || isBlocked) return;
    onConfirm({
      todoId: todo.id,
      revision: todo.revision,
      dueOn: selectedDay,
      dueTime: selectedTime,
      durationMinutes,
    });
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={isBlocked}
            aria-label={t('calendar.scheduleToCalendarAria', { title: todo.title })}
            data-testid={`calendar-open-timeblock-${todo.id}`}
            className="gap-1 max-md:min-h-11"
          />
        }
      >
        <ProjectIcon name="calendar" className="size-3.5" />
        <span>{t('calendar.scheduleToCalendar')}</span>
      </PopoverTrigger>
      <PopoverContent align="end" data-testid={`calendar-slot-picker-${todo.id}`} className="w-72 p-3">
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="space-y-0.5">
            <p className="text-xs font-semibold text-foreground">{t('calendar.slotPickerTitle')}</p>
            <p className="truncate text-xs text-subtle-foreground">{todo.title}</p>
          </div>
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('calendar.slotPickerDayLabel')}</span>
            <NativeSelect
              value={selectedDay}
              onChange={(e) => setSelectedDay(e.target.value)}
              aria-label={t('calendar.slotPickerDayLabel')}
              data-testid={`calendar-slot-picker-day-${todo.id}`}
              className="mt-1 w-full text-xs"
            >
              {dayOptions.map((d) => (
                <NativeSelectOption key={d} value={d}>
                  {formatDayBucketWeekday(d, locale)} {formatDayBucketShort(d, locale)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('calendar.slotPickerTimeLabel')}</span>
            <NativeSelect
              value={selectedTime}
              onChange={(e) => setSelectedTime(e.target.value)}
              aria-label={t('calendar.slotPickerTimeLabel')}
              data-testid={`calendar-slot-picker-time-${todo.id}`}
              className="mt-1 w-full text-xs tabular-nums"
            >
              {timeOptions.map((slotTime) => (
                <NativeSelectOption key={slotTime} value={slotTime}>
                  {slotTime}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <div className="space-y-1 text-xs">
            <span className="block text-subtle-foreground">{t('calendar.slotPickerDurationLabel')}</span>
            <div className="flex flex-wrap gap-1" role="group" aria-label={t('calendar.slotPickerDurationLabel')}>
              {TIMEBOX_DURATION_PILLS.map((minutes) => (
                <Button
                  key={minutes}
                  type="button"
                  size="xs"
                  variant={durationMinutes === minutes ? 'default' : 'outline'}
                  aria-pressed={durationMinutes === minutes}
                  data-testid={`calendar-slot-picker-duration-${todo.id}-${minutes}`}
                  onClick={() => setDurationMinutes(minutes)}
                >
                  {t('calendar.minutesShort', { minutes })}
                </Button>
              ))}
            </div>
          </div>
          <Button
            type="submit"
            size="sm"
            loading={pending}
            disabled={isBlocked}
            data-testid={`calendar-slot-picker-confirm-${todo.id}`}
            className="w-full"
          >
            {t('calendar.slotPickerConfirm')}
          </Button>
        </form>
      </PopoverContent>
    </Popover>
  );
}

/** Empty-slot quick schedule popover: pick an existing unscheduled to-do or create a new timeblocked one. */
export function EmptySlotSchedulePanel({
  day,
  time,
  locale,
  unscheduledTodos,
  pending,
  onPickTodo,
  onCreateTodo,
}: {
  day: string;
  time: string;
  locale: Locale;
  unscheduledTodos: readonly TodoSummary[];
  pending: boolean;
  onPickTodo: (todo: TodoSummary, durationMinutes: number) => void;
  onCreateTodo: (title: string, durationMinutes: number) => void;
}) {
  const t = useTranslations('myWork');
  const [title, setTitle] = useState('');
  const [durationMinutes, setDurationMinutes] = useState<number>(TIMEBOX_DEFAULT_DURATION_MINUTES);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || pending) return;
    onCreateTodo(trimmed.slice(0, TODO_TITLE_MAX), durationMinutes);
    setTitle('');
  };

  return (
    <div data-testid="timebox-slot-popover" className="space-y-3">
      <div className="space-y-0.5">
        <p className="text-xs font-semibold text-foreground">{t('calendar.slotPopoverTitle', { time })}</p>
        <p className="text-xs text-subtle-foreground">
          {t('calendar.slotPopoverDayLabel', {
            day: `${formatDayBucketWeekday(day, locale)} ${formatDayBucketShort(day, locale)}`,
          })}
        </p>
      </div>

      <div className="space-y-1 text-xs">
        <span className="block text-subtle-foreground">{t('calendar.slotPickerDurationLabel')}</span>
        <div className="flex flex-wrap gap-1" role="group" aria-label={t('calendar.slotPickerDurationLabel')}>
          {TIMEBOX_DURATION_PILLS.map((minutes) => (
            <Button
              key={minutes}
              type="button"
              size="xs"
              variant={durationMinutes === minutes ? 'default' : 'outline'}
              aria-pressed={durationMinutes === minutes}
              data-testid={`timebox-slot-duration-${minutes}`}
              onClick={() => setDurationMinutes(minutes)}
            >
              {t('calendar.minutesShort', { minutes })}
            </Button>
          ))}
        </div>
      </div>

      <form onSubmit={handleSubmit} className="space-y-2 border-t border-border pt-2.5">
        <label className="block text-xs">
          <span className="text-subtle-foreground">{t('calendar.slotCreateLabel')}</span>
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={TODO_TITLE_MAX}
            placeholder={t('calendar.slotCreatePlaceholder')}
            aria-label={t('calendar.slotCreateLabel')}
            data-testid="timebox-slot-create-input"
            className="mt-1 h-9 text-xs"
          />
        </label>
        <Button
          type="submit"
          size="sm"
          loading={pending}
          disabled={!title.trim() || pending}
          data-testid="timebox-slot-create-submit"
          className="w-full"
        >
          {t('calendar.slotCreateSubmit')}
        </Button>
      </form>

      {unscheduledTodos.length > 0 && (
        <div className="space-y-1.5 border-t border-border pt-2.5">
          <p className="text-xs font-medium text-subtle-foreground">{t('calendar.slotPickExistingLabel')}</p>
          <ul className="max-h-40 space-y-1 overflow-y-auto">
            {unscheduledTodos.slice(0, 8).map((todo) => {
              const isOptimistic = isOptimisticTodoId(todo.id);
              return (
                <li key={todo.id}>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={pending || isOptimistic}
                    data-testid={`timebox-slot-pick-todo-${todo.id}`}
                    onClick={() => {
                      if (!pending && !isOptimistic) onPickTodo(todo, durationMinutes);
                    }}
                    className="w-full justify-start truncate text-left text-xs font-normal"
                  >
                    <span className="truncate">{todo.title}</span>
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Quick duration pills popover for resizing a scheduled personal to-do timeblock. */
function TimeblockDurationPopover({
  todo,
  day,
  startTime,
  currentDuration,
  pending,
  onSelectDuration,
}: {
  todo: TodoSummary;
  day: string;
  startTime: string;
  currentDuration: number;
  pending: boolean;
  onSelectDuration: (durationMinutes: number) => void;
}) {
  const t = useTranslations('myWork');
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={pending}
            data-testid={`calendar-duration-trigger-${todo.id}`}
            className="h-6 px-1.5 text-xs tabular-nums"
          />
        }
      >
        <span>{t('calendar.minutesShort', { minutes: currentDuration })}</span>
        <span className="sr-only">
          {' '}
          ({t('calendar.durationPopoverTitle')}: {todo.title}, {day} {startTime})
        </span>
      </PopoverTrigger>
      <PopoverContent align="start" data-testid={`calendar-duration-popover-${todo.id}`} className="w-60 p-3">
        <div className="space-y-2">
          <p className="text-xs font-semibold text-foreground">{t('calendar.durationPopoverTitle')}</p>
          <div className="flex flex-wrap gap-1" role="group" aria-label={t('calendar.durationPopoverTitle')}>
            {TIMEBOX_DURATION_PILLS.map((minutes) => (
              <Button
                key={minutes}
                type="button"
                size="xs"
                variant={currentDuration === minutes ? 'default' : 'outline'}
                aria-pressed={currentDuration === minutes}
                disabled={pending}
                data-testid={`calendar-duration-pill-${todo.id}-${minutes}`}
                onClick={() => {
                  onSelectDuration(minutes);
                  setOpen(false);
                }}
              >
                {t('calendar.minutesShort', { minutes })}
              </Button>
            ))}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function MyWorkTimeboxCalendar({
  slug,
  locale,
  timeZone,
  today,
  calendarMode,
  calendarAnchor,
  days,
  rangeLabel,
  itemsByDay,
  unscheduledTodos,
  teamTasks = [],
  workingHours,
  writer,
  projectsActive,
  timeblockPending,
  untimeblockPending,
  creatingMeetingPrepId,
  defaultLayout = 'timegrid',
  nowMs,
  onTimeblockTodo,
  onUntimeblockTodo,
  onCreateTimeblockedTodo,
  onOpenEditTimeblock,
  onScheduleTeamTask,
  onOpenMeetingPrep,
  onOpenVyPlanner,
  onNoFreeSlot,
}: MyWorkTimeboxCalendarProps) {
  const t = useTranslations('myWork');
  const [layout, setLayout] = useState<MyWorkCalendarLayout>(defaultLayout);
  const [dragOverSlot, setDragOverSlot] = useState<{ day: string; time: string } | null>(null);
  const [activeSlotPopover, setActiveSlotPopover] = useState<{ day: string; time: string } | null>(null);
  const [focusedDay, setFocusedDay] = useState<string | null>(null);
  const [resizing, setResizing] = useState<{
    todoId: string;
    durationMinutes: number;
  } | null>(null);
  const [liveNowMs, setLiveNowMs] = useState<number | null>(() => nowMs ?? null);

  const activeDragRef = useRef<TimeboxDragPayload | null>(null);
  const resizeSessionRef = useRef<{
    todo: TodoSummary;
    day: string;
    startTime: string;
    startMin: number;
    startY: number;
    initialDuration: number;
    hourHeightPx: number;
    latestDuration: number;
  } | null>(null);
  const gridRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const dayHeaderRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const slotButtonRefs = useRef<Record<string, HTMLElement | null>>({});
  const hourlyBodyRef = useRef<HTMLDivElement | null>(null);
  const [domObscuredSlotKeys, setDomObscuredSlotKeys] = useState<ReadonlySet<string>>(() => new Set());

  const closeSlotPopover = (restoreKey?: string) => {
    setActiveSlotPopover(null);
    if (restoreKey) {
      window.requestAnimationFrame(() => {
        slotButtonRefs.current[restoreKey]?.focus();
      });
    }
  };

  useEffect(() => {
    if (nowMs !== undefined) {
      setLiveNowMs(nowMs);
      return;
    }
    setLiveNowMs(Date.now());
    const timer = window.setInterval(() => {
      setLiveNowMs(Date.now());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [nowMs]);

  const daysKey = days.join(',');
  useEffect(() => {
    setFocusedDay(null);
  }, [daysKey]);

  const holidaysByDay = useMemo(() => vietnamHolidaysForDays(days), [days]);

  const dayComputations = useMemo(() => {
    const out: Record<
      string,
      {
        items: readonly MyWorkCalendarItem[];
        layout: ReturnType<typeof layoutDayTimeboxBlocks>;
        obscuredSlotTimes: ReadonlySet<string>;
        conflicts: Record<string, TimeboxConflictInfo>;
        planned: PlannedMinutesSummary;
        workWindows: readonly MinuteInterval[];
        capacity: DayCapacityMetrics;
      }
    > = {};
    for (const day of days) {
      const items = itemsByDay[day] ?? [];
      const holiday = holidaysByDay[day];
      const dayLayout = layoutDayTimeboxBlocks(items);
      out[day] = {
        items,
        layout: dayLayout,
        obscuredSlotTimes: computeObscuredTimeboxSlotTimes(dayLayout.blocks, { writer }),
        conflicts: detectTimeboxConflicts(items),
        planned: sumPlannedMinutes(items),
        workWindows: workingWindowsForDay(day, workingHours, holiday, timeZone),
        capacity: computeDayCapacityMetrics(day, items, workingHours, holiday, timeZone),
      };
    }
    return out;
  }, [days, itemsByDay, workingHours, holidaysByDay, timeZone, writer]);

  // Measure actual rendered block cards against slot buttons so cards whose content grows
  // taller than their scheduled slot (e.g. wrapped week headers, conflict badges, or mobile
  // touch targets) also disable any underlying slot left with < 24px unobscured area.
  useIsomorphicLayoutEffect(() => {
    if (layout !== 'timegrid') {
      setDomObscuredSlotKeys((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }

    const minClearTargetPx = TIMEBOX_MIN_UNOBSCURED_TARGET_PX + 1;
    const measure = () => {
      const next = new Set<string>();
      for (const day of days) {
        const gridEl = gridRefs.current[day];
        if (!gridEl || typeof gridEl.querySelectorAll !== 'function') continue;
        const cardNodes = gridEl.querySelectorAll('[data-timebox-block-card]');
        if (cardNodes.length === 0) continue;

        // Require stacked layout geometry so constant stub rects in headless test DOMs do not mark every slot obscured.
        const firstSlot = TIMEBOX_SLOTS[0];
        const secondSlot = TIMEBOX_SLOTS[1];
        const firstEl = firstSlot ? slotButtonRefs.current[`${day}|${firstSlot.time}`] : null;
        const secondEl = secondSlot ? slotButtonRefs.current[`${day}|${secondSlot.time}`] : null;
        if (
          !firstEl
          || !secondEl
          || typeof firstEl.getBoundingClientRect !== 'function'
          || typeof secondEl.getBoundingClientRect !== 'function'
        ) {
          continue;
        }
        const firstRect = firstEl.getBoundingClientRect();
        const secondRect = secondEl.getBoundingClientRect();
        if (firstRect.height <= 0 || secondRect.top <= firstRect.top) continue;

        const cardRects: BoxRect[] = [];
        for (const cardNode of cardNodes) {
          if (typeof cardNode.getBoundingClientRect !== 'function') continue;
          const rect = cardNode.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            cardRects.push(rect);
          }
        }
        if (cardRects.length === 0) continue;

        for (const slot of TIMEBOX_SLOTS) {
          const slotKey = `${day}|${slot.time}`;
          const slotEl = slotButtonRefs.current[slotKey];
          if (!slotEl || typeof slotEl.getBoundingClientRect !== 'function') continue;
          const slotRect = slotEl.getBoundingClientRect();
          if (slotRect.width <= 0 || slotRect.height <= 0) continue;
          if (!hasUnobscuredTargetArea(slotRect, cardRects, minClearTargetPx)) {
            next.add(slotKey);
          }
        }
      }

      setDomObscuredSlotKeys((prev) => {
        if (prev.size === next.size) {
          let same = true;
          for (const key of next) {
            if (!prev.has(key)) {
              same = false;
              break;
            }
          }
          if (same) return prev;
        }
        return next;
      });
    };

    measure();

    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(() => {
      measure();
    });
    const bodyEl = hourlyBodyRef.current;
    if (bodyEl) observer.observe(bodyEl);
    for (const day of days) {
      const gridEl = gridRefs.current[day];
      if (!gridEl || typeof gridEl.querySelectorAll !== 'function') continue;
      for (const cardNode of gridEl.querySelectorAll('[data-timebox-block-card]')) {
        observer.observe(cardNode);
      }
    }
    return () => {
      observer.disconnect();
    };
  }, [layout, calendarMode, days, dayComputations, writer, resizing]);

  const weeklyCapacity = useMemo(() => {
    const map: Record<string, DayCapacityMetrics | undefined> = {};
    for (const day of days) {
      map[day] = dayComputations[day]?.capacity;
    }
    return computeWeeklyCapacitySummary(days, map);
  }, [days, dayComputations]);

  const defaultSmartMinDay = days.includes(today) ? today : (days[0] ?? calendarAnchor);

  const resolveSmartSlot = (
    durationMinutes: number,
    preferredDay: string | null | undefined,
    effectiveNowMs: number | null,
  ): SmartFreeSlotResult | null => {
    const preferredMinDay =
      preferredDay && days.includes(preferredDay) ? preferredDay : defaultSmartMinDay;
    const primary = findNextFreeTimeboxSlot(
      days,
      itemsByDay,
      workingHours,
      holidaysByDay,
      durationMinutes,
      preferredMinDay,
      effectiveNowMs,
      timeZone,
    );
    if (primary || preferredMinDay === defaultSmartMinDay) return primary;
    return findNextFreeTimeboxSlot(
      days,
      itemsByDay,
      workingHours,
      holidaysByDay,
      durationMinutes,
      defaultSmartMinDay,
      effectiveNowMs,
      timeZone,
    );
  };

  const suggestedTeamTaskSlot = useMemo(
    () =>
      findNextFreeTimeboxSlot(
        days,
        itemsByDay,
        workingHours,
        holidaysByDay,
        TIMEBOX_DEFAULT_DURATION_MINUTES,
        defaultSmartMinDay,
        liveNowMs,
        timeZone,
      ),
    [days, itemsByDay, workingHours, holidaysByDay, defaultSmartMinDay, liveNowMs, timeZone],
  );

  const focusDayColumn = (day: string) => {
    setFocusedDay(day);
    const el = dayHeaderRefs.current[day];
    if (el) {
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
      }
      if (typeof el.focus === 'function') {
        el.focus();
      }
    }
  };

  const allTodosById = useMemo(() => {
    const map = new Map<string, TodoSummary>();
    for (const todo of unscheduledTodos) {
      map.set(todo.id, todo);
    }
    for (const day of days) {
      for (const item of itemsByDay[day] ?? []) {
        if (item.todo) map.set(item.todo.id, item.todo);
      }
    }
    return map;
  }, [unscheduledTodos, days, itemsByDay]);

  const currentTime = useMemo(
    () => (liveNowMs !== null ? currentTimeIndicatorPosition(liveNowMs, timeZone) : null),
    [liveNowMs, timeZone],
  );

  const handleDragStartPayload = (e: DragEvent, payload: TimeboxDragPayload) => {
    if (!writer) return;
    activeDragRef.current = payload;
    const serialized = serializeTimeboxDragPayload(payload);
    try {
      e.dataTransfer.setData(TIMEBOX_DRAG_MIME, serialized);
      e.dataTransfer.setData('text/plain', serialized);
      e.dataTransfer.effectAllowed = 'move';
    } catch {
      // Synthetic drag events in tests may omit a full DataTransfer implementation.
    }
  };

  const handleDragEnd = () => {
    activeDragRef.current = null;
    setDragOverSlot(null);
  };

  const handleSlotDragOver = (e: DragEvent, day: string, time: string) => {
    if (!writer) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      e.dataTransfer.dropEffect = 'move';
    } catch {
      // Ignore synthetic event limitations.
    }
    if (!dragOverSlot || dragOverSlot.day !== day || dragOverSlot.time !== time) {
      setDragOverSlot({ day, time });
    }
  };

  const handleSlotDrop = (e: DragEvent, day: string, time: string) => {
    if (!writer || timeblockPending) return;
    e.preventDefault();
    e.stopPropagation();
    let payload: TimeboxDragPayload | null = null;
    try {
      payload =
        parseTimeboxDragPayload(e.dataTransfer.getData(TIMEBOX_DRAG_MIME))
        ?? parseTimeboxDragPayload(e.dataTransfer.getData('text/plain'));
    } catch {
      payload = null;
    }
    if (!payload) {
      payload = activeDragRef.current;
    }
    activeDragRef.current = null;
    setDragOverSlot(null);
    if (!payload) return;

    const targetStartMin = parseHmMinutes(time) ?? undefined;
    if (payload.kind === 'todo') {
      if (isOptimisticTodoId(payload.todoId)) return;
      const latest = allTodosById.get(payload.todoId);
      const durationMinutes = snapDurationMinutes(
        latest?.durationMinutes ?? payload.durationMinutes ?? TIMEBOX_DEFAULT_DURATION_MINUTES,
        targetStartMin,
      );
      if (
        latest
        && latest.calendarEventId !== null
        && latest.dueOn === day
        && latest.dueTime === time
        && latest.durationMinutes === durationMinutes
      ) {
        return;
      }
      onTimeblockTodo({
        todoId: payload.todoId,
        revision: latest?.revision ?? payload.revision,
        dueOn: day,
        dueTime: time,
        durationMinutes,
      });
      return;
    }

    onCreateTimeblockedTodo({
      title: payload.title.slice(0, TODO_TITLE_MAX),
      dueOn: day,
      dueTime: time,
      durationMinutes: snapDurationMinutes(payload.durationMinutes, targetStartMin),
    });
  };

  const handleResizePointerDown = (
    e: PointerEvent<HTMLDivElement>,
    item: MyWorkCalendarItem,
    todo: TodoSummary,
    day: string,
  ) => {
    if (!writer || timeblockPending || isOptimisticTodoId(todo.id)) return;
    e.stopPropagation();
    e.preventDefault();
    if (typeof e.currentTarget.setPointerCapture === 'function') {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore when pointer capture is unavailable.
      }
    }
    const gridEl = gridRefs.current[day];
    const measuredHeight = gridEl?.getBoundingClientRect().height ?? 0;
    const hourHeightPx =
      measuredHeight > 0 ? measuredHeight / (TIMEBOX_END_HOUR - TIMEBOX_START_HOUR) : DEFAULT_HOUR_HEIGHT_PX;
    resizeSessionRef.current = {
      todo,
      day,
      startTime: todo.dueTime ?? item.startTime,
      startMin: item.startMin,
      startY: e.clientY,
      initialDuration: item.durationMinutes,
      hourHeightPx,
      latestDuration: item.durationMinutes,
    };
    setResizing({ todoId: todo.id, durationMinutes: item.durationMinutes });
  };

  const handleResizePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const session = resizeSessionRef.current;
    if (!session) return;
    e.stopPropagation();
    const nextDuration = durationFromResizeDeltaPx(
      session.initialDuration,
      e.clientY - session.startY,
      session.hourHeightPx,
      session.startMin,
    );
    if (nextDuration !== session.latestDuration) {
      session.latestDuration = nextDuration;
      setResizing({ todoId: session.todo.id, durationMinutes: nextDuration });
    }
  };

  const handleResizePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const session = resizeSessionRef.current;
    if (!session) return;
    e.stopPropagation();
    if (typeof e.currentTarget.releasePointerCapture === 'function') {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore when pointer capture was not held.
      }
    }
    resizeSessionRef.current = null;
    setResizing(null);
    if (session.latestDuration !== session.initialDuration) {
      onTimeblockTodo({
        todoId: session.todo.id,
        revision: session.todo.revision,
        dueOn: session.todo.dueOn ?? session.day,
        dueTime: session.startTime,
        durationMinutes: session.latestDuration,
      });
    }
  };

  const handleResizePointerCancel = (e: PointerEvent<HTMLDivElement>) => {
    if (!resizeSessionRef.current) return;
    e.stopPropagation();
    if (typeof e.currentTarget.releasePointerCapture === 'function') {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore when pointer capture was not held.
      }
    }
    resizeSessionRef.current = null;
    setResizing(null);
  };

  const handleResizeKeyDown = (
    e: KeyboardEvent<HTMLDivElement>,
    item: MyWorkCalendarItem,
    todo: TodoSummary,
    day: string,
  ) => {
    if (!writer || timeblockPending || resizeSessionRef.current || isOptimisticTodoId(todo.id)) return;
    let delta = 0;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') delta = TIMEBOX_RESIZE_STEP_MINUTES;
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') delta = -TIMEBOX_RESIZE_STEP_MINUTES;
    if (delta === 0) return;
    e.preventDefault();
    const nextDuration = snapDurationMinutes(item.durationMinutes + delta, item.startMin);
    if (nextDuration !== item.durationMinutes) {
      onTimeblockTodo({
        todoId: todo.id,
        revision: todo.revision,
        dueOn: todo.dueOn ?? day,
        dueTime: todo.dueTime ?? item.startTime,
        durationMinutes: nextDuration,
      });
    }
  };

  const renderAgendaItem = (
    item: MyWorkCalendarItem,
    day: string,
    conflict: TimeboxConflictInfo | undefined,
  ) => {
    const kindLabel = calendarKindLabel(item, t);
    return (
      <li
        key={item.id}
        data-testid={`calendar-item-${item.source}`}
        className={cn(
          'space-y-1.5 rounded-md border p-2 text-xs',
          item.source === 'todo'
            ? conflict
              ? 'border-destructive/50 bg-destructive/5'
              : 'border-primary/40 bg-primary/5'
            : item.source === 'team_task'
              ? 'border-warning/40 bg-warning/5'
              : item.source === 'meeting'
                ? 'border-border bg-secondary/40'
                : 'border-border bg-muted/40',
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-1">
          <span className="font-medium tabular-nums text-foreground">
            {item.startTime}-{item.endTime}
          </span>
          <div className="flex flex-wrap items-center gap-1">
            {conflict && item.todo && (
              <Badge
                variant="destructive"
                data-testid={`calendar-conflict-badge-${item.todo.id}`}
                className="border-destructive/40 bg-card"
              >
                {t('calendar.conflictBadge')}
              </Badge>
            )}
            <Badge variant={item.source === 'todo' ? 'brand' : item.source === 'team_task' ? 'secondary' : 'outline'}>
              {kindLabel}
            </Badge>
            {projectsActive && item.task?.project && (
              <Badge variant="outline" className="max-w-36 truncate" data-testid={`calendar-task-project-${item.task.id}`}>
                {item.task.project.name}
              </Badge>
            )}
          </div>
        </div>
        {item.task ? (
          <Link
            to="/$slug/tasks/$id"
            params={{ slug, id: item.task.id }}
            className="block font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {item.title ?? taskTitleText(item.task)}
          </Link>
        ) : (
          <p className="font-medium text-foreground">
            {item.title ?? t('calendar.externalBusy')}
          </p>
        )}
        {item.task && writer && (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={timeblockPending}
              className="gap-1 max-md:min-h-11"
              aria-label={t('calendar.scheduleFocusBlockAria', { title: item.title ?? taskTitleText(item.task) })}
              data-testid={`calendar-focus-block-${item.task.id}`}
              onClick={() => !timeblockPending && onScheduleTeamTask(item)}
            >
              <ProjectIcon name="calendar" className="size-3.5" />
              {t('calendar.scheduleFocusBlock')}
            </Button>
          </div>
        )}
        {item.source === 'meeting' && writer && (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="gap-1 max-md:min-h-11"
              loading={creatingMeetingPrepId === item.id}
              disabled={creatingMeetingPrepId != null}
              aria-label={t('calendar.meetingPrepAria', { title: item.title ?? t('calendar.meetingLabel') })}
              data-testid={`calendar-meeting-prep-${item.meeting?.id ?? item.id}`}
              onClick={() => onOpenMeetingPrep(item)}
            >
              <ProjectIcon name="file" className="size-3.5" />
              {t('calendar.meetingPrepButton')}
            </Button>
          </div>
        )}
        {item.todo && writer && (() => {
          const isOptimistic = isOptimisticTodoId(item.todo.id);
          return (
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              <TimeblockDurationPopover
                todo={item.todo}
                day={day}
                startTime={item.todo.dueTime ?? item.startTime}
                currentDuration={item.durationMinutes}
                pending={timeblockPending || isOptimistic}
                onSelectDuration={(minutes) => {
                  if (timeblockPending || isOptimistic) return;
                  onTimeblockTodo({
                    todoId: item.todo!.id,
                    revision: item.todo!.revision,
                    dueOn: item.todo!.dueOn ?? day,
                    dueTime: item.todo!.dueTime ?? item.startTime,
                    durationMinutes: minutes,
                  });
                }}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={timeblockPending || isOptimistic}
                className="max-md:min-h-11"
                data-testid={`calendar-edit-timeblock-${item.todo.id}`}
                onClick={() => {
                  if (!timeblockPending && !isOptimistic) onOpenEditTimeblock(item.todo!, day, item.startTime);
                }}
              >
                {t('timeblock.button')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="max-md:min-h-11"
                disabled={untimeblockPending || isOptimistic}
                data-testid={`calendar-untimeblock-${item.todo.id}`}
                onClick={() => {
                  if (untimeblockPending || isOptimistic) return;
                  onUntimeblockTodo({
                    todoId: item.todo!.id,
                    revision: item.todo!.revision,
                    title: item.todo!.title,
                  });
                }}
              >
                {t('timeblock.clear')}
              </Button>
            </div>
          );
        })()}
      </li>
    );
  };

  const resolveDropSlotTime = (e: DragEvent, day: string, fallbackStartMin: number): string => {
    const gridEl = gridRefs.current[day];
    if (gridEl) {
      const rect = gridEl.getBoundingClientRect();
      if (rect.height > 0 && Number.isFinite(e.clientY)) {
        const ratio = Math.max(0, Math.min(0.9999, (e.clientY - rect.top) / rect.height));
        const idx = Math.floor(ratio * TIMEBOX_SLOTS.length);
        const matched = TIMEBOX_SLOTS[idx];
        if (matched) return matched.time;
      }
    }
    const offset = Math.max(
      0,
      Math.min(TIMEBOX_SLOTS.length - 1, Math.floor((fallbackStartMin - TIMEBOX_START_MIN) / 30)),
    );
    return TIMEBOX_SLOTS[offset]?.time ?? '09:00';
  };

  const renderPositionedBlock = (
    block: TimeboxPositionedBlock,
    day: string,
    conflict: TimeboxConflictInfo | undefined,
  ) => {
    const { item } = block;
    const todo = item.todo;
    const isTodoOptimistic = todo !== undefined && isOptimisticTodoId(todo.id);
    const isResizingThis = todo !== undefined && resizing?.todoId === todo.id;
    const effectiveDuration = isResizingThis && resizing ? resizing.durationMinutes : item.durationMinutes;
    const effectiveHeightPct = isResizingThis
      ? Math.min(
          100 - block.topPct,
          (Math.max(TODO_DURATION_MIN, effectiveDuration) / TIMEBOX_TOTAL_MIN) * 100,
        )
      : block.heightPct;

    return (
      <div
        key={item.id}
        data-testid={`calendar-item-${item.source}`}
        data-block-id={item.id}
        data-conflict={conflict ? 'true' : undefined}
        draggable={Boolean(todo && writer && !isResizingThis && !isTodoOptimistic && !timeblockPending)}
        onDragStart={(e) => {
          if (!todo || !writer || resizeSessionRef.current || isTodoOptimistic || timeblockPending) {
            e.preventDefault();
            return;
          }
          handleDragStartPayload(e, {
            kind: 'todo',
            todoId: todo.id,
            revision: todo.revision,
            durationMinutes: item.durationMinutes,
          });
        }}
        onDragEnd={handleDragEnd}
        onDragOver={(e) => {
          if (!writer) return;
          if (todo && activeDragRef.current?.kind === 'todo' && activeDragRef.current.todoId === todo.id) {
            e.preventDefault();
            e.stopPropagation();
            if (dragOverSlot !== null) setDragOverSlot(null);
            return;
          }
          handleSlotDragOver(e, day, resolveDropSlotTime(e, day, item.startMin));
        }}
        onDrop={(e) => {
          if (!writer) return;
          if (todo && activeDragRef.current?.kind === 'todo' && activeDragRef.current.todoId === todo.id) {
            e.preventDefault();
            e.stopPropagation();
            activeDragRef.current = null;
            setDragOverSlot(null);
            return;
          }
          handleSlotDrop(e, day, resolveDropSlotTime(e, day, item.startMin));
        }}
        style={{
          top: `${block.topPct}%`,
          height: `${effectiveHeightPct}%`,
          left: `${block.leftPct}%`,
          width: `${block.widthPct}%`,
        }}
        className="pointer-events-auto absolute z-10 px-0.5 py-0.5 hover:z-20 focus-within:z-20"
      >
        <div
          data-timebox-block-card=""
          className={cn(
            'relative flex min-h-full min-w-0 max-w-full flex-col justify-between overflow-x-hidden rounded-md border bg-card px-2 py-1 text-xs shadow-xs',
            item.source === 'todo'
              ? conflict
                ? 'border-destructive/60 ring-1 ring-destructive/25'
                : 'border-primary/50 ring-1 ring-primary/15'
              : item.source === 'team_task'
                ? 'border-warning/60'
                : item.source === 'meeting'
                  ? 'border-border bg-secondary'
                  : 'border-border bg-muted',
            todo && writer && 'cursor-grab active:cursor-grabbing',
          )}
        >
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="truncate font-medium tabular-nums text-foreground">
                {item.startTime}-{item.endTime}
              </span>
              <div className="flex shrink-0 flex-wrap items-center gap-1">
                {conflict && todo && (
                  <Badge
                    variant="destructive"
                    data-testid={`calendar-conflict-badge-${todo.id}`}
                    className="h-6 border-destructive/40 bg-card px-1.5 text-xs"
                  >
                    {t('calendar.conflictBadge')}
                  </Badge>
                )}
                {todo && writer && (
                  <TimeblockDurationPopover
                    todo={todo}
                    day={day}
                    startTime={todo.dueTime ?? item.startTime}
                    currentDuration={effectiveDuration}
                    pending={timeblockPending || isTodoOptimistic}
                    onSelectDuration={(minutes) => {
                      if (timeblockPending || isTodoOptimistic) return;
                      onTimeblockTodo({
                        todoId: todo.id,
                        revision: todo.revision,
                        dueOn: todo.dueOn ?? day,
                        dueTime: todo.dueTime ?? item.startTime,
                        durationMinutes: minutes,
                      });
                    }}
                  />
                )}
                {todo && writer && (
                  <>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={timeblockPending || isTodoOptimistic}
                      aria-label={`${t('timeblock.button')}: ${todo.title}`}
                      data-testid={`calendar-edit-timeblock-${todo.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!timeblockPending && !isTodoOptimistic) onOpenEditTimeblock(todo, day, item.startTime);
                      }}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <ProjectIcon name="edit" className="size-3" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={untimeblockPending || isTodoOptimistic}
                      aria-label={`${t('timeblock.clear')}: ${todo.title}`}
                      data-testid={`calendar-untimeblock-${todo.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (untimeblockPending || isTodoOptimistic) return;
                        onUntimeblockTodo({
                          todoId: todo.id,
                          revision: todo.revision,
                          title: todo.title,
                        });
                      }}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <ProjectIcon name="remove" className="size-3" />
                    </Button>
                  </>
                )}
              </div>
            </div>

            {item.task ? (
              <div className="flex flex-wrap items-center gap-1">
                <Link
                  to="/$slug/tasks/$id"
                  params={{ slug, id: item.task.id }}
                  className="min-w-0 truncate font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {item.title ?? taskTitleText(item.task)}
                </Link>
                {projectsActive && item.task.project && (
                  <Badge variant="outline" className="max-w-28 truncate" data-testid={`calendar-task-project-${item.task.id}`}>
                    {item.task.project.name}
                  </Badge>
                )}
                {writer && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={timeblockPending}
                    aria-label={t('calendar.scheduleFocusBlockAria', { title: item.title ?? taskTitleText(item.task) })}
                    data-testid={`calendar-focus-block-${item.task.id}`}
                    onClick={() => !timeblockPending && onScheduleTeamTask(item)}
                    className="h-6 gap-1 px-1.5 text-xs"
                  >
                    <ProjectIcon name="calendar" className="size-3" />
                    <span>{t('calendar.scheduleFocusBlock')}</span>
                  </Button>
                )}
              </div>
            ) : item.source === 'meeting' ? (
              <div className="flex flex-wrap items-center justify-between gap-1">
                <p className="min-w-0 truncate font-medium text-foreground">
                  {item.title ?? t('calendar.meetingLabel')}
                </p>
                {writer && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    loading={creatingMeetingPrepId === item.id}
                    disabled={creatingMeetingPrepId != null}
                    aria-label={t('calendar.meetingPrepAria', { title: item.title ?? t('calendar.meetingLabel') })}
                    data-testid={`calendar-meeting-prep-${item.meeting?.id ?? item.id}`}
                    onClick={() => onOpenMeetingPrep(item)}
                    className="h-6 gap-1 px-1.5 text-xs"
                  >
                    <ProjectIcon name="file" className="size-3" />
                    <span>{t('calendar.meetingPrepButton')}</span>
                  </Button>
                )}
              </div>
            ) : (
              <p className="truncate font-medium text-foreground">
                {item.title ?? t('calendar.externalBusy')}
              </p>
            )}
          </div>

          {todo && writer && (
            <div
              role="slider"
              tabIndex={0}
              draggable={false}
              aria-valuemin={TODO_DURATION_MIN}
              aria-valuemax={snapDurationMinutes(TODO_DURATION_MAX, item.startMin)}
              aria-valuenow={effectiveDuration}
              aria-label={t('calendar.resizeHandleAria', { title: todo.title, minutes: effectiveDuration })}
              data-testid={`calendar-resize-handle-${todo.id}`}
              onDragStart={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onPointerDown={(e) => handleResizePointerDown(e, item, todo, day)}
              onPointerMove={handleResizePointerMove}
              onPointerUp={handleResizePointerUp}
              onPointerCancel={handleResizePointerCancel}
              onKeyDown={(e) => handleResizeKeyDown(e, item, todo, day)}
              className="mt-auto flex h-6 w-full cursor-ns-resize items-center justify-center rounded-b hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <span aria-hidden="true" className="h-0.5 w-8 rounded-full bg-border" />
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Range label + Timegrid / Agenda layout switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-foreground" data-testid="calendar-range-label">
          {rangeLabel}
        </p>
        <div
          role="group"
          aria-label={t('calendar.layoutLabel')}
          data-testid="calendar-layout-switcher"
          className="inline-flex items-center gap-1 rounded-lg border border-border bg-muted/30 p-0.5"
        >
          <Button
            type="button"
            size="sm"
            variant={layout === 'timegrid' ? 'secondary' : 'ghost'}
            aria-pressed={layout === 'timegrid'}
            data-testid="calendar-layout-timegrid"
            onClick={() => setLayout('timegrid')}
            className="gap-1.5"
          >
            <ProjectIcon name="calendar" className="size-3.5" />
            <span>{t('calendar.layoutTimegrid')}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant={layout === 'agenda' ? 'secondary' : 'ghost'}
            aria-pressed={layout === 'agenda'}
            data-testid="calendar-layout-agenda"
            onClick={() => setLayout('agenda')}
            className="gap-1.5"
          >
            <ProjectIcon name="list" className="size-3.5" />
            <span>{t('calendar.layoutAgenda')}</span>
          </Button>
        </div>
      </div>

      {/* Weekly Capacity Summary Strip (Week Mode) */}
      {calendarMode === 'week' && (
        <section
          data-testid="calendar-week-capacity-strip"
          aria-label={t('calendar.weekCapacityLabel')}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-foreground">{t('calendar.weekCapacityLabel')}</span>
            <Badge variant="secondary" data-testid="calendar-week-planned" className="tabular-nums">
              {t('calendar.weekCapacityPlanned', {
                hours: formatCapacityHoursNumber(weeklyCapacity.totalPlannedTodoMinutes),
              })}
            </Badge>
            <Badge variant="outline" data-testid="calendar-week-busy" className="tabular-nums">
              {t('calendar.weekCapacityBusy', {
                hours: formatCapacityHoursNumber(weeklyCapacity.totalBusyMinutes),
              })}
            </Badge>
            <Badge
              variant={weeklyCapacity.totalFreeFocusMinutes > 0 ? 'brand' : 'warning'}
              data-testid="calendar-week-free"
              className="tabular-nums"
            >
              {t('calendar.weekCapacityFree', {
                hours: formatCapacityHoursNumber(weeklyCapacity.totalFreeFocusMinutes),
              })}
            </Badge>
            {weeklyCapacity.overloadedDays.length > 0 && (
              <div className="flex flex-wrap items-center gap-1" data-testid="calendar-week-overloaded-chips">
                {weeklyCapacity.overloadedDays.map((overloadedDay) => {
                  const dayShort = `${formatDayBucketWeekday(overloadedDay, locale)} ${formatDayBucketShort(overloadedDay, locale)}`;
                  return (
                    <Button
                      key={overloadedDay}
                      type="button"
                      size="xs"
                      variant="destructive"
                      aria-label={t('calendar.weekOverloadJumpAria', { day: dayShort })}
                      data-testid={`calendar-overload-jump-${overloadedDay}`}
                      onClick={() => focusDayColumn(overloadedDay)}
                      className="max-md:min-h-11"
                    >
                      {t('calendar.weekOverloadJump', { day: dayShort })}
                    </Button>
                  );
                })}
              </div>
            )}
          </div>
          {writer && onOpenVyPlanner && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onOpenVyPlanner}
              data-testid="calendar-week-vy-planner"
              className="shrink-0 gap-1.5 max-md:min-h-11"
            >
              <NavIcon name="appAi" className="text-proposal" />
              <span>{t('calendar.weekVyPlannerButton')}</span>
            </Button>
          )}
        </section>
      )}

      {/* Main calendar canvas + Unscheduled Work Tray */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_18.5rem]">
        <div className="min-w-0">
          {layout === 'timegrid' ? (
            <Card className="block overflow-hidden p-0" data-testid="calendar-timegrid">
              <div className="w-full max-w-full overflow-x-auto">
                <div className={cn(calendarMode === 'week' ? 'min-w-[74rem]' : 'w-full min-w-0')}>
                  {/* Sticky day column headers */}
                  <div
                    className={cn(
                      'grid border-b border-border bg-muted/20',
                      calendarMode === 'week'
                        ? 'grid-cols-[3.75rem_repeat(7,minmax(0,1fr))]'
                        : 'grid-cols-[3.75rem_minmax(0,1fr)]',
                    )}
                  >
                    <div className="border-r border-border px-2 py-2.5 text-xs font-medium text-subtle-foreground tabular-nums">
                      07-21
                    </div>
                    {days.map((day) => {
                      const isToday = day === today;
                      const holiday = holidaysByDay[day];
                      const computed = dayComputations[day];
                      return (
                        <div
                          key={day}
                          ref={(el) => {
                            dayHeaderRefs.current[day] = el;
                          }}
                          tabIndex={-1}
                          data-testid={`calendar-day-header-${day}`}
                          className={cn(
                            'min-w-0 space-y-1 border-r border-border px-2 py-2 last:border-r-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                            isToday && 'bg-primary/5',
                            focusedDay === day && 'ring-2 ring-destructive/60 ring-inset',
                          )}
                        >
                          <h2 className="truncate text-xs font-semibold text-foreground">
                            {formatDayBucketWeekday(day, locale)} · {formatDayBucketShort(day, locale)}
                          </h2>
                          <DayHeaderBadges
                            day={day}
                            isToday={isToday}
                            holiday={holiday}
                            planned={computed?.planned ?? { totalMinutes: 0, todoCount: 0, hours: 0, remainingMinutes: 0 }}
                            capacity={
                              computed?.capacity ?? computeDayCapacityMetrics(day, [], workingHours, holiday, timeZone)
                            }
                            t={t}
                          />
                        </div>
                      );
                    })}
                  </div>

                  {/* Dedicated out-of-range overflow row above hourly grid so all days stay y=0 aligned with the hour axis */}
                  {days.some((d) => (dayComputations[d]?.layout.overflow.length ?? 0) > 0) && (
                    <div
                      data-testid="calendar-overflow-row"
                      className={cn(
                        'grid border-b border-border bg-muted/20',
                        calendarMode === 'week'
                          ? 'grid-cols-[3.75rem_repeat(7,minmax(0,1fr))]'
                          : 'grid-cols-[3.75rem_minmax(0,1fr)]',
                      )}
                    >
                      <div className="border-r border-border px-1.5 py-2 text-xs font-medium text-subtle-foreground">
                        {t('calendar.overflowHeading')}
                      </div>
                      {days.map((day) => {
                        const computed = dayComputations[day];
                        const overflow = computed?.layout.overflow ?? [];
                        const conflicts = computed?.conflicts ?? {};
                        return (
                          <div
                            key={day}
                            data-testid={overflow.length > 0 ? `calendar-overflow-${day}` : undefined}
                            className="min-w-0 border-r border-border p-1.5 last:border-r-0"
                          >
                            {overflow.length > 0 && (
                              <ul className="space-y-1">
                                {overflow.map((item) => renderAgendaItem(item, day, conflicts[item.id]))}
                              </ul>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Hourly grid body */}
                  <div
                    ref={hourlyBodyRef}
                    data-testid="calendar-hourly-body"
                    className={cn(
                      'grid',
                      calendarMode === 'week'
                        ? 'grid-cols-[3.75rem_repeat(7,minmax(0,1fr))]'
                        : 'grid-cols-[3.75rem_minmax(0,1fr)]',
                    )}
                  >
                    {/* Left hour axis gutter */}
                    <div className="border-r border-border bg-muted/10" aria-hidden="true">
                      {TIMEBOX_HOURS.map((h) => (
                        <div
                          key={h.hour}
                          className="flex h-22 items-start justify-end border-b border-border/60 pr-2 pt-1 text-xs font-medium text-subtle-foreground tabular-nums last:border-b-0"
                        >
                          {h.label}
                        </div>
                      ))}
                    </div>

                    {/* Day columns */}
                    {days.map((day) => {
                      const isToday = day === today;
                      const computed = dayComputations[day];
                      const blocks = computed?.layout.blocks ?? [];
                      const conflicts = computed?.conflicts ?? {};
                      const workWindows = computed?.workWindows ?? [];
                      const showCurrentLine = currentTime !== null && currentTime.day === day;

                      return (
                        <div
                          key={day}
                          data-testid={`calendar-day-${day}`}
                          className={cn(
                            'min-w-0 border-r border-border last:border-r-0',
                            isToday && 'bg-primary/2',
                          )}
                        >
                          <div
                            ref={(el) => {
                              gridRefs.current[day] = el;
                            }}
                            className="relative"
                          >
                            {/* 28 x 30-minute interactive slot buttons (44px each -> WCAG mobile touch target) */}
                            <div>
                              {TIMEBOX_SLOTS.map((slot) => {
                                const slotKey = `${day}|${slot.time}`;
                                const slotEnd = slot.minutes + TIMEBOX_SLOT_MINUTES;
                                const withinWorkingHours = workWindows.some(
                                  (w) => w.start <= slot.minutes && slotEnd <= w.end,
                                );
                                const isDropActive =
                                  dragOverSlot?.day === day && dragOverSlot?.time === slot.time;
                                const isSlotOpen =
                                  activeSlotPopover?.day === day && activeSlotPopover?.time === slot.time;
                                const isSlotObscured =
                                  (computed?.obscuredSlotTimes.has(slot.time) ?? false)
                                  || domObscuredSlotKeys.has(slotKey);
                                const isSlotDisabled = !writer || (isSlotObscured && !isSlotOpen);
                                const slotButton = (
                                  <Button
                                    ref={(el) => {
                                      slotButtonRefs.current[slotKey] = el;
                                    }}
                                    type="button"
                                    variant="ghost"
                                    disabled={isSlotDisabled}
                                    data-testid={`timebox-slot-${day}-${slot.time}`}
                                    data-working-hour={withinWorkingHours ? 'true' : 'false'}
                                    data-slot-obscured={isSlotObscured ? 'true' : undefined}
                                    data-drop-active={isDropActive ? 'true' : undefined}
                                    aria-label={
                                      withinWorkingHours
                                        ? t('calendar.slotAria', {
                                            day: formatDayBucketShort(day, locale),
                                            time: slot.time,
                                          })
                                        : t('calendar.slotOffHoursAria', {
                                            day: formatDayBucketShort(day, locale),
                                            time: slot.time,
                                          })
                                    }
                                    onDragOver={(e) => handleSlotDragOver(e, day, slot.time)}
                                    onDragLeave={() => {
                                      if (dragOverSlot?.day === day && dragOverSlot?.time === slot.time) {
                                        setDragOverSlot(null);
                                      }
                                    }}
                                    onDrop={(e) => handleSlotDrop(e, day, slot.time)}
                                    onClick={
                                      isSlotOpen
                                        ? undefined
                                        : () => {
                                            if (!writer || isSlotObscured) return;
                                            setActiveSlotPopover({ day, time: slot.time });
                                          }
                                    }
                                    className={cn(
                                      'block h-11 w-full rounded-none border-b p-0 text-left',
                                      slot.isHour ? 'border-border/30 border-dashed' : 'border-border/70',
                                      !withinWorkingHours && !isDropActive && 'bg-muted/35',
                                      writer && !isSlotObscured && 'hover:bg-primary/5',
                                      isSlotObscured && writer && 'disabled:opacity-100',
                                      isDropActive && 'bg-primary/15 ring-2 ring-primary/60 ring-inset',
                                    )}
                                  >
                                    <span className="sr-only">{slot.time}</span>
                                  </Button>
                                );

                                if (!isSlotOpen) {
                                  return (
                                    <div
                                      key={slot.time}
                                      onDragOver={(e) => handleSlotDragOver(e, day, slot.time)}
                                      onDragLeave={() => {
                                        if (dragOverSlot?.day === day && dragOverSlot?.time === slot.time) {
                                          setDragOverSlot(null);
                                        }
                                      }}
                                      onDrop={(e) => handleSlotDrop(e, day, slot.time)}
                                    >
                                      {slotButton}
                                    </div>
                                  );
                                }

                                return (
                                  <Popover
                                    key={slot.time}
                                    open
                                    onOpenChange={(nextOpen) => {
                                      if (!nextOpen) closeSlotPopover(slotKey);
                                    }}
                                  >
                                    <PopoverTrigger render={slotButton} />
                                    <PopoverContent align="start" side="right" className="w-72 p-3">
                                      <EmptySlotSchedulePanel
                                        day={day}
                                        time={slot.time}
                                        locale={locale}
                                        unscheduledTodos={unscheduledTodos}
                                        pending={timeblockPending}
                                        onPickTodo={(todo, durationMinutes) => {
                                          onTimeblockTodo({
                                            todoId: todo.id,
                                            revision: todo.revision,
                                            dueOn: day,
                                            dueTime: slot.time,
                                            durationMinutes,
                                          });
                                          closeSlotPopover(slotKey);
                                        }}
                                        onCreateTodo={(title, durationMinutes) => {
                                          onCreateTimeblockedTodo({
                                            title,
                                            dueOn: day,
                                            dueTime: slot.time,
                                            durationMinutes,
                                          });
                                          closeSlotPopover(slotKey);
                                        }}
                                      />
                                    </PopoverContent>
                                  </Popover>
                                );
                              })}
                            </div>

                            {/* Positioned blocks overlay */}
                            <div className="pointer-events-none absolute inset-0">
                              {blocks.map((block) =>
                                renderPositionedBlock(block, day, conflicts[block.item.id]),
                              )}
                            </div>

                            {/* Current-time indicator line on today */}
                            {showCurrentLine && currentTime && (
                              <div
                                data-testid="calendar-current-time-line"
                                aria-hidden="true"
                                style={{ top: `${currentTime.topPct}%` }}
                                className="pointer-events-none absolute inset-x-0 z-20 flex items-center"
                              >
                                <span
                                  aria-hidden="true"
                                  className="-ml-1 size-2 shrink-0 rounded-full bg-destructive"
                                />
                                <span aria-hidden="true" className="h-0.5 flex-1 bg-destructive" />
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </Card>
          ) : (
            <div
              data-testid="calendar-agenda-list"
              className={cn('grid gap-3', calendarMode === 'week' && 'md:grid-cols-2 lg:grid-cols-7')}
            >
              {days.map((day) => {
                const computed = dayComputations[day];
                const items = computed?.items ?? [];
                const conflicts = computed?.conflicts ?? {};
                const holiday = holidaysByDay[day];
                const isToday = day === today;
                return (
                  <Card
                    key={day}
                    ref={(el) => {
                      dayHeaderRefs.current[day] = el;
                    }}
                    tabIndex={-1}
                    data-testid={`calendar-day-${day}`}
                    className={cn(
                      'flex flex-col gap-2 p-3 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                      isToday && 'border-primary/50',
                      focusedDay === day && 'ring-2 ring-destructive/60',
                    )}
                  >
                    <div className="space-y-1 border-b border-border pb-2">
                      <h2 className="text-xs font-semibold text-foreground">
                        {formatDayBucketWeekday(day, locale)} · {formatDayBucketShort(day, locale)}
                      </h2>
                      <DayHeaderBadges
                        day={day}
                        isToday={isToday}
                        holiday={holiday}
                        planned={computed?.planned ?? { totalMinutes: 0, todoCount: 0, hours: 0, remainingMinutes: 0 }}
                        capacity={
                          computed?.capacity ?? computeDayCapacityMetrics(day, [], workingHours, holiday, timeZone)
                        }
                        t={t}
                      />
                    </div>
                    {items.length === 0 ? (
                      <p className="py-2 text-xs text-subtle-foreground">{t('calendar.emptyDay')}</p>
                    ) : (
                      <ul className="space-y-2">
                        {items.map((item) => renderAgendaItem(item, day, conflicts[item.id]))}
                      </ul>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </div>

        {/* Unscheduled Work Tray ("Chưa xếp khung giờ") */}
        <section
          aria-labelledby="calendar-unscheduled-heading"
          data-testid="calendar-unscheduled-queue"
          className="min-w-0 space-y-3 lg:sticky lg:top-4 lg:self-start"
        >
          <div className="space-y-1">
            <h2 id="calendar-unscheduled-heading" className="text-sm font-medium text-foreground">
              {t('calendar.unscheduledTrayTitle')}{' '}
              <span className="text-subtle-foreground tabular-nums">({unscheduledTodos.length})</span>
            </h2>
            {writer && (
              <p className="text-xs text-subtle-foreground">{t('calendar.unscheduledTrayHint')}</p>
            )}
          </div>

          <Card className="block p-0">
            {unscheduledTodos.length === 0 ? (
              <p className="px-4 py-3 text-xs text-subtle-foreground">{t('calendar.unscheduledEmpty')}</p>
            ) : (
              <ul className="divide-y divide-border">
                {unscheduledTodos.map((todo) => {
                  const isOptimistic = isOptimisticTodoId(todo.id);
                  return (
                    <li
                      key={todo.id}
                      data-testid={`calendar-unscheduled-${todo.id}`}
                      draggable={writer && !isOptimistic && !timeblockPending}
                      onDragStart={(e) => {
                        if (!writer || isOptimistic || timeblockPending) return;
                        handleDragStartPayload(e, {
                          kind: 'todo',
                          todoId: todo.id,
                          revision: todo.revision,
                          durationMinutes: todo.durationMinutes ?? TIMEBOX_DEFAULT_DURATION_MINUTES,
                        });
                      }}
                      onDragEnd={handleDragEnd}
                      className={cn(
                        'space-y-2 px-3 py-2.5',
                        writer && !isOptimistic && !timeblockPending && 'cursor-grab active:cursor-grabbing',
                        (isOptimistic || timeblockPending) && 'opacity-70',
                      )}
                    >
                      <div className="flex items-start gap-2">
                        {writer && (
                          <ProjectIcon
                            name="grip"
                            className="mt-0.5 size-3.5 shrink-0 text-subtle-foreground"
                          />
                        )}
                        <div className="min-w-0 flex-1 space-y-1">
                          <p className="truncate text-sm font-medium text-foreground">{todo.title}</p>
                          <div className="flex flex-wrap items-center gap-1">
                            {todo.priority < 4 && (
                              <Badge variant={PRIORITY_BADGE_VARIANT[todo.priority]}>
                                {t('priorityShort', { level: String(todo.priority) })}
                              </Badge>
                            )}
                            {todo.dueOn && (
                              <Badge variant={todo.overdue ? 'destructive' : 'outline'}>
                                {formatDayBucketShort(todo.dueOn, locale)}
                              </Badge>
                            )}
                          </div>
                        </div>
                      </div>
                      {writer && (
                        <div className="flex flex-wrap items-center gap-1">
                          <Button
                            type="button"
                            size="sm"
                            variant="default"
                            disabled={timeblockPending || isOptimistic}
                            aria-label={t('calendar.smartScheduleTodoAria', { title: todo.title })}
                            data-testid={`calendar-smart-schedule-todo-${todo.id}`}
                            onClick={() => {
                              if (timeblockPending || isOptimistic) return;
                              const duration = todo.durationMinutes ?? TIMEBOX_DEFAULT_DURATION_MINUTES;
                              const slot = resolveSmartSlot(duration, todo.dueOn, nowMs ?? Date.now());
                              if (slot) {
                                onTimeblockTodo({
                                  todoId: todo.id,
                                  revision: todo.revision,
                                  dueOn: slot.day,
                                  dueTime: slot.startTime,
                                  durationMinutes: slot.durationMinutes,
                                });
                              } else {
                                onNoFreeSlot?.();
                                onOpenEditTimeblock(todo, todo.dueOn ?? calendarAnchor, '09:00');
                              }
                            }}
                            className="gap-1 max-md:min-h-11"
                          >
                            <ProjectIcon name="clock" className="size-3.5" />
                            <span>{t('calendar.smartScheduleButton')}</span>
                          </Button>
                          {TIMEBOX_TRAY_QUICK_DURATIONS.map((minutes) => (
                            <Button
                              key={minutes}
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={timeblockPending || isOptimistic}
                              aria-label={`${t('calendar.minutesShort', { minutes })} - ${todo.title}`}
                              data-testid={`calendar-quick-preset-${todo.id}-${minutes}`}
                              onClick={() => {
                                if (timeblockPending || isOptimistic) return;
                                const effectiveNowMs = nowMs ?? Date.now();
                                if (todo.dueTime) {
                                  onTimeblockTodo({
                                    todoId: todo.id,
                                    revision: todo.revision,
                                    dueOn: todo.dueOn ?? calendarAnchor,
                                    dueTime: todo.dueTime,
                                    durationMinutes: minutes,
                                  });
                                  return;
                                }
                                if (todo.dueOn) {
                                  // Keep an explicit due date intact: only search that day when visible.
                                  const sameDaySlot = days.includes(todo.dueOn)
                                    ? findNextFreeTimeboxSlot(
                                        [todo.dueOn],
                                        itemsByDay,
                                        workingHours,
                                        holidaysByDay,
                                        minutes,
                                        todo.dueOn,
                                        effectiveNowMs,
                                        timeZone,
                                      )
                                    : null;
                                  onTimeblockTodo({
                                    todoId: todo.id,
                                    revision: todo.revision,
                                    dueOn: todo.dueOn,
                                    dueTime: sameDaySlot?.startTime ?? '09:00',
                                    durationMinutes: minutes,
                                  });
                                  return;
                                }
                                const slot = resolveSmartSlot(minutes, null, effectiveNowMs);
                                onTimeblockTodo({
                                  todoId: todo.id,
                                  revision: todo.revision,
                                  dueOn: slot?.day ?? calendarAnchor,
                                  dueTime: slot?.startTime ?? '09:00',
                                  durationMinutes: minutes,
                                });
                              }}
                              className="max-md:min-h-11"
                            >
                              {t('calendar.minutesShort', { minutes })}
                            </Button>
                          ))}
                          <UnscheduledTodoSlotPicker
                            todo={todo}
                            days={days}
                            defaultDay={calendarAnchor}
                            getSuggestedSlot={() =>
                              resolveSmartSlot(
                                todo.durationMinutes ?? TIMEBOX_DEFAULT_DURATION_MINUTES,
                                todo.dueOn,
                                nowMs ?? Date.now(),
                              )
                            }
                            locale={locale}
                            pending={timeblockPending || isOptimistic}
                            onConfirm={onTimeblockTodo}
                          />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          {/* Quick-schedule team project tasks */}
          {writer && teamTasks.length > 0 && (
            <Card className="block p-0" data-testid="calendar-unscheduled-team-tasks">
              <div className="border-b border-border px-3 py-2">
                <h3 className="text-xs font-semibold text-foreground">
                  {t('calendar.unscheduledTeamTasksTitle')}{' '}
                  <span className="text-subtle-foreground tabular-nums">({teamTasks.length})</span>
                </h3>
              </div>
              <ul className="divide-y divide-border">
                {teamTasks.slice(0, 6).map((task) => {
                  const title = taskTitleText(task);
                  const syntheticItem: MyWorkCalendarItem = {
                    id: `task:${task.id}`,
                    source: 'team_task',
                    kind: 'team_task',
                    day: suggestedTeamTaskSlot?.day ?? calendarAnchor,
                    startTime: suggestedTeamTaskSlot?.startTime ?? '09:00',
                    endTime: suggestedTeamTaskSlot?.endTime ?? '09:30',
                    startMin: suggestedTeamTaskSlot?.startMin ?? 9 * 60,
                    endMin: suggestedTeamTaskSlot?.endMin ?? 9 * 60 + TIMEBOX_DEFAULT_DURATION_MINUTES,
                    durationMinutes: TIMEBOX_DEFAULT_DURATION_MINUTES,
                    title,
                    task,
                  };
                  return (
                    <li
                      key={task.id}
                      data-testid={`calendar-unscheduled-task-${task.id}`}
                      draggable={writer && !timeblockPending}
                      onDragStart={(e) => {
                        if (!writer || timeblockPending) return;
                        handleDragStartPayload(e, {
                          kind: 'team_task',
                          taskId: task.id,
                          title,
                          durationMinutes: TIMEBOX_DEFAULT_DURATION_MINUTES,
                        });
                      }}
                      onDragEnd={handleDragEnd}
                      className={cn(
                        'space-y-1.5 px-3 py-2',
                        writer && !timeblockPending && 'cursor-grab active:cursor-grabbing',
                        timeblockPending && 'opacity-70',
                      )}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="truncate text-xs font-medium text-foreground">{title}</p>
                        {projectsActive && task.project && (
                          <Badge variant="outline" className="max-w-36 truncate">
                            {task.project.name}
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant="default"
                          disabled={timeblockPending}
                          aria-label={t('calendar.smartScheduleTaskAria', { title })}
                          data-testid={`calendar-smart-schedule-task-${task.id}`}
                          onClick={() => {
                            if (timeblockPending) return;
                            const slot = resolveSmartSlot(
                              TIMEBOX_DEFAULT_DURATION_MINUTES,
                              null,
                              nowMs ?? Date.now(),
                            );
                            if (slot) {
                              onCreateTimeblockedTodo({
                                title: title.slice(0, TODO_TITLE_MAX),
                                dueOn: slot.day,
                                dueTime: slot.startTime,
                                durationMinutes: slot.durationMinutes,
                              });
                            } else {
                              onNoFreeSlot?.();
                              onScheduleTeamTask(syntheticItem);
                            }
                          }}
                          className="shrink-0 gap-1 max-md:min-h-11"
                        >
                          <ProjectIcon name="clock" className="size-3" />
                          <span>{t('calendar.smartScheduleButton')}</span>
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={timeblockPending}
                          aria-label={t('calendar.scheduleTeamTaskAria', { title })}
                          data-testid={`calendar-quick-schedule-task-${task.id}`}
                          onClick={() => !timeblockPending && onScheduleTeamTask(syntheticItem)}
                          className="shrink-0 gap-1 max-md:min-h-11"
                        >
                          <ProjectIcon name="calendar" className="size-3" />
                          <span>{t('calendar.scheduleTeamTask')}</span>
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}
        </section>
      </div>
    </div>
  );
}
