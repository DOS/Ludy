// SPDX-License-Identifier: AGPL-3.0-only
// 1-click My Work Hourly Timebox scheduling popover for meeting action items (#8659).
// Lazily reads calendar events, meetings agenda, and open to-dos only when opened, proposes deterministic
// conflict-free working slots (works with AI off), warns on manual overlaps/VN holidays, and writes only on confirm.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  addTodoLocalDays,
  zonedDate,
  zonedInstant,
  type NoteMeetingHandoffActionItemTodo,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ClockIcon } from '@ludy/ui/components/clock-icon';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { useEffect, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { DateInput, datesBlockSave } from './date-input.tsx';
import { TimeInput } from './time-input.tsx';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isModuleOff } from '../lib/errors.ts';
import {
  MEETING_TIMEBOX_DURATION_PRESETS,
  describeSlotConflicts,
  findNextFreeTimeboxSlots,
  type SuggestedTimeboxSlot,
} from '../lib/meeting-timebox-suggest.ts';
import {
  browserTimeZone,
  formatDayBucketShort,
  formatDayBucketWeekday,
  mergeMyWorkCalendarItems,
} from '../lib/my-work.ts';
import { buildMyWorkCalendarHref } from '../lib/my-work-prefs.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const HM_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const LOOKAHEAD_DAYS = 7;
// Stay strictly below CALENDAR_RANGE_MAX_DAYS (120) so orpc.calendar.get never rejects the window.
const MAX_PREFERRED_AHEAD_DAYS = 60;

export interface MeetingActionTimeboxProps {
  meetingId: string;
  actionItemId: string;
  preferredDueOn?: string | null | undefined;
  savedTodo: NoteMeetingHandoffActionItemTodo | null;
  slug?: string | undefined;
  redactedEpoch?: number | undefined;
  onTodoUpdated?: ((next: NoteMeetingHandoffActionItemTodo) => void) | undefined;
}

function buildRangeBounds(days: readonly string[], timeZone: string): { from: string; to: string } {
  const first = days[0] ?? zonedDate(timeZone, Date.now());
  const last = days[days.length - 1] ?? first;
  return {
    from: new Date(zonedInstant(timeZone, first, 0)).toISOString(),
    to: new Date(zonedInstant(timeZone, addTodoLocalDays(last, 1), 0)).toISOString(),
  };
}

export function formatScheduledTimeboxLabel(
  dueOn: string,
  dueTime: string,
  durationMinutes: number | null | undefined,
  locale: 'vi' | 'en',
): string {
  const dayShort = formatDayBucketShort(dueOn, locale);
  const mins = durationMinutes ?? 30;
  return locale === 'en' ? `${dayShort} ${dueTime} (${mins}m)` : `${dayShort} ${dueTime} (${mins}p)`;
}

