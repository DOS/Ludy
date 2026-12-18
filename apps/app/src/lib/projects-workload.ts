// SPDX-License-Identifier: AGPL-3.0-only
// Client-side formatting and state helpers for the Projects Workload view (#2602, #5461, ADR-0061).
import {
  PROJECT_TASK_ESTIMATE_MAX_MINUTES,
  PROJECT_TASK_ESTIMATE_MIN_MINUTES,
  PROJECT_WORKLOAD_MAX_ACTIVE_TASKS,
  PROJECT_WORKLOAD_MAX_WEEKLY_MINUTES,
  PROJECT_WORKLOAD_MIN_ACTIVE_TASKS,
  PROJECT_WORKLOAD_MIN_WEEKLY_MINUTES,
  isCalendarDate,
  type ProjectSeat,
  type ProjectWorkloadCell,
  type ProjectWorkloadHeatBand,
  type ProjectWorkloadHoliday,
  type ProjectWorkloadHorizon,
  type ProjectWorkloadMemberRow,
  type ProjectWorkloadRebalanceProposal,
  type ProjectWorkloadTaskItem,
  type ProjectWorkloadWeekBucket,
} from '@ludy/kernel-contract';
import { addLocalDateDays } from './project-timeline.ts';

/** Formats minutes into compact hours string (e.g. `120 -> "2"`, `90 -> "1.5"`, `0 -> "0"`). */
export function formatWorkloadHours(minutes: number): string {
  if (minutes <= 0) return '0';
  const hours = minutes / 60;
  if (Number.isInteger(hours)) return String(hours);
  return String(Math.round(hours * 10) / 10);
}

/** Formats leave/holiday day counts cleanly (e.g. `2 -> "2"`, `0.5 -> "0.5"`, `1.5 -> "1.5"`). */
export function formatWorkloadDays(days: number): string {
  if (days <= 0) return '0';
  const rounded = Math.round(days * 100) / 100;
  return String(rounded);
}

/** Computes clamped progress bar width percentage (0..100) for a member-week cell. */
export function workloadUsagePct(estimatedMinutes: number, weeklyMinutes: number): number {
  if (estimatedMinutes <= 0) return 0;
  if (weeklyMinutes <= 0) return 100;
  return Math.min(100, Math.round((estimatedMinutes / weeklyMinutes) * 100));
}

/** Shifts a workload anchor date forward or backward by one horizon step (`1w`, `2w`, `4w`, or `6w`). */
export function shiftWorkloadAnchor(anchorWeekStart: string, horizon: ProjectWorkloadHorizon, direction: -1 | 1): string {
  const days = (horizon === '1w' ? 7 : horizon === '4w' ? 28 : horizon === '6w' ? 42 : 14) * direction;
  return addLocalDateDays(anchorWeekStart, days);
}

/** Formats `YYYY-MM-DD` as `DD/MM` for compact week column headers. */
export function formatShortDayMonth(date: string): string {
  const parts = date.split('-');
  if (parts.length !== 3) return date;
  return `${parts[2]}/${parts[1]}`;
}

/** Parses weekly hours text into integer minutes within `60..5040`, or returns `null` when invalid. */
export function parseWeeklyHoursToMinutes(rawHours: string): number | null {
  const trimmed = rawHours.trim().replace(',', '.');
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const minutes = Math.round(parsed * 60);
  if (minutes < PROJECT_WORKLOAD_MIN_WEEKLY_MINUTES || minutes > PROJECT_WORKLOAD_MAX_WEEKLY_MINUTES) {
    return null;
  }
  return minutes;
}

/** Parses optional active-task cap text (`"" -> null`, integer `1..50`, or `undefined` when invalid). */
export function parseMaxActiveTasks(rawTasks: string): number | null | undefined {
  const trimmed = rawTasks.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < PROJECT_WORKLOAD_MIN_ACTIVE_TASKS || parsed > PROJECT_WORKLOAD_MAX_ACTIVE_TASKS) {
    return undefined;
  }
  return parsed;
}

/** Parses optional task estimate text (`"" -> null`, integer `15..60000`, or `undefined` when invalid). */
export function parseTaskEstimateMinutes(rawMinutes: string): number | null | undefined {
  const trimmed = rawMinutes.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (
    !Number.isInteger(parsed) ||
    parsed < PROJECT_TASK_ESTIMATE_MIN_MINUTES ||
    parsed > PROJECT_TASK_ESTIMATE_MAX_MINUTES
  ) {
    return undefined;
  }
  return parsed;
}

