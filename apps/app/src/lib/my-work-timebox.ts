// SPDX-License-Identifier: AGPL-3.0-only
// Pure geometry, side-by-side overlap lane placement, conflict detection, planned-hours aggregation,
// resize snapping, and Vietnamese public holiday lookup for My Work Hourly Timebox Calendar (#8566, Epic #8564).
import {
  DEFAULT_TIME_ZONE,
  TODO_DURATION_MAX,
  TODO_DURATION_MIN,
  isTimeZone,
  vietnamHolidays,
  zonedDate,
  type PublicHoliday,
} from '@ludy/kernel-contract';
import {
  formatMinutesHm,
  localTimeHm,
  parseHmMinutes,
  type MyWorkCalendarItem,
} from './my-work.ts';

export const TIMEBOX_START_HOUR = 7;
export const TIMEBOX_END_HOUR = 21;
export const TIMEBOX_START_MIN = TIMEBOX_START_HOUR * 60; // 07:00 = 420
export const TIMEBOX_END_MIN = TIMEBOX_END_HOUR * 60; // 21:00 = 1260
export const TIMEBOX_TOTAL_MIN = TIMEBOX_END_MIN - TIMEBOX_START_MIN; // 840 (14 hours)
export const TIMEBOX_SLOT_MINUTES = 30;
export const TIMEBOX_RESIZE_STEP_MINUTES = 15;
export const TIMEBOX_DEFAULT_DURATION_MINUTES = 30;
export const TIMEBOX_DURATION_PILLS = [15, 30, 45, 60, 90, 120] as const;
export const TIMEBOX_TRAY_QUICK_DURATIONS = [30, 60] as const;
export const TIMEBOX_DRAG_MIME = 'application/x-ludy-timebox';

export type MyWorkCalendarLayout = 'timegrid' | 'agenda';

export interface TimeboxSlot {
  time: string;
  minutes: number;
  isHour: boolean;
}

/** 30-minute timebox slots covering 07:00 through 20:30 (28 slots). */
export const TIMEBOX_SLOTS: readonly TimeboxSlot[] = Array.from(
  { length: TIMEBOX_TOTAL_MIN / TIMEBOX_SLOT_MINUTES },
  (_, index) => {
    const minutes = TIMEBOX_START_MIN + index * TIMEBOX_SLOT_MINUTES;
    return {
      time: formatMinutesHm(minutes),
      minutes,
      isHour: minutes % 60 === 0,
    };
  },
);

/** Whole hour labels from 07:00 to 20:00 for the left time gutter. */
export const TIMEBOX_HOURS: readonly { hour: number; label: string }[] = Array.from(
  { length: TIMEBOX_END_HOUR - TIMEBOX_START_HOUR },
  (_, index) => {
    const hour = TIMEBOX_START_HOUR + index;
    return {
      hour,
      label: formatMinutesHm(hour * 60),
    };
  },
);

export interface TimeboxPositionedBlock {
  item: MyWorkCalendarItem;
  topPct: number;
  heightPct: number;
  leftPct: number;
  widthPct: number;
  column: number;
  columnCount: number;
  clampedTop: boolean;
  clampedBottom: boolean;
}

export interface DayTimeboxLayout {
  blocks: TimeboxPositionedBlock[];
  overflow: MyWorkCalendarItem[];
}

export type TimeboxConflictKind = 'meeting' | 'booking' | 'time_off' | 'busy';

export interface TimeboxConflictInfo {
  conflictingIds: string[];
  reasons: TimeboxConflictKind[];
}

export interface PlannedMinutesSummary {
  totalMinutes: number;
  todoCount: number;
  hours: number;
  remainingMinutes: number;
}

export interface CurrentTimeIndicator {
  day: string;
  time: string;
  topPct: number;
}

export type TimeboxDragPayload =
  | {
      kind: 'todo';
      todoId: string;
      revision: number;
      durationMinutes: number;
    }
  | {
      kind: 'team_task';
      taskId: string;
      title: string;
      durationMinutes: number;
    };