export function MeetingActionTimebox({
  meetingId,
  actionItemId,
  preferredDueOn = null,
  savedTodo,
  slug,
  redactedEpoch = 0,
  onTodoUpdated,
}: MeetingActionTimeboxProps) {
  const t = useTranslations('meetings.results.timebox');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const timeZone = useMemo(() => browserTimeZone(), []);
  const [open, setOpen] = useState(false);
  const [localOverride, setLocalOverride] = useState<NoteMeetingHandoffActionItemTodo | null>(null);

  useEffect(() => {
    setLocalOverride(null);
  }, [
    redactedEpoch,
    savedTodo?.todoId,
    savedTodo?.revision,
    savedTodo?.dueOn,
    savedTodo?.dueTime,
    savedTodo?.durationMinutes,
    savedTodo?.calendarEventId,
    savedTodo?.status,
  ]);

  const effectiveTodo = localOverride ?? savedTodo;
  const todoStatus = effectiveTodo?.status ?? 'open';
  const isDone = todoStatus === 'done';
  const isNotEditable = todoStatus !== 'open';
  const isScheduled = Boolean(effectiveTodo?.dueOn && effectiveTodo?.dueTime && effectiveTodo?.calendarEventId);

  const today = zonedDate(timeZone, Date.now());
  const maxPreferredDay = addTodoLocalDays(today, MAX_PREFERRED_AHEAD_DAYS);
  const boundedPreferredDay =
    preferredDueOn && ISO_DAY_RE.test(preferredDueOn) && preferredDueOn >= today && preferredDueOn <= maxPreferredDay
      ? preferredDueOn
      : null;

  const defaultDay =
    effectiveTodo?.dueOn && ISO_DAY_RE.test(effectiveTodo.dueOn)
      ? effectiveTodo.dueOn
      : boundedPreferredDay ?? today;

  const [dueOn, setDueOn] = useState(defaultDay);
  const [dueTime, setDueTime] = useState(effectiveTodo?.dueTime ?? '09:00');
  const [durationMinutes, setDurationMinutes] = useState<number>(effectiveTodo?.durationMinutes ?? 30);
  const [hasEditedForm, setHasEditedForm] = useState(false);

  const scanDays = useMemo(() => {
    const days: string[] = [];
    const seen = new Set<string>();
    const add = (d: string) => {
      if (ISO_DAY_RE.test(d) && !seen.has(d)) {
        seen.add(d);
        days.push(d);
      }
    };
    for (let i = 0; i < LOOKAHEAD_DAYS; i++) {
      add(addTodoLocalDays(today, i));
    }
    if (boundedPreferredDay) {
      add(boundedPreferredDay);
    }
    if (ISO_DAY_RE.test(dueOn) && dueOn >= today && dueOn <= maxPreferredDay) {
      add(dueOn);
    }
    return days.sort();
  }, [today, maxPreferredDay, boundedPreferredDay, dueOn]);

  const rangeBounds = useMemo(() => buildRangeBounds(scanDays, timeZone), [scanDays, timeZone]);
  const dueOnOutsidePrimaryWindow = open && ISO_DAY_RE.test(dueOn) && !scanDays.includes(dueOn);
  const extraDayBounds = useMemo(
    () => (dueOnOutsidePrimaryWindow ? buildRangeBounds([dueOn], timeZone) : null),
    [dueOnOutsidePrimaryWindow, dueOn, timeZone],
  );

  const calendarQuery = useQuery({
    ...orpc.calendar.get.queryOptions({ input: { from: rangeBounds.from, to: rangeBounds.to } }),
    enabled: open,
    staleTime: 30_000,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });

  const extraDayCalendarQuery = useQuery({
    ...orpc.calendar.get.queryOptions({
      input: extraDayBounds ?? { from: rangeBounds.from, to: rangeBounds.to },
    }),
    enabled: dueOnOutsidePrimaryWindow && extraDayBounds !== null,
    staleTime: 30_000,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });

  const agendaQuery = useQuery({
    ...orpc.meetings.agenda.list.queryOptions({ input: { range: 'upcoming' } }),
    enabled: open,
    staleTime: 30_000,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });

  const openTodosQuery = useQuery({
    ...orpc.notes.todos.list.queryOptions({ input: { view: 'open', limit: 200 } }),
    enabled: open,
    staleTime: 30_000,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });

  const mergedDays = useMemo(() => {
    if (!dueOnOutsidePrimaryWindow) return scanDays;
    return [...scanDays, dueOn].sort();
  }, [scanDays, dueOnOutsidePrimaryWindow, dueOn]);

  const calendarItemsByDay = useMemo(() => {
    if (!open) return {};
    const primaryEvents = calendarQuery.data && !isModuleOff(calendarQuery.error) ? calendarQuery.data.events : [];
    const extraEvents =
      dueOnOutsidePrimaryWindow && extraDayCalendarQuery.data && !isModuleOff(extraDayCalendarQuery.error)
        ? extraDayCalendarQuery.data.events
        : [];
    const seenEventIds = new Set<string>();
    const combinedEvents = [...primaryEvents, ...extraEvents].filter((ev) => {
      if (seenEventIds.has(ev.id)) return false;
      seenEventIds.add(ev.id);
      return true;
    });
    return mergeMyWorkCalendarItems({
      days: mergedDays,
      timeZone,
      todos: openTodosQuery.data ?? [],
      events: combinedEvents,
      agendaEvents: agendaQuery.data && !isModuleOff(agendaQuery.error) ? agendaQuery.data.events : [],
    });
  }, [
    open,
    mergedDays,
    timeZone,
    openTodosQuery.data,
    calendarQuery.data,
    calendarQuery.error,
    dueOnOutsidePrimaryWindow,
    extraDayCalendarQuery.data,
    extraDayCalendarQuery.error,
    agendaQuery.data,
    agendaQuery.error,
  ]);

  const suggestedSlots = useMemo(() => {
    if (!open) return [];
    return findNextFreeTimeboxSlots({
      startDay: today,
      nowMs: Date.now(),
      timeZone,
      durationMinutes,
      calendarItemsByDay,
      excludeTodoId: effectiveTodo?.todoId ?? null,
      preferredDay: boundedPreferredDay,
      maxDays: LOOKAHEAD_DAYS,
      maxSuggestions: 3,
    });
  }, [open, today, timeZone, durationMinutes, calendarItemsByDay, effectiveTodo?.todoId, boundedPreferredDay]);

  // Pre-fill the first conflict-free slot for unscheduled items until the user edits manually.
  useEffect(() => {
    if (!open || isScheduled || hasEditedForm) return;
    const first = suggestedSlots[0];
    if (!first) return;
    setDueOn(first.day);
    setDueTime(first.startTime);
  }, [open, isScheduled, hasEditedForm, suggestedSlots]);

  const conflicts = useMemo(
    () =>
      open
        ? describeSlotConflicts({
            day: dueOn,
            startTime: dueTime,
            durationMinutes,
            calendarItemsByDay,
            excludeTodoId: effectiveTodo?.todoId ?? null,
          })
        : { holiday: null, reasons: [], overlapsTodoCount: 0 },
    [open, dueOn, dueTime, durationMinutes, calendarItemsByDay, effectiveTodo?.todoId],
  );

  const scheduleMutation = useMutation({
    mutationFn: async () => {
      let todoId = effectiveTodo?.todoId ?? null;
      let revision = effectiveTodo?.revision;

      if (todoId === null) {
        const created = await orpc.notes.todos.fromMeetingActionItem.call({
          meetingId,
          itemIds: [actionItemId],
          timeZone,
        });
        const first = created.todos[0];
        if (!first) {
          throw new Error('Could not create personal to-do for action item');
        }
        todoId = first.todoId;
        revision = first.revision;
      }

      const scheduled = await orpc.notes.todos.timeblock.call({
        todoId,
        ...(revision !== undefined ? { revision } : {}),
        dueOn,
        dueTime,
        durationMinutes,
        timeZone,
      });
      return {
        actionItemId,
        todoId: scheduled.todoId,
        revision: scheduled.revision,
        status: 'open' as const,
        dueOn,
        dueTime,
        durationMinutes: scheduled.durationMinutes,
        timeZone,
        calendarEventId: scheduled.calendarEventId,
      };
    },
    onSuccess: (next) => {
      setLocalOverride(next);
      onTodoUpdated?.(next);
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.notes.meetingHandoffState.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.calendar.get.key() });
      toast(t('scheduledToast', { time: `${formatDayBucketShort(next.dueOn, locale)} ${next.dueTime}` }), 'success');
      setOpen(false);
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.notes.meetingHandoffState.key() });
    },
  });

  const clearMutation = useMutation({
    mutationFn: async () => {
      if (!effectiveTodo) return null;
      const cleared = await orpc.notes.todos.untimeblock.call({
        todoId: effectiveTodo.todoId,
        ...(effectiveTodo.revision !== undefined ? { revision: effectiveTodo.revision } : {}),
        clearDueTime: true,
      });
      return {
        ...effectiveTodo,
        revision: cleared.revision,
        dueTime: null,
        durationMinutes: null,
        calendarEventId: null,
      };
    },
    onSuccess: (next) => {
      if (!next) return;
      setLocalOverride(next);
      onTodoUpdated?.(next);
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.notes.meetingHandoffState.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.calendar.get.key() });
      toast(t('clearedToast'), 'success');
      setOpen(false);
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.notes.meetingHandoffState.key() });
    },
  });

  useEffect(() => {
    if (!open) return;
    setHasEditedForm(false);
    scheduleMutation.reset();
    clearMutation.reset();
    setDueOn(
      effectiveTodo?.dueOn && ISO_DAY_RE.test(effectiveTodo.dueOn)
        ? effectiveTodo.dueOn
        : boundedPreferredDay ?? today,
    );
    setDueTime(effectiveTodo?.dueTime ?? '09:00');
    setDurationMinutes(effectiveTodo?.durationMinutes ?? 30);
    // Reset only when popover opens or linked todo metadata changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, effectiveTodo?.dueOn, effectiveTodo?.dueTime, effectiveTodo?.durationMinutes, boundedPreferredDay, today]);

  const canConfirm =
    ISO_DAY_RE.test(dueOn) && HM_TIME_RE.test(dueTime) && !scheduleMutation.isPending && !clearMutation.isPending;
  const hasConflictWarning =
    conflicts.holiday !== null || conflicts.reasons.length > 0 || conflicts.overlapsTodoCount > 0;

  const formatSlotChip = (slot: SuggestedTimeboxSlot): string => {
    const dayPrefix =
      slot.labelKind === 'today'
        ? t('todayShort')
        : slot.labelKind === 'tomorrow'
          ? t('tomorrowShort')
          : `${formatDayBucketWeekday(slot.day, locale)} ${formatDayBucketShort(slot.day, locale)}`;
    return `${dayPrefix} ${slot.startTime}-${slot.endTime}`;
  };

  const conflictLabels: string[] = [];
  if (conflicts.holiday) {
    conflictLabels.push(t('conflictHoliday', { name: conflicts.holiday.name }));
  }
  for (const reason of conflicts.reasons) {
    if (reason === 'meeting') conflictLabels.push(t('conflictMeeting'));
    else if (reason === 'time_off') conflictLabels.push(t('conflictTimeOff'));
    else if (reason === 'booking') conflictLabels.push(t('conflictBooking'));
    else conflictLabels.push(t('conflictBusy'));
  }
  if (conflicts.overlapsTodoCount > 0) {
    conflictLabels.push(t('conflictTodo', { count: String(conflicts.overlapsTodoCount) }));
  }

  if (isDone) {
    return (
      <Badge variant="secondary" data-testid="timebox-action-item-done">
        {t('todoDone')}
      </Badge>
    );
  }
  // Backend todoTimeblock rejects non-open to-dos (handed_over / cancelled) with 409 TODO_NOT_CHANGEABLE.
  if (isNotEditable) {
    return null;
  }

  const calendarHref = slug ? buildMyWorkCalendarHref(slug, effectiveTodo?.dueOn ?? dueOn) : null;
  const scheduledLabel =
    isScheduled && effectiveTodo?.dueOn && effectiveTodo?.dueTime
      ? formatScheduledTimeboxLabel(
          effectiveTodo.dueOn,
          effectiveTodo.dueTime,
          effectiveTodo.durationMinutes,
          locale,
        )
      : null;

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={`gap-1.5 ${PHONE_TARGET}`}
              data-testid={scheduledLabel ? 'timebox-action-item-badge' : 'timebox-action-item-trigger'}
              {...(scheduledLabel ? { 'aria-label': `${t('rescheduleAria')}: ${scheduledLabel}` } : {})}
            />
          }
        >
          <ClockIcon className={scheduledLabel ? 'size-3.5 text-primary' : 'size-3.5'} />
          <span>{scheduledLabel ?? t('button')}</span>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-80 space-y-3 p-3"
          data-date-block=""
          data-testid="timebox-action-item-popover"
        >
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              <NavIcon name="appAi" className="size-4 text-proposal" />
              <span>{isScheduled ? t('rescheduleTitle') : t('popoverTitle')}</span>
            </div>
            <p className="text-xs text-muted-foreground">{t('popoverHint')}</p>
          </div>

          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-muted-foreground">{t('suggestedHeading')}</span>
            {calendarQuery.isPending || agendaQuery.isPending || openTodosQuery.isPending ? (
              <p className="text-xs text-muted-foreground">{t('loadingSlots')}</p>
            ) : suggestedSlots.length > 0 ? (
              <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('suggestedHeading')}>
                {suggestedSlots.map((slot) => {
                  const selected = dueOn === slot.day && dueTime === slot.startTime;
                  return (
                    <Button
                      key={`${slot.day}-${slot.startTime}`}
                      type="button"
                      size="sm"
                      variant={selected ? 'default' : 'outline'}
                      aria-pressed={selected}
                      className="h-auto px-2 py-1 text-xs max-md:min-h-11"
                      data-testid="timebox-suggested-slot"
                      onClick={() => {
                        setDueOn(slot.day);
                        setDueTime(slot.startTime);
                        setHasEditedForm(true);
                      }}
                    >
                      {formatSlotChip(slot)}
                    </Button>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">{t('noSuggestedSlots')}</p>
            )}
          </div>

          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-muted-foreground">{t('durationLabel')}</span>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('durationLabel')}>
              {MEETING_TIMEBOX_DURATION_PRESETS.map((minutes) => (
                <Button
                  key={minutes}
                  type="button"
                  size="sm"
                  variant={durationMinutes === minutes ? 'default' : 'outline'}
                  aria-pressed={durationMinutes === minutes}
                  className="h-8 px-2.5 text-xs max-md:min-h-11"
                  data-testid={`timebox-duration-${minutes}`}
                  onClick={() => setDurationMinutes(minutes)}
                >
                  {t('durationMinutes', { minutes: String(minutes) })}
                </Button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">{t('dateLabel')}</span>
              <DateInput
                aria-label={t('dateLabel')}
                value={dueOn}
                onChange={(nextDay) => {
                  setDueOn(nextDay);
                  setHasEditedForm(true);
                }}
              />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">{t('startTimeLabel')}</span>
              <TimeInput
                aria-label={t('startTimeLabel')}
                value={dueTime}
                onChange={(nextTime) => {
                  setDueTime(nextTime);
                  setHasEditedForm(true);
                }}
              />
            </label>
          </div>

          {hasConflictWarning && (
            <div
              role="status"
              className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs text-warning"
              data-testid="timebox-conflict-warning"
            >
              {t('conflictWarningPrefix')} {conflictLabels.join(', ')}.
            </div>
          )}

          {(scheduleMutation.error || clearMutation.error) && (
            <ErrorText>{errorMessage(scheduleMutation.error ?? clearMutation.error)}</ErrorText>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            {isScheduled ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                loading={clearMutation.isPending}
                disabled={scheduleMutation.isPending}
                className="max-md:min-h-11"
                data-testid="timebox-action-item-clear"
                onClick={() => clearMutation.mutate()}
              >
                {t('clear')}
              </Button>
            ) : (
              <span />
            )}
            <Button
              type="button"
              size="sm"
              loading={scheduleMutation.isPending}
              disabled={!canConfirm}
              className="max-md:min-h-11"
              data-testid="timebox-action-item-confirm"
              onClick={(ev) => {
                if (datesBlockSave(ev.currentTarget)) return;
                scheduleMutation.mutate();
              }}
            >
              {isScheduled ? t('updateConfirm') : t('confirm')}
            </Button>
          </div>
        </PopoverContent>
      </Popover>

      {isScheduled && calendarHref && (
        <a
          href={calendarHref}
          className={`text-xs text-link underline ${PHONE_TARGET}`}
          data-testid="timebox-action-item-open-calendar"
        >
          {t('openCalendar')}
        </a>
      )}
    </span>
  );
}
