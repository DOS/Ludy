// SPDX-License-Identifier: AGPL-3.0-only
// Pure timezone-safe calendar date arithmetic, Monday-first grid builders, task/milestone bucketing,
// and startOn clamping for Project Calendar View (Wave 19C Slice 3, Refs #8920, #8915).
import {
  isCalendarDate,
  type ProjectMilestone,
  type ProjectTaskCard,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { taskDueDay, taskDueFromDay } from './agents.ts';

export type ProjectCalendarMode = 'month' | 'week';

export interface CalendarDateParts {
  year: number;
  month: number;
  day: number;
}

export interface CalendarDayCell {
  /** YYYY-MM-DD local calendar date string. */
  date: string;
  dayOfMonth: number;
  inCurrentMonth: boolean;
  isToday: boolean;
  isWeekend: boolean;
  /** 0 = Monday ... 6 = Sunday. */
  weekdayIndex: number;
}

export interface CalendarDayBucket {
  date: string;
  tasks: ProjectTaskCard[];
  milestones: ProjectMilestone[];
}

export interface CalendarBucketedData {
  byDate: Map<string, CalendarDayBucket>;
  unscheduled: ProjectTaskCard[];
  scheduledCount: number;
}

export interface CalendarRescheduleDates {
  startOn: string | null;
  dueDay: string | null;
}

const MS_PER_DAY = 86_400_000;
const MONTH_GRID_CELLS = 42;
const WEEK_GRID_CELLS = 7;

const PRIORITY_RANK: Record<ProjectTaskPriority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4,
};

export function parseCalendarDateParts(dateStr: string): CalendarDateParts | null {
  if (!isCalendarDate(dateStr)) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (y === undefined || m === undefined || d === undefined) return null;
  return { year: y, month: m, day: d };
}