/**
 * Lays out a single day's calendar items onto the 07:00-21:00 timegrid with side-by-side lanes
 * for overlapping items. Items strictly outside 07:00-21:00 are returned in `overflow` so nothing is lost.
 */
export function layoutDayTimeboxBlocks(items: readonly MyWorkCalendarItem[]): DayTimeboxLayout {
  const overflow: MyWorkCalendarItem[] = [];
  interface GridCandidate {
    item: MyWorkCalendarItem;
    clampedStart: number;
    clampedEnd: number;
    clampedTop: boolean;
    clampedBottom: boolean;
  }
  const candidates: GridCandidate[] = [];

  for (const item of items) {
    const start = Math.max(0, Math.min(24 * 60, item.startMin));
    const end = Math.max(start + TODO_DURATION_MIN, Math.min(24 * 60, item.endMin));
    if (end <= TIMEBOX_START_MIN || start >= TIMEBOX_END_MIN) {
      overflow.push(item);
      continue;
    }
    const clampedStart = Math.max(TIMEBOX_START_MIN, start);
    const rawClampedEnd = Math.min(TIMEBOX_END_MIN, end);
    const clampedEnd = Math.min(TIMEBOX_END_MIN, Math.max(clampedStart + TODO_DURATION_MIN, rawClampedEnd));
    if (clampedEnd - clampedStart < TODO_DURATION_MIN) {
      overflow.push(item);
      continue;
    }
    candidates.push({
      item,
      clampedStart,
      clampedEnd,
      clampedTop: start < TIMEBOX_START_MIN,
      clampedBottom: end > TIMEBOX_END_MIN,
    });
  }

  candidates.sort(
    (a, b) =>
      a.clampedStart - b.clampedStart
      || b.clampedEnd - a.clampedEnd
      || a.item.id.localeCompare(b.item.id),
  );

  // Partition into connected overlap clusters so non-overlapping groups stay full-width.
  const clusters: GridCandidate[][] = [];
  let currentCluster: GridCandidate[] = [];
  let clusterMaxEnd = -1;

  for (const candidate of candidates) {
    if (currentCluster.length === 0) {
      currentCluster = [candidate];
      clusterMaxEnd = candidate.clampedEnd;
      continue;
    }
    if (candidate.clampedStart < clusterMaxEnd) {
      currentCluster.push(candidate);
      if (candidate.clampedEnd > clusterMaxEnd) {
        clusterMaxEnd = candidate.clampedEnd;
      }
    } else {
      clusters.push(currentCluster);
      currentCluster = [candidate];
      clusterMaxEnd = candidate.clampedEnd;
    }
  }
  if (currentCluster.length > 0) {
    clusters.push(currentCluster);
  }

  const blocks: TimeboxPositionedBlock[] = [];
  for (const cluster of clusters) {
    const laneEnds: number[] = [];
    const assigned: Array<{ candidate: GridCandidate; column: number }> = [];

    for (const candidate of cluster) {
      let laneIndex = laneEnds.findIndex((endMin) => endMin <= candidate.clampedStart);
      if (laneIndex < 0) {
        laneIndex = laneEnds.length;
        laneEnds.push(candidate.clampedEnd);
      } else {
        laneEnds[laneIndex] = candidate.clampedEnd;
      }
      assigned.push({ candidate, column: laneIndex });
    }

    const columnCount = Math.max(1, laneEnds.length);
    for (const { candidate, column } of assigned) {
      const topPct = ((candidate.clampedStart - TIMEBOX_START_MIN) / TIMEBOX_TOTAL_MIN) * 100;
      const heightPct = ((candidate.clampedEnd - candidate.clampedStart) / TIMEBOX_TOTAL_MIN) * 100;
      blocks.push({
        item: candidate.item,
        topPct,
        heightPct,
        leftPct: (column / columnCount) * 100,
        widthPct: (1 / columnCount) * 100,
        column,
        columnCount,
        clampedTop: candidate.clampedTop,
        clampedBottom: candidate.clampedBottom,
      });
    }
  }

  overflow.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin || a.id.localeCompare(b.id));
  return { blocks, overflow };
}

