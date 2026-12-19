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

const DAY_MINUTES = 24 * 60;
// Clock bounds well inside the Date range (8.64e15 ms), so adding scan days to the current day never throws.
const MIN_NOW_MS = Date.UTC(1970, 0, 1);
const MAX_NOW_MS = Date.UTC(2200, 0, 1);
/** How far ahead (in days from the effective today) a caller's preferredDay may lie. */
const PREFERRED_DAY_HORIZON_DAYS = 366;

/** A strict `YYYY-MM-DD` Gregorian date: `2026-02-30` or `2026-00-10` is not a day. */
function isIsoDay(value: string | null | undefined): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  // Date.UTC maps years 0-99 to 1900-1999, so set the full year explicitly before the round-trip.
  date.setUTCFullYear(year);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isValidEpochMs(value: number): boolean {
  return Number.isFinite(value) && value >= MIN_NOW_MS && value <= MAX_NOW_MS;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function normalizeTodoId(id: string | null | undefined): string | null {
  if (typeof id !== 'string') return null;
  const trimmed = id.trim().toLowerCase();
  return trimmed === '' ? null : trimmed;
}

function isExcludedTodo(item: MyWorkCalendarItem, excludeId: string | null): boolean {
  if (excludeId === null) return false;
  const id = item.todo?.id;
  return typeof id === 'string' && id.trim().toLowerCase() === excludeId;
}

/** Own-property, array-only read of a day's calendar items, so `constructor` or `__proto__` keys never leak. */
function itemsForDay(
  byDay: Readonly<Record<string, readonly MyWorkCalendarItem[]>> | null | undefined,
  day: string,
): readonly MyWorkCalendarItem[] {
  if (!byDay || typeof byDay !== 'object' || !Object.hasOwn(byDay, day)) return [];
  const items = byDay[day];
  return Array.isArray(items) ? items : [];
}

/** Clamps an item's minutes into the day; null when either bound is not a finite number. */
function clampItemInterval(item: MyWorkCalendarItem): BusyInterval | null {
  if (!Number.isFinite(item.startMin) || !Number.isFinite(item.endMin)) return null;
  const startMin = Math.max(0, Math.min(DAY_MINUTES, item.startMin));
  const endMin = Math.min(DAY_MINUTES, Math.max(startMin + TODO_DURATION_MIN, Math.min(DAY_MINUTES, item.endMin)));
  return { startMin, endMin };
}

function ceilToSlot(minutes: number): number {
  return Math.ceil(minutes / TIMEBOX_SLOT_MINUTES) * TIMEBOX_SLOT_MINUTES;
}

function clampDuration(rawMinutes: number): number {
  const safe = Number.isFinite(rawMinutes) ? Math.round(rawMinutes) : 30;
  return Math.max(TODO_DURATION_MIN, Math.min(TODO_DURATION_MAX, snapDurationMinutes(safe)));
}

function isBlockingItem(item: MyWorkCalendarItem, excludeTodoId: string | null): boolean {
  if (item.source === 'todo') {
    return !isExcludedTodo(item, excludeTodoId);
  }
  return conflictKindOfCalendarItem(item) !== null;
}

function busyIntervalsForDay(
  items: readonly MyWorkCalendarItem[],
  excludeTodoId: string | null,
): BusyInterval[] {
  const intervals: BusyInterval[] = [];
  for (const item of items) {
    if (!item || !isBlockingItem(item, excludeTodoId)) continue;
    const interval = clampItemInterval(item);
    if (interval) intervals.push(interval);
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
 * starting from `preferredDay` (when valid, >= today and within a year) then scanning forward up to `maxDays`
 * (capped at 14). Skips weekends, Vietnamese public holidays, lunch, and any overlapping calendar/meeting/
 * time-off/todo items. A `startDay` older than the zone's current day (a stale screen across midnight) is
 * anchored to the current day, so today's slots are labelled `today`; one beyond a year ahead is ignored.
 */
export function findNextFreeTimeboxSlots(input: FindNextFreeTimeboxSlotsInput): SuggestedTimeboxSlot[] {
  const zone = isTimeZone(input.timeZone) ? input.timeZone : DEFAULT_TIME_ZONE;
  const nowMs = isValidEpochMs(input.nowMs) ? input.nowMs : Date.now();
  const nowDay = zonedDate(zone, nowMs);
  const startDay =
    isIsoDay(input.startDay) && input.startDay <= addTodoLocalDays(nowDay, PREFERRED_DAY_HORIZON_DAYS)
      ? input.startDay
      : nowDay;
  const today = startDay < nowDay ? nowDay : startDay;
  const tomorrow = addTodoLocalDays(today, 1);
  const durationMinutes = clampDuration(input.durationMinutes);
  const maxDays = Math.max(1, Math.min(14, Math.floor(finiteOr(input.maxDays, 7))));
  const maxSuggestions = Math.max(1, Math.min(6, Math.floor(finiteOr(input.maxSuggestions, 3))));
  const excludeTodoId = normalizeTodoId(input.excludeTodoId);
  const preferredHorizon = addTodoLocalDays(today, PREFERRED_DAY_HORIZON_DAYS);

  const candidateDays: string[] = [];
  const seenDays = new Set<string>();
  const addDay = (day: string) => {
    if (!seenDays.has(day)) {
      seenDays.add(day);
      candidateDays.push(day);
    }
  };

  if (isIsoDay(input.preferredDay) && input.preferredDay >= today && input.preferredDay <= preferredHorizon) {
    addDay(input.preferredDay);
  }
  for (let offset = 0; offset < maxDays; offset++) {
    addDay(addTodoLocalDays(today, offset));
  }

  const holidays = vietnamHolidaysForDays(candidateDays);
  const nowTime = localTimeHm(new Date(nowMs).toISOString(), zone);
  const nowMin = parseHmMinutes(nowTime) ?? 0;

  const suggestions: SuggestedTimeboxSlot[] = [];
  const seenKeys = new Set<string>();

  for (const day of candidateDays) {
    if (suggestions.length >= maxSuggestions) break;
    // Never suggest a past day if caller passed a stale startDay across midnight rollover.
    if (day < nowDay) continue;
    // Skip Saturday (6) and Sunday (7), plus Vietnamese public holidays.
    if (weekdayOf(day) >= 6) continue;
    if (Object.hasOwn(holidays, day)) continue;

    const busy = busyIntervalsForDay(itemsForDay(input.calendarItemsByDay, day), excludeTodoId);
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
  const holidays = vietnamHolidaysForDays([input.day]);
  const holiday = Object.hasOwn(holidays, input.day) ? (holidays[input.day] ?? null) : null;
  const startMin = parseHmMinutes(input.startTime);
  if (startMin === null) {
    return { holiday, reasons: [], overlapsTodoCount: 0 };
  }
  const durationMinutes = clampDuration(input.durationMinutes);
  const endMin = Math.min(DAY_MINUTES, startMin + durationMinutes);
  const excludeTodoId = normalizeTodoId(input.excludeTodoId);

  const items = itemsForDay(input.calendarItemsByDay, input.day);
  const reasonsSet = new Set<TimeboxConflictKind>();
  let overlapsTodoCount = 0;

  for (const item of items) {
    if (!item) continue;
    const interval = clampItemInterval(item);
    if (!interval || !(startMin < interval.endMin && interval.startMin < endMin)) continue;

    if (item.source === 'todo') {
      if (isExcludedTodo(item, excludeTodoId)) {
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