export function formatCalendarDateParts(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function toUtcMs(dateStr: string): number {
  const parts = parseCalendarDateParts(dateStr);
  if (!parts) return 0;
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}

function fromUtcMs(ms: number): string {
  const d = new Date(ms);
  return formatCalendarDateParts(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/** Add `deltaDays` to a `YYYY-MM-DD` string without local-timezone or DST drift. */
export function addCalendarDays(dateStr: string, deltaDays: number): string {
  if (!isCalendarDate(dateStr)) return dateStr;
  return fromUtcMs(toUtcMs(dateStr) + deltaDays * MS_PER_DAY);
}

/** Days in a given 1-based month (`1..12`). */
export function daysInCalendarMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Add `deltaMonths` to a `YYYY-MM-DD` string, clamping day to the target month's length. */
export function addCalendarMonths(dateStr: string, deltaMonths: number): string {
  const parts = parseCalendarDateParts(dateStr);
  if (!parts) return dateStr;
  const zeroBasedMonth = parts.year * 12 + (parts.month - 1) + deltaMonths;
  const targetYear = Math.floor(zeroBasedMonth / 12);
  const targetMonth = ((zeroBasedMonth % 12) + 12) % 12 + 1;
  const maxDay = daysInCalendarMonth(targetYear, targetMonth);
  return formatCalendarDateParts(targetYear, targetMonth, Math.min(parts.day, maxDay));
}

/** Return Monday-first weekday index (`0 = Mon ... 6 = Sun`) for a `YYYY-MM-DD` date. */
export function weekdayMondayFirst(dateStr: string): number {
  const parts = parseCalendarDateParts(dateStr);
  if (!parts) return 0;
  const utcDay = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  return (utcDay + 6) % 7;
}

/** Return the Monday (`YYYY-MM-DD`) of the ISO week containing `dateStr`. */
export function startOfWeekMonday(dateStr: string): string {
  return addCalendarDays(dateStr, -weekdayMondayFirst(dateStr));
}

/** Return the first day (`YYYY-MM-01`) of the month containing `dateStr`. */
export function startOfMonth(dateStr: string): string {
  const parts = parseCalendarDateParts(dateStr);
  if (!parts) return dateStr;
  return formatCalendarDateParts(parts.year, parts.month, 1);
}

/** Build a Monday-first 6-row (42-cell) Month grid anchored on `anchorDate`. */
export function buildMonthGrid(anchorDate: string, today: string): CalendarDayCell[] {
  const monthStart = startOfMonth(anchorDate);
  const monthPrefix = monthStart.slice(0, 7);
  const gridStart = startOfWeekMonday(monthStart);
  const cells: CalendarDayCell[] = [];

  for (let i = 0; i < MONTH_GRID_CELLS; i += 1) {
    const date = addCalendarDays(gridStart, i);
    const parts = parseCalendarDateParts(date);
    const weekdayIndex = i % 7;
    cells.push({
      date,
      dayOfMonth: parts?.day ?? 1,
      inCurrentMonth: date.slice(0, 7) === monthPrefix,
      isToday: date === today,
      isWeekend: weekdayIndex >= 5,
      weekdayIndex,
    });
  }
  return cells;
}

/** Build a Monday-first 7-day Week grid containing `anchorDate`. */
export function buildWeekGrid(anchorDate: string, today: string): CalendarDayCell[] {
  const weekStart = startOfWeekMonday(anchorDate);
  const anchorMonth = anchorDate.slice(0, 7);
  const cells: CalendarDayCell[] = [];

  for (let i = 0; i < WEEK_GRID_CELLS; i += 1) {
    const date = addCalendarDays(weekStart, i);
    const parts = parseCalendarDateParts(date);
    cells.push({
      date,
      dayOfMonth: parts?.day ?? 1,
      inCurrentMonth: date.slice(0, 7) === anchorMonth,
      isToday: date === today,
      isWeekend: i >= 5,
      weekdayIndex: i,
    });
  }
  return cells;
}

/** Shift calendar anchor by -1 or +1 month/week. */
export function shiftCalendarAnchor(
  anchorDate: string,
  mode: ProjectCalendarMode,
  direction: -1 | 1,
): string {
  if (mode === 'week') {
    return addCalendarDays(anchorDate, direction * 7);
  }
  return addCalendarMonths(startOfMonth(anchorDate), direction);
}

/** Format calendar header range label in VI or EN without timezone drift. */
export function formatCalendarRangeLabel(
  anchorDate: string,
  mode: ProjectCalendarMode,
  locale: 'vi' | 'en',
): string {
  const parts = parseCalendarDateParts(anchorDate);
  if (!parts) return anchorDate;

  if (mode === 'month') {
    if (locale === 'vi') {
      return `Tháng ${parts.month}, ${parts.year}`;
    }
    try {
      return new Intl.DateTimeFormat('en-US', {
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
      }).format(new Date(Date.UTC(parts.year, parts.month - 1, 15)));
    } catch {
      return `${parts.year}-${String(parts.month).padStart(2, '0')}`;
    }
  }

  const weekStart = startOfWeekMonday(anchorDate);
  const weekEnd = addCalendarDays(weekStart, 6);
  const startParts = parseCalendarDateParts(weekStart);
  const endParts = parseCalendarDateParts(weekEnd);
  if (!startParts || !endParts) return `${weekStart} - ${weekEnd}`;

  const ddStart = String(startParts.day).padStart(2, '0');
  const mmStart = String(startParts.month).padStart(2, '0');
  const ddEnd = String(endParts.day).padStart(2, '0');
  const mmEnd = String(endParts.month).padStart(2, '0');

  if (startParts.year === endParts.year) {
    return `${ddStart}/${mmStart} - ${ddEnd}/${mmEnd}/${endParts.year}`;
  }
  return `${ddStart}/${mmStart}/${startParts.year} - ${ddEnd}/${mmEnd}/${endParts.year}`;
}

/** Format a local `YYYY-MM-DD` date compactly (`DD/MM/YYYY` in VI, `MMM D, YYYY` in EN). */
export function formatCalendarDateShort(dateStr: string, locale: 'vi' | 'en'): string {
  const parts = parseCalendarDateParts(dateStr);
  if (!parts) return dateStr;
  if (locale === 'vi') {
    return `${String(parts.day).padStart(2, '0')}/${String(parts.month).padStart(2, '0')}/${parts.year}`;
  }
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(Date.UTC(parts.year, parts.month - 1, parts.day)));
  } catch {
    return dateStr;
  }
}

/** Format a local `YYYY-MM-DD` date as `DD/MM` (VI) or `MMM D` (EN). */
export function formatCalendarDayMonth(dateStr: string, locale: 'vi' | 'en'): string {
  const parts = parseCalendarDateParts(dateStr);
  if (!parts) return dateStr;
  if (locale === 'vi') {
    return `${String(parts.day).padStart(2, '0')}/${String(parts.month).padStart(2, '0')}`;
  }
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(Date.UTC(parts.year, parts.month - 1, parts.day)));
  } catch {
    return `${String(parts.month).padStart(2, '0')}/${String(parts.day).padStart(2, '0')}`;
  }
}