/** Classifies whether a calendar item blocks personal timebox time and returns its conflict reason. */
export function conflictKindOfCalendarItem(item: MyWorkCalendarItem): TimeboxConflictKind | null {
  if (item.source === 'meeting') return 'meeting';
  if (item.source !== 'calendar') return null;
  if (item.kind === 'todo') return null;
  if (item.kind === 'booking') return 'booking';
  if (item.kind === 'time_off') return 'time_off';
  return 'busy';
}

/**
 * Flags personal to-do timeblocks that overlap any Meeting, Booking, Time Off, or External/Manual Busy event
 * on the same day. Back-to-back intervals (end === start) do not conflict.
 */
export function detectTimeboxConflicts(items: readonly MyWorkCalendarItem[]): Record<string, TimeboxConflictInfo> {
  const blockers: Array<{ item: MyWorkCalendarItem; reason: TimeboxConflictKind }> = [];
  const todos: MyWorkCalendarItem[] = [];

  for (const item of items) {
    if (item.source === 'todo') {
      todos.push(item);
      continue;
    }
    const reason = conflictKindOfCalendarItem(item);
    if (reason !== null) {
      blockers.push({ item, reason });
    }
  }

  const conflicts: Record<string, TimeboxConflictInfo> = {};
  if (todos.length === 0 || blockers.length === 0) return conflicts;

  for (const todoItem of todos) {
    const conflictingIds: string[] = [];
    const reasonsSet = new Set<TimeboxConflictKind>();
    for (const blocker of blockers) {
      if (blocker.item.day !== todoItem.day) continue;
      if (todoItem.startMin < blocker.item.endMin && blocker.item.startMin < todoItem.endMin) {
        conflictingIds.push(blocker.item.id);
        reasonsSet.add(blocker.reason);
      }
    }
    if (conflictingIds.length > 0) {
      conflicts[todoItem.id] = {
        conflictingIds,
        reasons: [...reasonsSet],
      };
    }
  }
  return conflicts;
}

/** Aggregates total planned minutes across personal to-do timeblocks for a day. */
export function sumPlannedMinutes(items: readonly MyWorkCalendarItem[]): PlannedMinutesSummary {
  let totalMinutes = 0;
  let todoCount = 0;
  for (const item of items) {
    if (item.source !== 'todo') continue;
    const mins = Number.isFinite(item.durationMinutes) ? Math.max(0, Math.round(item.durationMinutes)) : 0;
    totalMinutes += mins;
    todoCount += 1;
  }
  return {
    totalMinutes,
    todoCount,
    hours: Math.floor(totalMinutes / 60),
    remainingMinutes: totalMinutes % 60,
  };
}

/** Looks up Vietnamese public holidays across all calendar days (including year boundaries). */
export function vietnamHolidaysForDays(days: readonly string[]): Record<string, PublicHoliday> {
  const years = new Set<number>();
  for (const day of days) {
    const year = Number(day.slice(0, 4));
    if (Number.isInteger(year) && year >= 1970 && year <= 2200) {
      years.add(year);
    }
  }
  const byDate = new Map<string, PublicHoliday>();
  for (const year of years) {
    for (const holiday of vietnamHolidays(year)) {
      byDate.set(holiday.date, holiday);
    }
  }
  const result: Record<string, PublicHoliday> = {};
  for (const day of days) {
    const match = byDate.get(day);
    if (match) {
      result[day] = match;
    }
  }
  return result;
}

/** Returns the Vietnamese public holiday for a single `YYYY-MM-DD` date, or null. */
export function getVietnamHolidayForDay(day: string): PublicHoliday | null {
  return vietnamHolidaysForDays([day])[day] ?? null;
}

