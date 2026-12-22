// SPDX-License-Identifier: AGPL-3.0-only
// 1-click My Work Hourly Timebox scheduling popover for meeting action items (#8659).
// Lazily reads calendar events, meetings agenda, and open to-dos only when opened, proposes deterministic
// conflict-free working slots (works with AI off), warns on manual overlaps/VN holidays, and writes only on confirm.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  TODO_DURATION_MAX,
  TODO_DURATION_MIN,
  addTodoLocalDays,
  isRealCalendarDate,
  zonedDate,
  zonedInstant,
  type NoteMeetingHandoffActionItemTodo,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ClockIcon } from '@ludy/ui/components/clock-icon';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { DateInput, datesBlockSave } from './date-input.tsx';
import { TimeInput } from './time-input.tsx';
import { ErrorText, retryFocus, retryLoad } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isModuleOff } from '../lib/errors.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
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

const HM_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DEFAULT_DUE_TIME = '09:00';
const DEFAULT_DURATION_MINUTES = 30;
const LOOKAHEAD_DAYS = 7;
// Stay strictly below CALENDAR_RANGE_MAX_DAYS (120) so orpc.calendar.get never rejects the window.
const MAX_PREFERRED_AHEAD_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface MeetingActionTimeboxProps {
  meetingId: string;
  actionItemId: string;
  preferredDueOn?: string | null | undefined;
  savedTodo: NoteMeetingHandoffActionItemTodo | null;
  slug?: string | undefined;
  redactedEpoch?: number | undefined;
  onTodoUpdated?: ((next: NoteMeetingHandoffActionItemTodo) => void) | undefined;
}

function isValidIsoDay(value: string | null | undefined): value is string {
  return typeof value === 'string' && isRealCalendarDate(value);
}

function isValidDueTime(value: string | null | undefined): value is string {
  return typeof value === 'string' && HM_TIME_RE.test(value);
}

/** One line of display text: no control, bidi, zero-width or lone surrogate characters, in NFC. */
export function sanitizeInlineText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\p{Cf}\p{Cs}]/gu, '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A whole number of minutes the kernel accepts (`zTodoDurationMinutes`); anything not a positive number reads as 30. */
export function normalizeDurationMinutes(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return DEFAULT_DURATION_MINUTES;
  return Math.max(TODO_DURATION_MIN, Math.min(TODO_DURATION_MAX, Math.round(value)));
}

/** The instants that cover `days`. Days that are not on the calendar are skipped, so a bad date never throws. */
export function buildRangeBounds(days: readonly string[], timeZone: string): { from: string; to: string } {
  const realDays = days.filter(isValidIsoDay);
  const first = realDays[0] ?? zonedDate(timeZone, Date.now());
  const last = realDays[realDays.length - 1] ?? first;
  const from = zonedInstant(timeZone, first, 0);
  const to = zonedInstant(timeZone, addTodoLocalDays(last, 1), 0);
  const safeFrom = Number.isFinite(from) ? from : Date.now();
  const safeTo = Number.isFinite(to) && to > safeFrom ? to : safeFrom + DAY_MS;
  return { from: new Date(safeFrom).toISOString(), to: new Date(safeTo).toISOString() };
}

/** `08/06 09:30 (60m)`; empty when the date or the time is not a real one. */
export function formatScheduledTimeboxLabel(
  dueOn: string,
  dueTime: string,
  durationMinutes: number | null | undefined,
  locale: 'vi' | 'en',
): string {
  if (!isValidIsoDay(dueOn) || !isValidDueTime(dueTime)) return '';
  const dayShort = formatDayBucketShort(dueOn, locale);
  const mins = normalizeDurationMinutes(durationMinutes);
  return locale === 'en' ? `${dayShort} ${dueTime} (${mins}m)` : `${dayShort} ${dueTime} (${mins}p)`;
}