function compareCalendarTasks(a: ProjectTaskCard, b: ProjectTaskCard): number {
  const rankA = PRIORITY_RANK[a.priority ?? 'none'];
  const rankB = PRIORITY_RANK[b.priority ?? 'none'];
  if (rankA !== rankB) return rankA - rankB;
  const createdDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (createdDiff !== 0 && !Number.isNaN(createdDiff)) return createdDiff;
  return a.id.localeCompare(b.id);
}

/**
 * Bucket filtered project tasks by local due day (`taskDueDay(task.due, timeZone)`),
 * collect open tasks without a due date into `unscheduled`, and place non-archived
 * milestones with `targetOn` into their corresponding date buckets.
 */
export function bucketCalendarItems(
  tasks: readonly ProjectTaskCard[],
  milestones: readonly ProjectMilestone[],
  opts: {
    timeZone: string;
    showCompleted?: boolean | undefined;
    showMilestones?: boolean | undefined;
  },
): CalendarBucketedData {
  const byDate = new Map<string, CalendarDayBucket>();
  const unscheduled: ProjectTaskCard[] = [];
  let scheduledCount = 0;

  const ensureBucket = (date: string): CalendarDayBucket => {
    let bucket = byDate.get(date);
    if (!bucket) {
      bucket = { date, tasks: [], milestones: [] };
      byDate.set(date, bucket);
    }
    return bucket;
  };

  for (const task of tasks) {
    if (opts.showCompleted === false && task.status === 'done') continue;
    const dueDay = taskDueDay(task.due, opts.timeZone);
    if (dueDay && isCalendarDate(dueDay)) {
      ensureBucket(dueDay).tasks.push(task);
      scheduledCount += 1;
    } else if (task.status !== 'done' && task.status !== 'cancelled') {
      unscheduled.push(task);
    }
  }

  if (opts.showMilestones !== false) {
    for (const milestone of milestones) {
      if (milestone.status === 'archived') continue;
      if (!milestone.targetOn || !isCalendarDate(milestone.targetOn)) continue;
      ensureBucket(milestone.targetOn).milestones.push(milestone);
    }
  }

  for (const bucket of byDate.values()) {
    bucket.tasks.sort(compareCalendarTasks);
    bucket.milestones.sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.name.localeCompare(b.name));
  }
  unscheduled.sort(compareCalendarTasks);

  return { byDate, unscheduled, scheduledCount };
}

/**
 * Resolve `startOn` and `dueDay` when rescheduling a task to `nextDueDay` (or clearing due date with `null`).
 * Preserves `task.startOn` if `task.startOn <= nextDueDay`, clamps `startOn = nextDueDay` if
 * `task.startOn > nextDueDay`, and keeps `startOn: null` when unset so backend `startOn <= due` never rejects.
 */
export function resolveRescheduleDates(
  task: Pick<ProjectTaskCard, 'startOn'>,
  nextDueDay: string | null,
): CalendarRescheduleDates {
  const currentStart = task.startOn && isCalendarDate(task.startOn) ? task.startOn : null;
  if (nextDueDay === null || !isCalendarDate(nextDueDay)) {
    return { startOn: currentStart, dueDay: null };
  }
  if (currentStart === null) {
    return { startOn: null, dueDay: nextDueDay };
  }
  return {
    startOn: currentStart > nextDueDay ? nextDueDay : currentStart,
    dueDay: nextDueDay,
  };
}

/** Build the exact `orpc.projects.setTaskDates` date fields for rescheduling a task in `timeZone`. */
export function buildReschedulePayload(
  task: Pick<ProjectTaskCard, 'startOn'>,
  nextDueDay: string | null,
  timeZone: string,
): { startOn: string | null; due: string | null } {
  const resolved = resolveRescheduleDates(task, nextDueDay);
  return {
    startOn: resolved.startOn,
    due: resolved.dueDay ? taskDueFromDay(resolved.dueDay, timeZone) : null,
  };
}