/** Removes one transient Vy rebalance proposal by proposalId after Apply or Dismiss. */
export function removeWorkloadProposal(
  proposals: readonly ProjectWorkloadRebalanceProposal[],
  proposalId: string,
): ProjectWorkloadRebalanceProposal[] {
  return proposals.filter((p) => p.proposalId !== proposalId);
}

/** Removes a set of applied transient Vy rebalance proposals by proposalId. */
export function removeWorkloadProposals(
  proposals: readonly ProjectWorkloadRebalanceProposal[],
  proposalIds: ReadonlySet<string>,
): ProjectWorkloadRebalanceProposal[] {
  return proposals.filter((p) => !proposalIds.has(p.proposalId));
}

/** Returns true when a workload rebalance mutation failed with a 409 stale-revision conflict. */
export function isWorkloadStaleRevisionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; status?: unknown; data?: { code?: unknown; status?: unknown } };
  const code = typeof e.code === 'string' ? e.code : typeof e.data?.code === 'string' ? e.data.code : '';
  if (code) {
    return code === 'TASK_STALE_REVISION' || code === 'CONFLICT';
  }
  return e.status === 409 || e.data?.status === 409;
}

export interface WeekHolidayBadgeItem {
  key: string;
  kind: ProjectWorkloadHoliday['kind'];
  name: string;
  dates: string[];
  dateRangeLabel: string;
}

/** Groups holiday/compensatory-workday entries in `[weekStart, weekEnd]` by `(kind, name)` for compact week header badges. */
export function summarizeWeekHolidays(
  holidays: readonly ProjectWorkloadHoliday[],
  weekStart: string,
  weekEnd: string,
): WeekHolidayBadgeItem[] {
  const inWeek = holidays
    .filter((h) => h.date >= weekStart && h.date <= weekEnd)
    .sort((a, b) => a.date.localeCompare(b.date));
  const groups = new Map<string, { kind: ProjectWorkloadHoliday['kind']; name: string; dates: string[] }>();
  for (const h of inWeek) {
    const key = `${h.kind}::${h.name}`;
    const existing = groups.get(key);
    if (existing) {
      existing.dates.push(h.date);
    } else {
      groups.set(key, { kind: h.kind, name: h.name, dates: [h.date] });
    }
  }
  return [...groups.entries()].map(([key, g]) => ({
    key,
    kind: g.kind,
    name: g.name,
    dates: g.dates,
    dateRangeLabel:
      g.dates.length === 1
        ? formatShortDayMonth(g.dates[0]!)
        : `${formatShortDayMonth(g.dates[0]!)}-${formatShortDayMonth(g.dates[g.dates.length - 1]!)}`,
  }));
}

export type ProjectWorkloadViewMode = 'heatmap' | 'detail';
export type ProjectWorkloadQuickFilter = 'all' | 'overloaded' | 'leave_conflict';

export interface ProjectWorkloadUrlParams {
  view: ProjectWorkloadViewMode | null;
  filter: ProjectWorkloadQuickFilter | null;
}

/** Reads `?view=heatmap|detail` and `?filter=overloaded|leave_conflict` from URL search params without mutating routes. */
export function readWorkloadUrlParams(search?: string | null): ProjectWorkloadUrlParams {
  const raw =
    search !== undefined
      ? (search ?? '')
      : typeof window !== 'undefined' && typeof window.location?.search === 'string'
        ? window.location.search
        : '';
  if (!raw) return { view: null, filter: null };
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
  const rawView = params.get('view');
  const rawFilter = params.get('filter');
  const view: ProjectWorkloadViewMode | null =
    rawView === 'heatmap' || rawView === 'detail' ? rawView : null;
  const filter: ProjectWorkloadQuickFilter | null =
    rawFilter === 'overloaded' || rawFilter === 'leave_conflict' ? rawFilter : null;
  return { view, filter };
}

export interface HeatmapCellTone {
  surfaceClass: string;
  borderClass: string;
  badgeVariant: 'outline' | 'success' | 'warning' | 'destructive' | 'secondary';
}

