// SPDX-License-Identifier: AGPL-3.0-only
// Wave 14C Slice 3 (#6951): Full Split-View Calendar rail pairing My Work tasks with the Wave 14A
// daily time-block agenda, day navigation (prev / today / next), quick 1-click timeblock scheduling,
// and Vy daily planner trigger ("Vy sap lich hom nay").
import { useMemo } from 'react';
import { useTranslations } from 'use-intl';
import {
  DEFAULT_TIME_ZONE,
  addTodoLocalDays,
  type CalendarConnectionView,
  type TodoFeedView,
  type TodoSummary,
  type WorkingHours,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage } from '../lib/api.ts';
import type { MyWorkCalendarItem } from '../lib/my-work.ts';
import { isOptimisticTodoId } from '../lib/my-work-optimistic.ts';
import {
  TIMEBOX_DEFAULT_DURATION_MINUTES,
  computeDayCapacityMetrics,
  findNextFreeTimeboxSlot,
  formatCapacityHoursNumber,
  getVietnamHolidayForDay,
} from '../lib/my-work-timebox.ts';
import { taskTitleText } from '../lib/task-title.ts';
import { MyWorkCalendarSyncBar } from './my-work-calendar-sync-bar.tsx';
import { ErrorText, ListSkeleton } from './ui.tsx';

export interface MyWorkSplitCalendarRailProps {
  day: string;
  today: string;
  dayHeading: string;
  items: readonly MyWorkCalendarItem[];
  unscheduledTodos: readonly TodoSummary[];
  workingHours?: WorkingHours | null | undefined;
  timeZone?: string | undefined;
  nowMs?: number | undefined;
  loading: boolean;
  transitioning?: boolean | undefined;
  error: unknown;
  writer: boolean;
  vyOpen: boolean;
  syncStatus?: {
    slug: string;
    connections: readonly CalendarConnectionView[];
    feed: TodoFeedView | null;
    loading?: boolean;
    onOpenFeedDialog: () => void;
  };
  onDayChange: (nextDay: string) => void;
  onOpenFullCalendar: () => void;
  onOpenTodo: (todoId: string) => void;
  onOpenTimeblock: (todo: TodoSummary) => void;
  onQuickSchedule: (todo: TodoSummary, day: string) => void;
  onSmartSchedule?: ((input: {
    todo: TodoSummary;
    dueOn: string;
    dueTime: string;
    durationMinutes: number;
  }) => void) | undefined;
  onNoFreeSlot?: (() => void) | undefined;
  onScheduleTeamTask?: (item: MyWorkCalendarItem) => void;
  onOpenMeetingPrepNote?: ((item: MyWorkCalendarItem) => void) | undefined;
  creatingMeetingPrepId?: string | null | undefined;
  onOpenVyPlanner: () => void;
}

const MAX_QUICK_SCHEDULE_ITEMS = 4;

