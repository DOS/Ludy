// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic conflict-free slot finder and overlap classifier for scheduling meeting action items into
// My Work Hourly Timebox (#8659). Works completely with AI off; avoids weekends, Vietnamese public holidays,
// lunch break (12:00-13:30), meetings, bookings, HR time-off, busy calendar events, and other timeboxed to-dos.
import {
  DEFAULT_TIME_ZONE,
  TODO_DURATION_MAX,
  TODO_DURATION_MIN,
  addTodoLocalDays,
  isTimeZone,
  weekdayOf,
  zonedDate,
  type PublicHoliday,
} from '@ludy/kernel-contract';
import {
  formatMinutesHm,
  localTimeHm,
  parseHmMinutes,
  type MyWorkCalendarItem,
} from './my-work.ts';
import {
  TIMEBOX_END_MIN,
  TIMEBOX_SLOT_MINUTES,
  TIMEBOX_START_MIN,
  conflictKindOfCalendarItem,
  snapDurationMinutes,
  vietnamHolidaysForDays,
  type TimeboxConflictKind,
} from './my-work-timebox.ts';

export const MEETING_TIMEBOX_WORK_START_MIN = 9 * 60; // 09:00
export const MEETING_TIMEBOX_LUNCH_START_MIN = 12 * 60; // 12:00
export const MEETING_TIMEBOX_LUNCH_END_MIN = 13 * 60 + 30; // 13:30
export const MEETING_TIMEBOX_WORK_END_MIN = 17 * 60 + 30; // 17:30
export const MEETING_TIMEBOX_MIN_BUFFER_MIN = 15;
export const MEETING_TIMEBOX_DURATION_PRESETS = [15, 30, 45, 60, 90] as const;

export type SuggestedSlotLabelKind = 'today' | 'tomorrow' | 'upcoming';

export interface SuggestedTimeboxSlot {
  day: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  labelKind: SuggestedSlotLabelKind;
}

export interface SlotConflictSummary {
  holiday: PublicHoliday | null;
  reasons: TimeboxConflictKind[];
  overlapsTodoCount: number;
}

interface BusyInterval {
  startMin: number;
  endMin: number;
}

