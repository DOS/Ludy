// SPDX-License-Identifier: AGPL-3.0-only
// Pure geometry, side-by-side overlap lane placement, conflict detection, planned-hours aggregation,
// resize snapping, and Vietnamese public holiday lookup for My Work Hourly Timebox Calendar (#8566, Epic #8564).
import {
  DEFAULT_TIME_ZONE,
  DEFAULT_WORKING_HOURS,
  TODO_DURATION_MAX,
  TODO_DURATION_MIN,
  addTodoLocalDays,
  isTimeZone,
  vietnamHolidays,
  weekdayOf,
  zonedDate,
  zonedInstant,
  type PublicHoliday,
  type WorkingHours,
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

/** WCAG 2.2 AA (SC 2.5.8) minimum target dimension in CSS pixels. */
export const TIMEBOX_MIN_UNOBSCURED_TARGET_PX = 24;

/**
 * Minimum visual height (in grid minutes) of an interactive positioned block card
 * (todo, team task, or meeting when writable) so its action buttons and 24px resize
 * slider remain unclipped on a 44px-per-30-min grid (60 min = 88px).
 */
export const TIMEBOX_INTERACTIVE_CARD_MIN_VISUAL_MINUTES = 60;

export interface BoxRect {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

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

export type DayCapacityStatus = 'off_day' | 'free' | 'balanced' | 'tight' | 'overloaded';

export interface MinuteInterval {
  start: number;
  end: number;
}

export interface DayCapacityMetrics {
  day: string;
  workingMinutes: number;
  busyMinutes: number;
  plannedTodoMinutes: number;
  totalLoadMinutes: number;
  freeFocusMinutes: number;
  utilizationPct: number;
  status: DayCapacityStatus;
  holidayName: string | null;
  isOffDay: boolean;
}

export interface WeeklyCapacitySummary {
  totalWorkingMinutes: number;
  totalBusyMinutes: number;
  totalPlannedTodoMinutes: number;
  totalLoadMinutes: number;
  totalFreeFocusMinutes: number;
  utilizationPct: number;
  overloadedDays: string[];
  tightDays: string[];
}

export interface SmartFreeSlotResult {
  day: string;
  startTime: string;
  endTime: string;
  startMin: number;
  endMin: number;
  durationMinutes: number;
}

export const DAY_CAPACITY_TIGHT_PCT = 85;
export const DAY_CAPACITY_BALANCED_PCT = 40;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function mergeMinuteIntervals(intervals: readonly MinuteInterval[]): MinuteInterval[] {
  const valid = intervals
    .map((iv) => ({
      start: Math.max(0, Math.min(24 * 60, Math.round(iv.start))),
      end: Math.max(0, Math.min(24 * 60, Math.round(iv.end))),
    }))
    .filter((iv) => iv.end > iv.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: MinuteInterval[] = [];
  for (const iv of valid) {
    const prev = merged[merged.length - 1];
    if (!prev || iv.start > prev.end) {
      merged.push({ start: iv.start, end: iv.end });
    } else if (iv.end > prev.end) {
      prev.end = iv.end;
    }
  }
  return merged;
}

function sumMinuteIntervals(intervals: readonly MinuteInterval[]): number {
  let total = 0;
  for (const iv of intervals) {
    total += Math.max(0, iv.end - iv.start);
  }
  return total;
}

function overlapMinuteIntervals(
  first: readonly MinuteInterval[],
  second: readonly MinuteInterval[],
): number {
  let total = 0;
  let i = 0;
  let j = 0;
  while (i < first.length && j < second.length) {
    const a = first[i]!;
    const b = second[j]!;
    const start = Math.max(a.start, b.start);
    const end = Math.min(a.end, b.end);
    if (end > start) total += end - start;
    if (a.end < b.end) i += 1;
    else j += 1;
  }
  return total;
}

function subtractMinuteIntervals(
  windows: readonly MinuteInterval[],
  occupied: readonly MinuteInterval[],
): MinuteInterval[] {
  const free: MinuteInterval[] = [];
  for (const win of windows) {
    let cursor = win.start;
    for (const block of occupied) {
      if (block.end <= cursor) continue;
      if (block.start >= win.end) break;
      if (block.start > cursor) {
        free.push({ start: cursor, end: block.start });
      }
      if (block.end > cursor) {
        cursor = Math.min(win.end, block.end);
      }
      if (cursor >= win.end) break;
    }
    if (cursor < win.end) {
      free.push({ start: cursor, end: win.end });
    }
  }
  return free;
}

const MINUTE_MS = 60_000;

/**
 * Resolves normalized working-hour minute windows for a local `YYYY-MM-DD` day in `timeZone`
 * (empty on VN holidays/off days). When `workingHours.timeZone` differs from `timeZone`, converts
 * windows via UTC instants into `timeZone`'s local day bounds.
 */
export function workingWindowsForDay(
  day: string,
  workingHours: WorkingHours | null | undefined,
  holiday?: PublicHoliday | null | undefined,
  timeZone?: string | null | undefined,
): MinuteInterval[] {
  if (!ISO_DATE_RE.test(day)) return [];
  if (holiday) return [];
  const effectiveHours = workingHours ?? DEFAULT_WORKING_HOURS;
  const viewerZone = timeZone && isTimeZone(timeZone) ? timeZone : effectiveHours.timeZone;

  if (
    workingHours
    && isTimeZone(workingHours.timeZone)
    && workingHours.timeZone !== viewerZone
  ) {
    const dayStartMs = zonedInstant(viewerZone, day, 0);
    const dayEndMs = zonedInstant(viewerZone, addTodoLocalDays(day, 1), 0);
    if (dayEndMs <= dayStartMs) return [];
    const zoneStartDate = zonedDate(workingHours.timeZone, dayStartMs);
    const zoneEndDate = zonedDate(workingHours.timeZone, dayEndMs - 1);
    const candidateDates = zoneStartDate === zoneEndDate ? [zoneStartDate] : [zoneStartDate, zoneEndDate];
    const converted: MinuteInterval[] = [];
    for (const d of candidateDates) {
      const wd = weekdayOf(d);
      for (const w of workingHours.windows) {
        if (w.weekday !== wd) continue;
        if (!Number.isFinite(w.start) || !Number.isFinite(w.end) || w.end <= w.start) continue;
        const startMs = Math.max(dayStartMs, zonedInstant(workingHours.timeZone, d, w.start));
        const endMs = Math.min(dayEndMs, zonedInstant(workingHours.timeZone, d, w.end));
        if (endMs > startMs) {
          const startMin = Math.max(0, Math.min(24 * 60, Math.round((startMs - dayStartMs) / MINUTE_MS)));
          const endMin = Math.max(0, Math.min(24 * 60, Math.round((endMs - dayStartMs) / MINUTE_MS)));
          if (endMin > startMin) converted.push({ start: startMin, end: endMin });
        }
      }
    }
    return mergeMinuteIntervals(converted);
  }

  const weekday = weekdayOf(day);
  const raw: MinuteInterval[] = [];
  for (const w of effectiveHours.windows) {
    if (w.weekday !== weekday) continue;
    if (!Number.isFinite(w.start) || !Number.isFinite(w.end) || w.end <= w.start) continue;
    raw.push({ start: w.start, end: w.end });
  }
  return mergeMinuteIntervals(raw);
}

/**
 * Returns true when `[startMin, endMin)` lies completely inside the member's working hours on `day`,
 * and false for before/after-hours, lunch gaps, weekends, and Vietnamese public holidays.
 */
export function isSlotWithinWorkingHours(
  day: string,
  startMin: number,
  endMin: number,
  workingHours: WorkingHours | null | undefined,
  holidaysByDay?: Readonly<Record<string, PublicHoliday | undefined>> | null,
  timeZone?: string | null | undefined,
): boolean {
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin) return false;
  const holiday = holidaysByDay?.[day] ?? null;
  const windows = workingWindowsForDay(day, workingHours, holiday, timeZone);
  return windows.some((w) => w.start <= startMin && endMin <= w.end);
}

/**
 * Computes daily capacity metrics for `day`:
 * - `workingMinutes`: total working-hour minutes (0 on weekends and VN holidays)
 * - `busyMinutes`: meetings, bookings, time_off, and external/manual busy clipped to working hours
 * - `plannedTodoMinutes`: gross planned minutes across personal to-do timeblocks
 * - `freeFocusMinutes`: remaining focus minutes (`max(0, workingMinutes - busyMinutes - plannedTodoMinutes)`)
 * - `status`: `'off_day'` | `'free'` (<40%) | `'balanced'` (40..84%) | `'tight'` (85..100%) | `'overloaded'` (>100%)
 */
export function computeDayCapacityMetrics(
  day: string,
  items: readonly MyWorkCalendarItem[],
  workingHours: WorkingHours | null | undefined,
  holiday?: PublicHoliday | null | undefined,
  timeZone?: string | null | undefined,
): DayCapacityMetrics {
  const dayItems = items.filter((item) => item.day === day);
  const workWindows = workingWindowsForDay(day, workingHours, holiday ?? null, timeZone);
  const workingMinutes = sumMinuteIntervals(workWindows);

  let plannedTodoMinutes = 0;
  const busyIntervals: MinuteInterval[] = [];
  for (const item of dayItems) {
    if (item.source === 'todo') {
      const mins = Number.isFinite(item.durationMinutes) ? Math.max(0, Math.round(item.durationMinutes)) : 0;
      plannedTodoMinutes += mins;
      continue;
    }
    if (conflictKindOfCalendarItem(item) !== null && Number.isFinite(item.startMin) && Number.isFinite(item.endMin) && item.endMin > item.startMin) {
      busyIntervals.push({ start: item.startMin, end: item.endMin });
    }
  }

  const mergedBusy = workWindows.length > 0 ? mergeMinuteIntervals(busyIntervals) : [];
  const busyMinutes = workWindows.length > 0 ? overlapMinuteIntervals(workWindows, mergedBusy) : 0;
  const totalLoadMinutes = busyMinutes + plannedTodoMinutes;

  if (workingMinutes <= 0) {
    return {
      day,
      workingMinutes: 0,
      busyMinutes: 0,
      plannedTodoMinutes,
      totalLoadMinutes: plannedTodoMinutes,
      freeFocusMinutes: 0,
      utilizationPct: 0,
      status: 'off_day',
      holidayName: holiday?.name ?? null,
      isOffDay: true,
    };
  }

  const freeFocusMinutes = Math.max(0, workingMinutes - totalLoadMinutes);
  const overloaded = totalLoadMinutes > workingMinutes;
  const rawPct = (totalLoadMinutes / workingMinutes) * 100;
  const roundedPct = Math.round(rawPct);
  const utilizationPct = overloaded ? Math.max(101, roundedPct) : Math.min(100, roundedPct);
  const status: DayCapacityStatus = overloaded
    ? 'overloaded'
    : utilizationPct >= DAY_CAPACITY_TIGHT_PCT
      ? 'tight'
      : utilizationPct >= DAY_CAPACITY_BALANCED_PCT
        ? 'balanced'
        : 'free';

  return {
    day,
    workingMinutes,
    busyMinutes,
    plannedTodoMinutes,
    totalLoadMinutes,
    freeFocusMinutes,
    utilizationPct,
    status,
    holidayName: holiday?.name ?? null,
    isOffDay: false,
  };
}

/** Aggregates weekly capacity totals and lists overloaded/tight days in chronological order. */
export function computeWeeklyCapacitySummary(
  days: readonly string[],
  metricsByDay: Readonly<Record<string, DayCapacityMetrics | undefined>>,
): WeeklyCapacitySummary {
  let totalWorkingMinutes = 0;
  let totalBusyMinutes = 0;
  let totalPlannedTodoMinutes = 0;
  let totalFreeFocusMinutes = 0;
  const overloadedDays: string[] = [];
  const tightDays: string[] = [];

  for (const day of days) {
    const m = metricsByDay[day];
    if (!m) continue;
    totalWorkingMinutes += m.workingMinutes;
    totalBusyMinutes += m.busyMinutes;
    totalPlannedTodoMinutes += m.plannedTodoMinutes;
    totalFreeFocusMinutes += m.freeFocusMinutes;
    if (m.status === 'overloaded') overloadedDays.push(day);
    else if (m.status === 'tight') tightDays.push(day);
  }

  const totalLoadMinutes = totalBusyMinutes + totalPlannedTodoMinutes;
  const overloaded = totalWorkingMinutes > 0 && totalLoadMinutes > totalWorkingMinutes;
  const utilizationPct =
    totalWorkingMinutes > 0
      ? overloaded
        ? Math.max(101, Math.round((totalLoadMinutes / totalWorkingMinutes) * 100))
        : Math.min(100, Math.round((totalLoadMinutes / totalWorkingMinutes) * 100))
      : 0;

  return {
    totalWorkingMinutes,
    totalBusyMinutes,
    totalPlannedTodoMinutes,
    totalLoadMinutes,
    totalFreeFocusMinutes,
    utilizationPct,
    overloadedDays,
    tightDays,
  };
}

/** Formats minutes as a compact decimal hour string (e.g. 480 -> "8", 390 -> "6.5", 0 -> "0"). */
export function formatCapacityHoursNumber(minutes: number): string {
  const safe = Number.isFinite(minutes) ? Math.max(0, minutes) : 0;
  const rounded = Math.round((safe / 60) * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Finds the earliest conflict-free working-hour slot of `durationMinutes` across `days` on or after
 * `minStartDay` and `nowMs` (in `timeZone`). Skips VN public holidays, off days, lunch gaps,
 * meetings/bookings/time-off/external busy events, and already-scheduled personal to-dos.
 */
export function findNextFreeTimeboxSlot(
  days: readonly string[],
  itemsByDay: Readonly<Record<string, readonly MyWorkCalendarItem[] | undefined>>,
  workingHours: WorkingHours | null | undefined,
  holidaysByDay?: Readonly<Record<string, PublicHoliday | undefined>> | null,
  durationMinutes: number = TIMEBOX_DEFAULT_DURATION_MINUTES,
  minStartDay?: string | null,
  nowMs?: number | null,
  timeZone: string = DEFAULT_TIME_ZONE,
): SmartFreeSlotResult | null {
  const duration = snapDurationMinutes(durationMinutes);
  const zone = isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const hasNow = typeof nowMs === 'number' && Number.isFinite(nowMs);
  const nowDay = hasNow ? zonedDate(zone, nowMs) : null;
  const nowMin = hasNow ? (parseHmMinutes(localTimeHm(new Date(nowMs).toISOString(), zone)) ?? 0) : null;
  const minNowSlot =
    nowMin !== null
      ? Math.ceil(Math.max(0, nowMin) / TIMEBOX_RESIZE_STEP_MINUTES) * TIMEBOX_RESIZE_STEP_MINUTES
      : 0;
  const normalizedMinDay = minStartDay && ISO_DATE_RE.test(minStartDay) ? minStartDay : null;

  for (const day of days) {
    if (!ISO_DATE_RE.test(day)) continue;
    if (normalizedMinDay !== null && day < normalizedMinDay) continue;
    if (nowDay !== null && day < nowDay) continue;

    const holiday = holidaysByDay?.[day] ?? null;
    const workWindows = workingWindowsForDay(day, workingHours, holiday, zone);
    if (workWindows.length === 0) continue;

    const dayItems = (itemsByDay[day] ?? []).filter((item) => item.day === day);
    const occupiedIntervals: MinuteInterval[] = [];
    for (const item of dayItems) {
      if (item.source === 'todo' || conflictKindOfCalendarItem(item) !== null) {
        if (Number.isFinite(item.startMin) && Number.isFinite(item.endMin) && item.endMin > item.startMin) {
          occupiedIntervals.push({ start: item.startMin, end: item.endMin });
        }
      }
    }

    const freeGaps = subtractMinuteIntervals(workWindows, mergeMinuteIntervals(occupiedIntervals));
    const dayMinStart = nowDay !== null && day === nowDay ? minNowSlot : 0;

    for (const gap of freeGaps) {
      const effectiveStart = Math.max(gap.start, dayMinStart);
      const candidateStart =
        Math.ceil(effectiveStart / TIMEBOX_RESIZE_STEP_MINUTES) * TIMEBOX_RESIZE_STEP_MINUTES;
      const candidateEnd = candidateStart + duration;
      if (candidateEnd <= gap.end && candidateEnd <= 24 * 60) {
        return {
          day,
          startTime: formatMinutesHm(candidateStart),
          endTime: formatMinutesHm(candidateEnd),
          startMin: candidateStart,
          endMin: candidateEnd,
          durationMinutes: duration,
        };
      }
    }
  }

  return null;
}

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

interface AxisRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Returns true when `target` retains at least one unobscured axis-aligned rectangle of
 * at least `minSizePx x minSizePx` after subtracting all overlapping `obscurers`.
 * Mirrors Axe WCAG 2.2 `target-size` largest-unobscured-area geometry.
 */
export function hasUnobscuredTargetArea(
  target: BoxRect,
  obscurers: readonly BoxRect[],
  minSizePx: number = TIMEBOX_MIN_UNOBSCURED_TARGET_PX,
): boolean {
  if (!Number.isFinite(minSizePx) || minSizePx <= 0) return true;
  if (
    !Number.isFinite(target.width)
    || !Number.isFinite(target.height)
    || target.width < minSizePx
    || target.height < minSizePx
  ) {
    return false;
  }
  if (obscurers.length === 0) return true;

  let remaining: AxisRect[] = [
    { left: target.left, top: target.top, right: target.right, bottom: target.bottom },
  ];

  for (const obs of obscurers) {
    if (
      !Number.isFinite(obs.width)
      || !Number.isFinite(obs.height)
      || obs.width <= 0
      || obs.height <= 0
    ) {
      continue;
    }
    if (
      obs.right <= target.left
      || obs.left >= target.right
      || obs.bottom <= target.top
      || obs.top >= target.bottom
    ) {
      continue;
    }

    const next: AxisRect[] = [];
    for (const rect of remaining) {
      if (
        obs.right <= rect.left
        || obs.left >= rect.right
        || obs.bottom <= rect.top
        || obs.top >= rect.bottom
      ) {
        next.push(rect);
        continue;
      }
      if (obs.top - rect.top >= minSizePx) {
        next.push({ left: rect.left, top: rect.top, right: rect.right, bottom: obs.top });
      }
      if (rect.bottom - obs.bottom >= minSizePx) {
        next.push({ left: rect.left, top: obs.bottom, right: rect.right, bottom: rect.bottom });
      }
      if (obs.left - rect.left >= minSizePx) {
        next.push({ left: rect.left, top: rect.top, right: obs.left, bottom: rect.bottom });
      }
      if (rect.right - obs.right >= minSizePx) {
        next.push({ left: obs.right, top: rect.top, right: rect.right, bottom: rect.bottom });
      }
    }

    if (next.length === 0) return false;
    if (next.length <= 1) {
      remaining = next;
      continue;
    }

    // Prune rectangles fully contained within another candidate to keep splitting bounded.
    const pruned: AxisRect[] = [];
    for (let i = 0; i < next.length; i += 1) {
      const a = next[i]!;
      let dominated = false;
      for (let j = 0; j < next.length; j += 1) {
        if (i === j) continue;
        const b = next[j]!;
        if (b.left <= a.left && b.top <= a.top && b.right >= a.right && b.bottom >= a.bottom) {
          if (
            b.left < a.left
            || b.top < a.top
            || b.right > a.right
            || b.bottom > a.bottom
            || j < i
          ) {
            dominated = true;
            break;
          }
        }
      }
      if (!dominated) {
        pruned.push(a);
        if (pruned.length >= 64) break;
      }
    }
    remaining = pruned;
  }

  return remaining.length > 0;
}

/**
 * Computes the set of 30-minute `TIMEBOX_SLOTS` times (`"HH:MM"`) obscured by positioned
 * blocks on a day, covering direct overlap (including `:15`/`:45` partial overlaps and
 * multi-lane clusters) plus the minimum rendered height of short interactive cards so
 * underlying slot buttons are disabled instead of failing WCAG 2.2 `target-size`.
 */
export function computeObscuredTimeboxSlotTimes(
  blocks: readonly TimeboxPositionedBlock[],
  options?: { writer?: boolean | undefined },
): Set<string> {
  const obscured = new Set<string>();
  if (blocks.length === 0) return obscured;
  const writer = options?.writer ?? true;
  const epsilon = 0.01;

  for (const block of blocks) {
    const startMin = TIMEBOX_START_MIN + (block.topPct / 100) * TIMEBOX_TOTAL_MIN;
    const scheduledEndMin = startMin + (block.heightPct / 100) * TIMEBOX_TOTAL_MIN;
    const hasInteractiveControls =
      block.item.source === 'todo'
      || block.item.source === 'team_task'
      || block.item.source === 'meeting';
    const minVisualMinutes =
      writer && hasInteractiveControls
        ? TIMEBOX_INTERACTIVE_CARD_MIN_VISUAL_MINUTES
        : TIMEBOX_SLOT_MINUTES;
    const visualEndMin = Math.min(
      TIMEBOX_END_MIN,
      Math.max(scheduledEndMin, startMin + minVisualMinutes),
    );

    for (const slot of TIMEBOX_SLOTS) {
      const slotStart = slot.minutes;
      const slotEnd = slotStart + TIMEBOX_SLOT_MINUTES;
      if (startMin < slotEnd - epsilon && visualEndMin > slotStart + epsilon) {
        obscured.add(slot.time);
      }
    }
  }

  return obscured;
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