export function MyWorkSplitCalendarRail({
  day,
  today,
  dayHeading,
  items,
  unscheduledTodos,
  workingHours,
  timeZone = DEFAULT_TIME_ZONE,
  nowMs,
  loading,
  transitioning = false,
  error,
  writer,
  vyOpen,
  syncStatus,
  onDayChange,
  onOpenFullCalendar,
  onOpenTodo,
  onOpenTimeblock,
  onQuickSchedule,
  onSmartSchedule,
  onNoFreeSlot,
  onScheduleTeamTask,
  onOpenMeetingPrepNote,
  creatingMeetingPrepId,
  onOpenVyPlanner,
}: MyWorkSplitCalendarRailProps) {
  const t = useTranslations('myWork');

  const holiday = useMemo(() => getVietnamHolidayForDay(day), [day]);
  const capacity = useMemo(
    () => computeDayCapacityMetrics(day, items, workingHours, holiday, timeZone),
    [day, items, workingHours, holiday, timeZone],
  );
  const usedHours = formatCapacityHoursNumber(capacity.totalLoadMinutes);
  const totalHours = formatCapacityHoursNumber(capacity.workingMinutes);
  const barWidthPct = Math.min(100, Math.max(0, capacity.utilizationPct));
  const barToneClass =
    capacity.status === 'overloaded'
      ? 'bg-destructive'
      : capacity.status === 'tight'
        ? 'bg-warning'
        : 'bg-primary';

  // Prefer unscheduled to-dos due on the viewed day first, then other open unscheduled to-dos.
  const quickScheduleCandidates = [
    ...unscheduledTodos.filter((todo) => todo.dueOn === day),
    ...unscheduledTodos.filter((todo) => todo.dueOn !== day),
  ].slice(0, MAX_QUICK_SCHEDULE_ITEMS);

  return (
    <aside
      aria-label={t('splitRail.title')}
      data-testid="my-work-split-calendar-rail"
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3"
    >
      {/* Header + open full calendar */}
      <div className="space-y-2 border-b border-border pb-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-medium text-foreground">{t('splitRail.title')}</h2>
            <p className="text-xs text-subtle-foreground" data-testid="split-rail-day-heading">
              {dayHeading}
            </p>
          </div>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={onOpenFullCalendar}
            className="shrink-0 max-md:min-h-11"
            data-testid="split-rail-open-full"
          >
            {t('splitRail.openFullCalendar')}
          </Button>
        </div>

        {/* Day navigation: prev / today / next */}
        <div className="flex items-center gap-1" role="group" aria-label={t('splitRail.dayNavLabel')} data-testid="split-rail-nav">
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-label={t('splitRail.prevDay')}
            data-testid="split-rail-prev"
            className="min-w-8 px-2 max-md:min-h-11 max-md:min-w-11"
            onClick={() => onDayChange(addTodoLocalDays(day, -1))}
          >
            &lsaquo;
          </Button>
          <Button
            type="button"
            size="xs"
            variant={day === today ? 'secondary' : 'outline'}
            aria-pressed={day === today}
            data-testid="split-rail-today"
            className="flex-1 max-md:min-h-11"
            onClick={() => onDayChange(today)}
          >
            {t('dayStrip.today')}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-label={t('splitRail.nextDay')}
            data-testid="split-rail-next"
            className="min-w-8 px-2 max-md:min-h-11 max-md:min-w-11"
            onClick={() => onDayChange(addTodoLocalDays(day, 1))}
          >
            &rsaquo;
          </Button>
        </div>

        {syncStatus && (
          <MyWorkCalendarSyncBar
            slug={syncStatus.slug}
            connections={syncStatus.connections}
            feed={syncStatus.feed}
            loading={syncStatus.loading}
            writer={writer}
            compact
            onOpenFeedDialog={syncStatus.onOpenFeedDialog}
          />
        )}

        {/* Daily capacity meter / off-day indicator (hidden while calendar data is loading or errored) */}
        {!loading && !error && (
          <div
            data-testid="split-rail-capacity"
            data-capacity-status={capacity.status}
            className="space-y-1 pt-0.5"
          >
            {capacity.status === 'off_day' ? (
              <div className="flex flex-wrap items-center gap-1">
                {holiday && (
                  <Badge variant="warning" className="max-w-full truncate">
                    {holiday.name}
                  </Badge>
                )}
                <Badge variant="outline" data-testid="split-rail-capacity-off">
                  {holiday ? t('calendar.capacityHolidayOff') : t('calendar.capacityDayOff')}
                </Badge>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                  <span
                    data-testid="split-rail-capacity-ratio"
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
                    <Badge variant="destructive" data-testid="split-rail-overload-badge">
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
                  data-testid="split-rail-capacity-bar"
                  className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                >
                  <div
                    data-testid="split-rail-capacity-fill"
                    className={cn('h-full rounded-full transition-all motion-reduce:transition-none', barToneClass)}
                    style={{ width: `${barWidthPct}%` }}
                  />
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Chronological daily agenda timeline */}
      <div className="space-y-2" data-testid="split-rail-timeline">
        {loading ? (
          <ListSkeleton rows={2} />
        ) : error ? (
          <ErrorText>{errorMessage(error)}</ErrorText>
        ) : items.length === 0 ? (
          <div
            data-testid="split-rail-empty"
            className="rounded-md border border-dashed border-border bg-muted/20 px-3 py-4 text-center"
          >
            <p className="text-xs font-medium text-foreground">{t('splitRail.empty')}</p>
            <p className="mt-1 text-xs text-subtle-foreground">{t('splitRail.emptyHint')}</p>
          </div>
        ) : (
          <ul className="space-y-2">
            {items.map((item) => {
              const todo = item.todo;
              const teamTask = item.task;
              const teamTaskTitle = teamTask ? (item.title ?? taskTitleText(teamTask)) : null;
              return (
                <li
                  key={item.id}
                  data-testid={
                    item.source === 'todo'
                      ? 'split-rail-item-todo'
                      : item.source === 'team_task'
                        ? 'split-rail-item-team-task'
                        : 'split-rail-item-event'
                  }
                  className={cn(
                    'space-y-1.5 rounded-md border p-2.5 text-xs',
                    item.source === 'todo'
                      ? 'border-primary/40 bg-primary/5'
                      : item.source === 'team_task'
                        ? 'border-warning/40 bg-warning/5'
                        : item.source === 'meeting'
                          ? 'border-border bg-secondary/40'
                          : 'border-border bg-muted/40',
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium tabular-nums text-foreground">
                      {item.startTime}-{item.endTime}
                    </span>
                    <div className="flex flex-wrap items-center gap-1">
                      {item.source === 'todo' && (
                        <Badge variant="secondary" className="text-xs tabular-nums">
                          {t('calendar.minutesShort', { minutes: item.durationMinutes })}
                        </Badge>
                      )}
                      {item.source === 'team_task' && (
                        <>
                          <Badge variant="secondary" className="text-xs" data-testid="split-rail-team-task-badge">
                            {t('teamTask')}
                          </Badge>
                          {teamTask?.project && (
                            <Badge variant="outline" className="max-w-28 truncate text-xs" data-testid={`split-rail-project-${teamTask.id}`}>
                              {teamTask.project.name}
                            </Badge>
                          )}
                        </>
                      )}
                      {item.source === 'meeting' && (
                        <Badge variant="outline" className="text-xs">
                          {t('calendar.meetingLabel')}
                        </Badge>
                      )}
                      {item.source === 'calendar' && (item.kind === 'google' || item.kind === 'microsoft' || item.kind === 'caldav') && (
                        <Badge variant="outline" className="text-xs">
                          {t('splitRail.externalBadge')}
                        </Badge>
                      )}
                    </div>
                  </div>
                  {todo ? (
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        disabled={isOptimisticTodoId(todo.id)}
                        onClick={() => onOpenTodo(todo.id)}
                        data-testid={`split-rail-open-todo-${todo.id}`}
                        className="min-w-0 flex-1 truncate text-left font-medium text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 max-md:min-h-11"
                      >
                        {todo.title}
                      </button>
                      {writer && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={transitioning || isOptimisticTodoId(todo.id)}
                          onClick={() => !transitioning && !isOptimisticTodoId(todo.id) && onOpenTimeblock(todo)}
                          data-testid={`split-rail-adjust-${todo.id}`}
                          className="shrink-0 max-md:min-h-11"
                        >
                          {t('splitRail.adjustTimeblock')}
                        </Button>
                      )}
                    </div>
                  ) : teamTask && teamTaskTitle !== null ? (
                    <div className="space-y-1.5">
                      <p className="truncate font-medium text-foreground">{teamTaskTitle}</p>
                      {writer && onScheduleTeamTask && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={transitioning}
                          onClick={() => !transitioning && onScheduleTeamTask(item)}
                          aria-label={t('calendar.scheduleFocusBlockAria', { title: teamTaskTitle })}
                          data-testid={`split-rail-focus-block-${teamTask.id}`}
                          className="gap-1 max-md:min-h-11"
                        >
                          <ProjectIcon name="calendar" className="size-3" />
                          {t('calendar.scheduleFocusBlock')}
                        </Button>
                      )}
                    </div>
                  ) : item.source === 'meeting' ? (
                    <div className="space-y-1.5">
                      <p className="truncate font-medium text-foreground">{item.title ?? t('calendar.meetingLabel')}</p>
                      {writer && onOpenMeetingPrepNote && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          loading={creatingMeetingPrepId === item.id}
                          disabled={creatingMeetingPrepId != null}
                          onClick={() => onOpenMeetingPrepNote(item)}
                          aria-label={t('calendar.meetingPrepAria', { title: item.title ?? t('calendar.meetingLabel') })}
                          data-testid={`split-rail-meeting-prep-${item.meeting?.id ?? item.id}`}
                          className="gap-1 max-md:min-h-11"
                        >
                          <ProjectIcon name="file" className="size-3" />
                          {t('calendar.meetingPrepButton')}
                        </Button>
                      )}
                    </div>
                  ) : (
                    <p className="truncate text-foreground">{item.title ?? t('calendar.externalBusy')}</p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Quick 1-click timeblock scheduling for unscheduled open to-dos */}
      {writer && quickScheduleCandidates.length > 0 && (
        <div className="space-y-1.5 border-t border-border pt-2.5" data-testid="split-rail-quick-schedule">
          <p className="text-xs font-medium text-subtle-foreground">{t('splitRail.quickScheduleTitle')}</p>
          <ul className="space-y-1">
            {quickScheduleCandidates.map((todo) => {
              const isOptimistic = isOptimisticTodoId(todo.id);
              return (
                <li key={todo.id} className="space-y-1.5 rounded-md border border-border/70 px-2 py-1.5 text-xs">
                  <button
                    type="button"
                    disabled={isOptimistic}
                    onClick={() => onOpenTodo(todo.id)}
                    className="block w-full min-w-0 truncate text-left text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 max-md:min-h-11"
                  >
                    {todo.title}
                  </button>
                  <div className="flex flex-wrap items-center gap-1">
                    {onSmartSchedule && (
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        disabled={loading || transitioning || isOptimistic}
                        aria-label={t('calendar.smartScheduleTodoAria', { title: todo.title })}
                        onClick={() => {
                          if (loading || transitioning || isOptimistic) return;
                          const duration = todo.durationMinutes ?? TIMEBOX_DEFAULT_DURATION_MINUTES;
                          const slot = findNextFreeTimeboxSlot(
                            [day],
                            { [day]: items },
                            workingHours,
                            holiday ? { [day]: holiday } : {},
                            duration,
                            day,
                            nowMs ?? Date.now(),
                            timeZone,
                          );
                          if (slot) {
                            onSmartSchedule({
                              todo,
                              dueOn: slot.day,
                              dueTime: slot.startTime,
                              durationMinutes: slot.durationMinutes,
                            });
                          } else {
                            onNoFreeSlot?.();
                            onQuickSchedule(todo, day);
                          }
                        }}
                        data-testid={`split-rail-smart-schedule-${todo.id}`}
                        className="shrink-0 gap-1 max-md:min-h-11"
                      >
                        <ProjectIcon name="clock" className="size-3" />
                        {t('calendar.smartScheduleButton')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={loading || transitioning || isOptimistic}
                      onClick={() => !loading && !transitioning && !isOptimistic && onQuickSchedule(todo, day)}
                      data-testid={`split-rail-schedule-${todo.id}`}
                      className="shrink-0 gap-1 max-md:min-h-11"
                    >
                      <ProjectIcon name="calendar" className="size-3" />
                      {t('splitRail.quickScheduleAction')}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* Vy daily planner trigger */}
      {writer && (
        <div className="border-t border-border pt-2.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={vyOpen}
            onClick={onOpenVyPlanner}
            data-testid="split-rail-vy-plan"
            className="w-full justify-center gap-1.5 max-md:min-h-11"
          >
            <NavIcon name="appAi" className="text-proposal" />
            <span>{t('vyPlanner.button')}</span>
          </Button>
        </div>
      )}
    </aside>
  );
}