const SCHEDULE_ERROR_COPY = {
  vi: { warning: 'Chưa đọc được hết lịch của bạn, nên khung giờ có thể bị trùng.', retry: 'Thử lại' },
  en: { warning: 'Part of your schedule could not be read, so a slot may overlap something.', retry: 'Try again' },
} as const;

// A schedule source that failed to load. The retry takes the focus back when it fails again, as `LoadError` does.
function ScheduleLoadError({
  errors,
  refetch,
  isFetching,
  locale,
}: {
  errors: readonly unknown[];
  refetch: () => unknown;
  isFetching: boolean;
  locale: 'vi' | 'en';
}) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (retryFocus.pending && !isFetching) {
      retryFocus.pending = false;
      button.current?.focus();
    }
  }, [isFetching]);
  const copy = SCHEDULE_ERROR_COPY[locale];
  const messages = [...new Set(errors.map((error) => errorMessage(error)))];
  return (
    <div data-testid="timebox-schedule-error">
      <ErrorText>
        <p>{copy.warning}</p>
        {messages.map((message) => (
          <p key={message}>{message}</p>
        ))}
        <Button
          ref={button}
          type="button"
          size="sm"
          variant="outline"
          loading={isFetching}
          className="mt-2 justify-self-start max-md:min-h-11"
          data-testid="timebox-schedule-retry"
          onClick={() => void retryLoad(refetch)}
        >
          {copy.retry}
        </Button>
      </ErrorText>
    </div>
  );
}

interface ScopedTodoOverride {
  readonly scope: string;
  readonly todo: NoteMeetingHandoffActionItemTodo;
}

interface ActiveActionToken {
  readonly scope: string;
  readonly epoch: number;
  readonly kind: 'schedule' | 'clear';
}

interface ScheduleMutationVars {
  readonly slug: string;
  readonly scope: string;
  readonly epoch: number;
  readonly meetingId: string;
  readonly actionItemId: string;
  readonly todoId: string | null;
  readonly revision: number | undefined;
  readonly dueOn: string;
  readonly dueTime: string;
  readonly durationMinutes: number;
  readonly timeZone: string;
}

interface ClearMutationVars {
  readonly slug: string;
  readonly scope: string;
  readonly epoch: number;
  readonly todo: NoteMeetingHandoffActionItemTodo;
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
  const orgSlug = slug ?? '';
  const scope = `${orgSlug}:${meetingId}:${actionItemId}`;

  const [openScope, setOpenScope] = useState<string | null>(null);
  const [localOverride, setLocalOverride] = useState<ScopedTodoOverride | null>(null);
  const [activeEpoch, setActiveEpoch] = useState(0);
  const [inFlightByScope, setInFlightByScope] = useState<Record<string, ActiveActionToken>>({});