/** Maps a server-computed `heatBand` to semantic `@ludy/ui` tokens (WCAG 2.2 AA safe with `text-foreground`). */
export function heatmapCellTone(heatBand: ProjectWorkloadHeatBand): HeatmapCellTone {
  switch (heatBand) {
    case 'idle':
      return {
        surfaceClass: 'bg-muted/30',
        borderClass: 'border-border/70',
        badgeVariant: 'outline',
      };
    case 'healthy':
      return {
        surfaceClass: 'bg-success/15',
        borderClass: 'border-success/40',
        badgeVariant: 'success',
      };
    case 'near_limit':
      return {
        surfaceClass: 'bg-warning/20',
        borderClass: 'border-warning/50',
        badgeVariant: 'warning',
      };
    case 'overloaded':
      return {
        surfaceClass: 'bg-destructive/20',
        borderClass: 'border-destructive/50',
        badgeVariant: 'destructive',
      };
    case 'unavailable':
      return {
        surfaceClass: 'bg-muted/50',
        borderClass: 'border-warning/40',
        badgeVariant: 'secondary',
      };
  }
}

function foldVietnameseSearchText(input: string): string {
  return input
    .toLocaleLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

export interface FilterWorkloadMembersOptions {
  search?: string | undefined;
  quickFilter?: ProjectWorkloadQuickFilter | undefined;
}

/** Filters workload member rows by search text (name/email/seat title) and quick filter mode. */
export function filterWorkloadMembers(
  members: readonly ProjectWorkloadMemberRow[],
  options: FilterWorkloadMembersOptions = {},
): ProjectWorkloadMemberRow[] {
  const rawQuery = options.search?.trim() ?? '';
  const foldedQuery = rawQuery ? foldVietnameseSearchText(rawQuery) : '';
  const quickFilter = options.quickFilter ?? 'all';

  return members.filter((member) => {
    if (quickFilter === 'overloaded') {
      const hasOverload = member.weeks.some((cell) => cell.overloaded || cell.heatBand === 'overloaded');
      if (!hasOverload) return false;
    } else if (quickFilter === 'leave_conflict') {
      const hasConflict = member.weeks.some(
        (cell) =>
          cell.hasLeaveConflict ||
          cell.hasHolidayConflict ||
          cell.tasks.some((task) => task.onLeaveConflict || task.onHolidayConflict),
      );
      if (!hasConflict) return false;
    }

    if (!foldedQuery) return true;
    const fields = [member.displayName ?? '', member.email ?? '', ...member.positionTitles];
    return fields.some((field) => foldVietnameseSearchText(field).includes(foldedQuery));
  });
}

function utcDayOfWeek(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
}

/**
 * Picks the first safe non-holiday, non-leave weekday (Mon-Fri) inside `[week.weekStart, week.weekEnd]`,
 * preferring dates on or after `minDate` (e.g. `today`) so drops into the current week never create overdue tasks.
 * Falls back to the first non-leave weekday, then `week.weekStart` when every weekday is blocked.
 */
export function pickDropTargetDueDate(
  week: Pick<ProjectWorkloadWeekBucket, 'weekStart' | 'weekEnd'>,
  holidayDates: readonly string[],
  leaveDates: readonly string[],
  minDate?: string | undefined,
): string {
  if (!isCalendarDate(week.weekStart) || !isCalendarDate(week.weekEnd)) {
    return week.weekStart;
  }
  const holidaySet = new Set(holidayDates);
  const leaveSet = new Set(leaveDates);
  const weekdays: string[] = [];

  for (let offset = 0; offset < 7; offset += 1) {
    const candidate = addLocalDateDays(week.weekStart, offset);
    if (candidate > week.weekEnd) break;
    const dow = utcDayOfWeek(candidate);
    if (dow >= 1 && dow <= 5) {
      weekdays.push(candidate);
    }
  }

  const floor = minDate && isCalendarDate(minDate) ? minDate : null;
  const upcomingWeekdays = floor ? weekdays.filter((day) => day >= floor) : weekdays;

  const cleanUpcoming = upcomingWeekdays.find((day) => !holidaySet.has(day) && !leaveSet.has(day));
  if (cleanUpcoming) return cleanUpcoming;

  const nonLeaveUpcoming = upcomingWeekdays.find((day) => !leaveSet.has(day));
  if (nonLeaveUpcoming) return nonLeaveUpcoming;

  const cleanWeekday = weekdays.find((day) => !holidaySet.has(day) && !leaveSet.has(day));
  if (cleanWeekday) return cleanWeekday;

  const nonLeaveWeekday = weekdays.find((day) => !leaveSet.has(day));
  if (nonLeaveWeekday) return nonLeaveWeekday;

  return upcomingWeekdays[0] ?? weekdays[0] ?? week.weekStart;
}

export type WorkloadDropConfirmReason =
  | 'multi_seat'
  | 'unavailable'
  | 'leave_conflict'
  | 'holiday_conflict'
  | 'overloaded';

export interface WorkloadDropDecision {
  kind: 'noop' | 'reject_no_seat' | 'confirm_dialog' | 'direct_move';
  reason?: WorkloadDropConfirmReason | undefined;
  targetSeatId: string | null;
  targetDueDate: string;
}

/** Evaluates whether dropping `task` onto `(member, cell, week)` executes directly, confirms via dialog, or rejects. */
export function evaluateWorkloadDrop(input: {
  task: ProjectWorkloadTaskItem;
  member: ProjectWorkloadMemberRow;
  cell: ProjectWorkloadCell;
  week: Pick<ProjectWorkloadWeekBucket, 'weekStart' | 'weekEnd'>;
  seats: readonly ProjectSeat[];
  today?: string | undefined;
}): WorkloadDropDecision {
  const { task, member, cell, week, seats, today } = input;
  const dueAlreadyInWeek =
    task.dueDate !== null && task.dueDate >= week.weekStart && task.dueDate <= week.weekEnd;
  const targetDueDate = dueAlreadyInWeek
    ? task.dueDate!
    : pickDropTargetDueDate(week, cell.holidayDates, cell.leaveDates, today);
  const activeSeatIds = member.positionIds.filter((pid) => {
    const seat = seats.find((item) => item.id === pid);
    return !seat || seat.status !== 'archived';
  });

  if (activeSeatIds.length === 0) {
    return { kind: 'reject_no_seat', targetSeatId: null, targetDueDate };
  }

  const alreadyOnMemberSeat =
    task.assigneePositionId !== null && activeSeatIds.includes(task.assigneePositionId);
  const preferredSeatId = alreadyOnMemberSeat ? task.assigneePositionId! : activeSeatIds[0]!;
  if (alreadyOnMemberSeat && dueAlreadyInWeek) {
    return { kind: 'noop', targetSeatId: preferredSeatId, targetDueDate };
  }

  if (activeSeatIds.length > 1) {
    return {
      kind: 'confirm_dialog',
      reason: 'multi_seat',
      targetSeatId: preferredSeatId,
      targetDueDate,
    };
  }

  if (cell.heatBand === 'unavailable' || cell.effectiveWeeklyMinutes <= 0) {
    return {
      kind: 'confirm_dialog',
      reason: 'unavailable',
      targetSeatId: preferredSeatId,
      targetDueDate,
    };
  }

  if (cell.leaveDays > 0 || cell.hasLeaveConflict || cell.leaveDates.includes(targetDueDate)) {
    return {
      kind: 'confirm_dialog',
      reason: 'leave_conflict',
      targetSeatId: preferredSeatId,
      targetDueDate,
    };
  }

  if (cell.holidayDays > 0 || cell.hasHolidayConflict || cell.holidayDates.includes(targetDueDate)) {
    return {
      kind: 'confirm_dialog',
      reason: 'holiday_conflict',
      targetSeatId: preferredSeatId,
      targetDueDate,
    };
  }

  const alreadyInCell = cell.tasks.some((item) => item.id === task.id);
  const projectedMinutes = alreadyInCell
    ? cell.estimatedMinutes
    : cell.estimatedMinutes + (task.estimatedMinutes ?? 0);
  const projectedTasks = alreadyInCell ? cell.openTasks : cell.openTasks + 1;
  const exceedsMinutes = cell.effectiveWeeklyMinutes > 0 && projectedMinutes > cell.effectiveWeeklyMinutes;
  const exceedsTasks =
    member.capacity.maxActiveTasks !== null && projectedTasks > member.capacity.maxActiveTasks;

  if (cell.overloaded || cell.heatBand === 'overloaded' || exceedsMinutes || exceedsTasks) {
    return {
      kind: 'confirm_dialog',
      reason: 'overloaded',
      targetSeatId: preferredSeatId,
      targetDueDate,
    };
  }

  return {
    kind: 'direct_move',
    targetSeatId: preferredSeatId,
    targetDueDate,
  };
}