function isIsoDay(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function ceilToSlot(minutes: number): number {
  return Math.ceil(minutes / TIMEBOX_SLOT_MINUTES) * TIMEBOX_SLOT_MINUTES;
}

function clampDuration(rawMinutes: number): number {
  const safe = Number.isFinite(rawMinutes) ? Math.round(rawMinutes) : 30;
  return Math.max(TODO_DURATION_MIN, Math.min(TODO_DURATION_MAX, snapDurationMinutes(safe)));
}

function isBlockingItem(item: MyWorkCalendarItem, excludeTodoId?: string | null): boolean {
  if (item.source === 'todo') {
    if (excludeTodoId && item.todo?.id.toLowerCase() === excludeTodoId.toLowerCase()) {
      return false;
    }
    return true;
  }
  return conflictKindOfCalendarItem(item) !== null;
}

function busyIntervalsForDay(
  items: readonly MyWorkCalendarItem[] | undefined,
  excludeTodoId?: string | null,
): BusyInterval[] {
  if (!items || items.length === 0) return [];
  const intervals: BusyInterval[] = [];
  for (const item of items) {
    if (!isBlockingItem(item, excludeTodoId)) continue;
    const startMin = Math.max(0, Math.min(24 * 60, item.startMin));
    const endMin = Math.max(startMin + TODO_DURATION_MIN, Math.min(24 * 60, item.endMin));
    intervals.push({ startMin, endMin });
  }
  return intervals;
}

function overlapsAny(startMin: number, endMin: number, busy: readonly BusyInterval[]): boolean {
  for (const interval of busy) {
    if (startMin < interval.endMin && interval.startMin < endMin) {
      return true;
    }
  }
  return false;
}

function overlapsLunch(startMin: number, endMin: number): boolean {
  return startMin < MEETING_TIMEBOX_LUNCH_END_MIN && MEETING_TIMEBOX_LUNCH_START_MIN < endMin;
}

function slotLabelKind(day: string, today: string, tomorrow: string): SuggestedSlotLabelKind {
  if (day === today) return 'today';
  if (day === tomorrow) return 'tomorrow';
  return 'upcoming';
}

export interface FindNextFreeTimeboxSlotsInput {
  startDay?: string | null | undefined;
  nowMs: number;
  timeZone: string;
  durationMinutes: number;
  calendarItemsByDay: Readonly<Record<string, readonly MyWorkCalendarItem[]>>;
  excludeTodoId?: string | null | undefined;
  preferredDay?: string | null | undefined;
  maxDays?: number | undefined;
  maxSuggestions?: number | undefined;
}

/**
 * Finds up to `maxSuggestions` (default 3) conflict-free working slots (09:00-12:00 and 13:30-17:30)
 * starting from `preferredDay` (when valid and >= today) then scanning forward up to `maxDays` (capped at 14).
 * Skips weekends, Vietnamese public holidays, lunch, and any overlapping calendar/meeting/time-off/todo items.
 */
export function findNextFreeTimeboxSlots(input: FindNextFreeTimeboxSlotsInput): SuggestedTimeboxSlot[] {
  const zone = isTimeZone(input.timeZone) ? input.timeZone : DEFAULT_TIME_ZONE;
  const today = isIsoDay(input.startDay) ? input.startDay : zonedDate(zone, input.nowMs);
  const tomorrow = addTodoLocalDays(today, 1);
  const durationMinutes = clampDuration(input.durationMinutes);
  const maxDays = Math.max(1, Math.min(14, Math.floor(input.maxDays ?? 7)));
  const maxSuggestions = Math.max(1, Math.min(6, Math.floor(input.maxSuggestions ?? 3)));

  const candidateDays: string[] = [];
  const seenDays = new Set<string>();
  const addDay = (day: string) => {
    if (!seenDays.has(day)) {
      seenDays.add(day);
      candidateDays.push(day);
    }
  };

  if (isIsoDay(input.preferredDay) && input.preferredDay >= today) {
    addDay(input.preferredDay);
  }
  for (let offset = 0; offset < maxDays; offset++) {
    addDay(addTodoLocalDays(today, offset));
  }

  const holidays = vietnamHolidaysForDays(candidateDays);
  const nowDay = zonedDate(zone, input.nowMs);
  const nowTime = localTimeHm(new Date(input.nowMs).toISOString(), zone);
  const nowMin = parseHmMinutes(nowTime) ?? 0;

  const suggestions: SuggestedTimeboxSlot[] = [];
  const seenKeys = new Set<string>();

  for (const day of candidateDays) {
    if (suggestions.length >= maxSuggestions) break;
    // Never suggest a past day if caller passed a stale startDay across midnight rollover.
    if (day < nowDay) continue;
    // Skip Saturday (6) and Sunday (7), plus Vietnamese public holidays.
    if (weekdayOf(day) >= 6) continue;
    if (holidays[day]) continue;

    const busy = busyIntervalsForDay(input.calendarItemsByDay[day], input.excludeTodoId);
    const earliestMin =
      day === nowDay
        ? Math.max(MEETING_TIMEBOX_WORK_START_MIN, ceilToSlot(nowMin + MEETING_TIMEBOX_MIN_BUFFER_MIN))
        : MEETING_TIMEBOX_WORK_START_MIN;

    for (
      let startMin = earliestMin;
      startMin + durationMinutes <= MEETING_TIMEBOX_WORK_END_MIN;
      startMin += TIMEBOX_SLOT_MINUTES
    ) {
      if (suggestions.length >= maxSuggestions) break;
      const endMin = startMin + durationMinutes;
      if (startMin < TIMEBOX_START_MIN || endMin > TIMEBOX_END_MIN) continue;
      if (overlapsLunch(startMin, endMin)) continue;
      if (overlapsAny(startMin, endMin, busy)) continue;

      const startTime = formatMinutesHm(startMin);
      const key = `${day}T${startTime}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      suggestions.push({
        day,
        startTime,
        endTime: formatMinutesHm(endMin),
        durationMinutes,
        labelKind: slotLabelKind(day, today, tomorrow),
      });
    }
  }

  return suggestions;
}

export interface DescribeSlotConflictsInput {
  day: string;
  startTime: string;
  durationMinutes: number;
  calendarItemsByDay: Readonly<Record<string, readonly MyWorkCalendarItem[]>>;
  excludeTodoId?: string | null | undefined;
}

/**
 * Reports Vietnamese public holiday and overlapping calendar/meeting/booking/time-off/todo conflicts
 * for a manually chosen timebox slot so the user sees warnings before confirming.
 */
export function describeSlotConflicts(input: DescribeSlotConflictsInput): SlotConflictSummary {
  if (!isIsoDay(input.day)) {
    return { holiday: null, reasons: [], overlapsTodoCount: 0 };
  }
  const holiday = vietnamHolidaysForDays([input.day])[input.day] ?? null;
  const startMin = parseHmMinutes(input.startTime);
  if (startMin === null) {
    return { holiday, reasons: [], overlapsTodoCount: 0 };
  }
  const durationMinutes = clampDuration(input.durationMinutes);
  const endMin = Math.min(24 * 60, startMin + durationMinutes);

  const items = input.calendarItemsByDay[input.day] ?? [];
  const reasonsSet = new Set<TimeboxConflictKind>();
  let overlapsTodoCount = 0;

  for (const item of items) {
    const itemStart = Math.max(0, Math.min(24 * 60, item.startMin));
    const itemEnd = Math.max(itemStart + TODO_DURATION_MIN, Math.min(24 * 60, item.endMin));
    if (!(startMin < itemEnd && itemStart < endMin)) continue;

    if (item.source === 'todo') {
      if (input.excludeTodoId && item.todo?.id.toLowerCase() === input.excludeTodoId.toLowerCase()) {
        continue;
      }
      overlapsTodoCount += 1;
      continue;
    }

    const reason = conflictKindOfCalendarItem(item);
    if (reason !== null) {
      reasonsSet.add(reason);
    }
  }

  return {
    holiday,
    reasons: [...reasonsSet],
    overlapsTodoCount,
  };
}