  const mountedRef = useRef(false);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const slugRef = useRef(orgSlug);
  slugRef.current = orgSlug;
  const prevScopeRef = useRef(scope);
  const prevRedactedEpochRef = useRef(redactedEpoch);
  const actionEpochRef = useRef(0);
  const inFlightRef = useRef<Map<string, ActiveActionToken>>(new Map());
  const onTodoUpdatedRef = useRef(onTodoUpdated);
  onTodoUpdatedRef.current = onTodoUpdated;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setLocalOverride(null);
  }, [
    scope,
    redactedEpoch,
    savedTodo?.todoId,
    savedTodo?.revision,
    savedTodo?.dueOn,
    savedTodo?.dueTime,
    savedTodo?.durationMinutes,
    savedTodo?.calendarEventId,
    savedTodo?.status,
  ]);

  const open = openScope === scope;
  const scopedOverride = localOverride !== null && localOverride.scope === scope ? localOverride.todo : null;
  const effectiveTodo = scopedOverride ?? savedTodo;
  const effectiveDueOn = effectiveTodo?.dueOn ?? null;
  const effectiveDueTime = effectiveTodo?.dueTime ?? null;
  const effectiveDurationMinutes = effectiveTodo?.durationMinutes ?? null;
  const todoStatus = effectiveTodo?.status ?? 'open';
  const isDone = todoStatus === 'done';
  const isNotEditable = todoStatus !== 'open';
  const isScheduled = Boolean(effectiveTodo?.dueOn && effectiveTodo?.dueTime && effectiveTodo?.calendarEventId);

  const today = zonedDate(timeZone, Date.now());
  const maxPreferredDay = addTodoLocalDays(today, MAX_PREFERRED_AHEAD_DAYS);
  const boundedPreferredDay =
    isValidIsoDay(preferredDueOn) && preferredDueOn >= today && preferredDueOn <= maxPreferredDay
      ? preferredDueOn
      : null;

  const defaultDay =
    isValidIsoDay(effectiveTodo?.dueOn) ? effectiveTodo.dueOn : boundedPreferredDay ?? today;

  const [dueOn, setDueOn] = useState(defaultDay);
  const [dueTime, setDueTime] = useState(
    isValidDueTime(effectiveTodo?.dueTime) ? effectiveTodo.dueTime : DEFAULT_DUE_TIME,
  );
  const [durationMinutes, setDurationMinutes] = useState<number>(() =>
    normalizeDurationMinutes(effectiveTodo?.durationMinutes),
  );
  const [hasEditedForm, setHasEditedForm] = useState(false);
  const hasEditedFormRef = useRef(false);
  hasEditedFormRef.current = hasEditedForm;

  const scanDays = useMemo(() => {
    const days: string[] = [];
    const seen = new Set<string>();
    const add = (d: string) => {
      if (isValidIsoDay(d) && !seen.has(d)) {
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
    if (isValidIsoDay(dueOn) && dueOn >= today && dueOn <= maxPreferredDay) {
      add(dueOn);
    }
    return days.sort();
  }, [today, maxPreferredDay, boundedPreferredDay, dueOn]);

  const rangeBounds = useMemo(() => buildRangeBounds(scanDays, timeZone), [scanDays, timeZone]);
  const dueOnOutsidePrimaryWindow = open && isValidIsoDay(dueOn) && !scanDays.includes(dueOn);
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

  // A switched-off module has nothing to overlap with; any other failure leaves a gap the user must hear about.
  const failedScheduleQueries = [
    calendarQuery,
    // Outside the extra day this query reads the primary window's key, so its error is the primary's.
    ...(dueOnOutsidePrimaryWindow ? [extraDayCalendarQuery] : []),
    agendaQuery,
    openTodosQuery,
  ].filter((query) => query.error !== null && !isModuleOff(query.error));
  const isScheduleLoading =
    calendarQuery.isPending ||
    agendaQuery.isPending ||
    openTodosQuery.isPending ||
    (dueOnOutsidePrimaryWindow && extraDayCalendarQuery.isPending);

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

  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    if (!justOpened && hasEditedFormRef.current) return;
    if (justOpened) {
      hasEditedFormRef.current = false;
      setHasEditedForm(false);
    }
    setDueOn(
      isValidIsoDay(effectiveDueOn)
        ? effectiveDueOn
        : boundedPreferredDay ?? today,
    );
    setDueTime(isValidDueTime(effectiveDueTime) ? effectiveDueTime : DEFAULT_DUE_TIME);
    setDurationMinutes(normalizeDurationMinutes(effectiveDurationMinutes));
  }, [open, effectiveDueOn, effectiveDueTime, effectiveDurationMinutes, boundedPreferredDay, today]);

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

  const isCurrentAction = (vars: { readonly scope: string; readonly epoch: number }): boolean =>
    mountedRef.current && scopeRef.current === vars.scope && actionEpochRef.current === vars.epoch;

  // The caches belong to the org on screen: an answer for the org the user has left must not refetch this one's.
  // An org switch usually leaves the page, so the prop never changes: the org the requests carry decides then.
  const isCurrentOrg = (vars: { readonly slug: string }): boolean =>
    slugRef.current === vars.slug && (vars.slug === '' || (getCurrentOrg() ?? vars.slug) === vars.slug);

  const scheduleMutation = useMutation({
    mutationFn: async (vars: ScheduleMutationVars) => {
      let todoId = vars.todoId;
      let revision = vars.revision;
      let createdTodo: NoteMeetingHandoffActionItemTodo | null = null;

      if (todoId === null) {
        const created = await orpc.notes.todos.fromMeetingActionItem.call({
          meetingId: vars.meetingId,
          itemIds: [vars.actionItemId],
          timeZone: vars.timeZone,
        });
        const first = created.todos[0];
        if (!first) {
          throw new Error('Could not create personal to-do for action item');
        }
        todoId = first.todoId;
        revision = first.revision;
        createdTodo = {
          actionItemId: vars.actionItemId,
          todoId: first.todoId,
          revision: first.revision,
          status: 'open',
          dueOn: null,
          dueTime: null,
          durationMinutes: null,
          timeZone: vars.timeZone,
          calendarEventId: null,
        };
        // Requests carry the org on screen, so the second step would reach the wrong org after a switch.
        if (!isCurrentOrg(vars)) {
          throw new Error('Organization changed before the to-do was scheduled');
        }
      }

      try {
        const scheduled = await orpc.notes.todos.timeblock.call({
          todoId,
          ...(revision !== undefined ? { revision } : {}),
          dueOn: vars.dueOn,
          dueTime: vars.dueTime,
          durationMinutes: vars.durationMinutes,
          timeZone: vars.timeZone,
        });
        return {
          actionItemId: vars.actionItemId,
          todoId: scheduled.todoId,
          revision: scheduled.revision,
          status: 'open' as const,
          dueOn: vars.dueOn,
          dueTime: vars.dueTime,
          durationMinutes: scheduled.durationMinutes,
          timeZone: vars.timeZone,
          calendarEventId: scheduled.calendarEventId,
        };
      } catch (error) {
        if (createdTodo !== null) {
          if (isCurrentOrg(vars)) {
            void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
          }
          // If the user switched items or reopened the popover mid-flight, skip UI writes and rely on
          // cache invalidation + server-side idempotency of fromMeetingActionItem per (org, owner, action item).
          if (isCurrentAction(vars)) {
            setLocalOverride({ scope: vars.scope, todo: createdTodo });
            onTodoUpdatedRef.current?.(createdTodo);
          }
        }
        throw error;
      }
    },
    onSuccess: (next, vars) => {
      if (!isCurrentOrg(vars)) return;
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.notes.meetingHandoffState.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.calendar.get.key() });
      if (!isCurrentAction(vars)) return;
      setLocalOverride({ scope: vars.scope, todo: next });
      onTodoUpdatedRef.current?.(next);
      toast(t('scheduledToast', { time: `${formatDayBucketShort(next.dueOn, locale)} ${next.dueTime}` }), 'success');
      setOpenScope(null);
    },
    onError: (_error, vars) => {
      if (!isCurrentOrg(vars)) return;
      void queryClient.invalidateQueries({ queryKey: orpc.notes.meetingHandoffState.key() });
    },
    onSettled: (_data, _error, vars) => {
      if (inFlightRef.current.get(vars.scope)?.epoch === vars.epoch) {
        inFlightRef.current.delete(vars.scope);
      }
      if (mountedRef.current) {
        setInFlightByScope((cur) => {
          if (cur[vars.scope]?.epoch !== vars.epoch) return cur;
          const next = { ...cur };
          delete next[vars.scope];
          return next;
        });
      }
    },
  });

  const clearMutation = useMutation({
    mutationFn: async (vars: ClearMutationVars) => {
      const cleared = await orpc.notes.todos.untimeblock.call({
        todoId: vars.todo.todoId,
        ...(vars.todo.revision !== undefined ? { revision: vars.todo.revision } : {}),
        clearDueTime: true,
      });
      return {
        ...vars.todo,
        revision: cleared.revision,
        dueTime: null,
        durationMinutes: null,
        calendarEventId: null,
      };
    },
    onSuccess: (next, vars) => {
      if (!isCurrentOrg(vars)) return;
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.notes.meetingHandoffState.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.calendar.get.key() });
      if (!isCurrentAction(vars)) return;
      setLocalOverride({ scope: vars.scope, todo: next });
      onTodoUpdatedRef.current?.(next);
      toast(t('clearedToast'), 'success');
      setOpenScope(null);
    },
    onError: (_error, vars) => {
      if (!isCurrentOrg(vars)) return;
      void queryClient.invalidateQueries({ queryKey: orpc.notes.meetingHandoffState.key() });
    },
    onSettled: (_data, _error, vars) => {
      if (inFlightRef.current.get(vars.scope)?.epoch === vars.epoch) {
        inFlightRef.current.delete(vars.scope);
      }
      if (mountedRef.current) {
        setInFlightByScope((cur) => {
          if (cur[vars.scope]?.epoch !== vars.epoch) return cur;
          const next = { ...cur };
          delete next[vars.scope];
          return next;
        });
      }
    },
  });

  const resetScheduleMutation = scheduleMutation.reset;
  const resetClearMutation = clearMutation.reset;

  useEffect(() => {
    if (prevScopeRef.current === scope) return;
    prevScopeRef.current = scope;
    const nextEpoch = actionEpochRef.current + 1;
    actionEpochRef.current = nextEpoch;
    setActiveEpoch(nextEpoch);
    setOpenScope(null);
    setLocalOverride(null);
    hasEditedFormRef.current = false;
    setHasEditedForm(false);
    setDueOn(
      isValidIsoDay(savedTodo?.dueOn)
        ? savedTodo.dueOn
        : boundedPreferredDay ?? today,
    );
    setDueTime(isValidDueTime(savedTodo?.dueTime) ? savedTodo.dueTime : DEFAULT_DUE_TIME);
    setDurationMinutes(normalizeDurationMinutes(savedTodo?.durationMinutes));
    resetScheduleMutation();
    resetClearMutation();
  }, [
    scope,
    savedTodo?.dueOn,
    savedTodo?.dueTime,
    savedTodo?.durationMinutes,
    boundedPreferredDay,
    today,
    resetScheduleMutation,
    resetClearMutation,
  ]);

  useEffect(() => {
    if (prevRedactedEpochRef.current === redactedEpoch) return;
    prevRedactedEpochRef.current = redactedEpoch;
    const nextEpoch = actionEpochRef.current + 1;
    actionEpochRef.current = nextEpoch;
    setActiveEpoch(nextEpoch);
    setLocalOverride(null);
    resetScheduleMutation();
    resetClearMutation();
  }, [redactedEpoch, resetScheduleMutation, resetClearMutation]);

  const scheduleMatchesActive =
    scheduleMutation.variables?.scope === scope && scheduleMutation.variables?.epoch === activeEpoch;
  const clearMatchesActive =
    clearMutation.variables?.scope === scope && clearMutation.variables?.epoch === activeEpoch;
  const activeInFlight = inFlightByScope[scope];
  const isSchedulePending =
    activeInFlight?.kind === 'schedule' || (scheduleMutation.isPending && scheduleMatchesActive);
  const isClearPending =
    activeInFlight?.kind === 'clear' || (clearMutation.isPending && clearMatchesActive);
  const isMutating = isSchedulePending || isClearPending;
  const activeError =
    (scheduleMatchesActive ? scheduleMutation.error : null) ??
    (clearMatchesActive ? clearMutation.error : null);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setOpenScope(null);
      return;
    }
    if (open) return;
    const nextEpoch = actionEpochRef.current + 1;
    actionEpochRef.current = nextEpoch;
    setActiveEpoch(nextEpoch);
    resetScheduleMutation();
    resetClearMutation();
    setOpenScope(scope);
  };

  const handleClear = () => {
    if (!effectiveTodo || isMutating || inFlightRef.current.has(scope)) return;
    const nextEpoch = actionEpochRef.current + 1;
    actionEpochRef.current = nextEpoch;
    const token: ActiveActionToken = { scope, epoch: nextEpoch, kind: 'clear' };
    inFlightRef.current.set(scope, token);
    setActiveEpoch(nextEpoch);
    setInFlightByScope((cur) => ({ ...cur, [scope]: token }));
    resetScheduleMutation();
    clearMutation.mutate({
      slug: orgSlug,
      scope,
      epoch: nextEpoch,
      todo: { ...effectiveTodo },
    });
  };

  const handleConfirm = (buttonEl: Element) => {
    if (datesBlockSave(buttonEl)) return;
    if (!isValidIsoDay(dueOn) || !isValidDueTime(dueTime) || isMutating || inFlightRef.current.has(scope)) return;
    const nextEpoch = actionEpochRef.current + 1;
    actionEpochRef.current = nextEpoch;
    const token: ActiveActionToken = { scope, epoch: nextEpoch, kind: 'schedule' };
    inFlightRef.current.set(scope, token);
    setActiveEpoch(nextEpoch);
    setInFlightByScope((cur) => ({ ...cur, [scope]: token }));
    resetClearMutation();
    scheduleMutation.mutate({
      slug: orgSlug,
      scope,
      epoch: nextEpoch,
      meetingId,
      actionItemId,
      todoId: effectiveTodo?.todoId ?? null,
      revision: effectiveTodo?.revision,
      dueOn,
      dueTime,
      durationMinutes: normalizeDurationMinutes(durationMinutes),
      timeZone,
    });
  };

  const canConfirm = isValidIsoDay(dueOn) && isValidDueTime(dueTime) && !isMutating;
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
    conflictLabels.push(
      t('conflictHoliday', {
        name: sanitizeInlineText(conflicts.holiday.name) || formatDayBucketShort(dueOn, locale),
      }),
    );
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
        ) || null
      : null;

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Popover open={open} onOpenChange={handleOpenChange}>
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
            {isScheduleLoading ? (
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
                      disabled={isMutating}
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
                  disabled={isMutating}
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
                disabled={isMutating}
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
                disabled={isMutating}
                onChange={(nextTime) => {
                  setDueTime(nextTime);
                  setHasEditedForm(true);
                }}
              />
            </label>
          </div>

          {failedScheduleQueries.length > 0 && (
            <ScheduleLoadError
              errors={failedScheduleQueries.map((query) => query.error)}
              refetch={() => Promise.all(failedScheduleQueries.map((query) => query.refetch()))}
              isFetching={failedScheduleQueries.some((query) => query.isFetching)}
              locale={locale}
            />
          )}

          {/* Always mounted: a live region that arrives together with its text is often not read out. */}
          <div role="status" aria-live="polite" className={hasConflictWarning ? undefined : 'sr-only'}>
            {hasConflictWarning && (
              <div
                className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs text-warning"
                data-testid="timebox-conflict-warning"
              >
                {t('conflictWarningPrefix')} {conflictLabels.join(', ')}.
              </div>
            )}
          </div>

          {activeError !== null && (
            <ErrorText>{errorMessage(activeError)}</ErrorText>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            {isScheduled ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                loading={isClearPending}
                disabled={isClearPending || isSchedulePending}
                className="max-md:min-h-11"
                data-testid="timebox-action-item-clear"
                onClick={handleClear}
              >
                {t('clear')}
              </Button>
            ) : (
              <span />
            )}
            <Button
              type="button"
              size="sm"
              loading={isSchedulePending}
              disabled={!canConfirm}
              className="max-md:min-h-11"
              data-testid="timebox-action-item-confirm"
              onClick={(ev) => handleConfirm(ev.currentTarget)}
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