/** Computes the current-time horizontal indicator position within 07:00-21:00 in `timeZone`, or null when outside. */
export function currentTimeIndicatorPosition(nowMs: number, timeZone: string): CurrentTimeIndicator | null {
  if (!Number.isFinite(nowMs)) return null;
  const zone = isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const day = zonedDate(zone, nowMs);
  const time = localTimeHm(new Date(nowMs).toISOString(), zone);
  const minutes = parseHmMinutes(time);
  if (minutes === null || minutes < TIMEBOX_START_MIN || minutes >= TIMEBOX_END_MIN) {
    return null;
  }
  return {
    day,
    time,
    topPct: ((minutes - TIMEBOX_START_MIN) / TIMEBOX_TOTAL_MIN) * 100,
  };
}

/** Snaps a duration in minutes to 15-minute increments clamped to contract bounds and same-day end. */
export function snapDurationMinutes(rawMinutes: number, startMin?: number): number {
  const safeRaw = Number.isFinite(rawMinutes) ? rawMinutes : TIMEBOX_DEFAULT_DURATION_MINUTES;
  const snapped = Math.round(safeRaw / TIMEBOX_RESIZE_STEP_MINUTES) * TIMEBOX_RESIZE_STEP_MINUTES;
  let maxAllowed = TODO_DURATION_MAX;
  if (startMin !== undefined && Number.isFinite(startMin)) {
    const remainingDay = Math.max(TODO_DURATION_MIN, 24 * 60 - Math.max(0, startMin));
    const flooredDay = Math.floor(remainingDay / TIMEBOX_RESIZE_STEP_MINUTES) * TIMEBOX_RESIZE_STEP_MINUTES;
    maxAllowed = Math.max(TODO_DURATION_MIN, Math.min(TODO_DURATION_MAX, flooredDay));
  }
  return Math.max(TODO_DURATION_MIN, Math.min(maxAllowed, snapped));
}

/** Computes a new snapped duration from a vertical drag delta on a timeblock bottom handle. */
export function durationFromResizeDeltaPx(
  initialDurationMinutes: number,
  deltaPx: number,
  hourHeightPx: number,
  startMin?: number,
): number {
  if (!Number.isFinite(hourHeightPx) || hourHeightPx <= 0) {
    return snapDurationMinutes(initialDurationMinutes, startMin);
  }
  const deltaMinutes = (deltaPx / hourHeightPx) * 60;
  return snapDurationMinutes(initialDurationMinutes + deltaMinutes, startMin);
}

/** Serializes a drag-and-drop payload for My Work timebox calendar cards. */
export function serializeTimeboxDragPayload(payload: TimeboxDragPayload): string {
  return JSON.stringify(payload);
}

/** Safely parses a drag-and-drop payload from DataTransfer, returning null on invalid input. */
export function parseTimeboxDragPayload(raw: string | null | undefined): TimeboxDragPayload | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const rec = parsed as Record<string, unknown>;
    if (
      rec.kind === 'todo'
      && typeof rec.todoId === 'string'
      && rec.todoId.length > 0
      && typeof rec.revision === 'number'
      && Number.isInteger(rec.revision)
      && rec.revision > 0
    ) {
      const duration = typeof rec.durationMinutes === 'number'
        ? snapDurationMinutes(rec.durationMinutes)
        : TIMEBOX_DEFAULT_DURATION_MINUTES;
      return {
        kind: 'todo',
        todoId: rec.todoId,
        revision: rec.revision,
        durationMinutes: duration,
      };
    }
    if (
      rec.kind === 'team_task'
      && typeof rec.taskId === 'string'
      && rec.taskId.length > 0
      && typeof rec.title === 'string'
      && rec.title.trim().length > 0
    ) {
      const duration = typeof rec.durationMinutes === 'number'
        ? snapDurationMinutes(rec.durationMinutes)
        : TIMEBOX_DEFAULT_DURATION_MINUTES;
      return {
        kind: 'team_task',
        taskId: rec.taskId,
        title: rec.title.trim(),
        durationMinutes: duration,
      };
    }
    return null;
  } catch {
    return null;
  }
}
