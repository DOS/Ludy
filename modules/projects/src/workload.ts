// SPDX-License-Identifier: AGPL-3.0-only
// Team workload aggregation, per-member capacity overrides, and task effort estimates (#2602, #5461, ADR-0061).
// All aggregation runs strictly inside caller-scoped ludy_tenant transactions (zero LLM math, zero system elevation).
import { sql } from 'kysely';
import { lockChartChanges } from '@ludy/kernel';
import { Decimal } from '@ludy/l10n-vn';
import {
  DEFAULT_TIME_ZONE,
  PROJECT_WORKLOAD_DEFAULT_MAX_ACTIVE_TASKS,
  PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES,
  PROJECT_WORKLOAD_TASKS_LIMIT,
  isVietnamHoliday,
  tableWrite,
  vietnamHolidays,
  weekdayOf,
  zonedDate,
  zonedInstant,
  zProjectCapacityUpsertInput,
  zProjectTaskSetEstimateInput,
  zProjectWorkloadExportCsvInput,
  zProjectWorkloadRebalanceBatchInput,
  zProjectWorkloadRebalanceInput,
  zProjectWorkloadSummaryInput,
  type HrWorkloadApprovedLeave,
  type HrWorkloadAvailabilityResult,
  type ProjectCapacityUpsertResult,
  type ProjectSeat,
  type ProjectSeatHolder,
  type ProjectStatus,
  type ProjectTaskSetEstimateResult,
  type ProjectVisibility,
  type ProjectWorkloadAgentStripItem,
  type ProjectWorkloadCell,
  type ProjectWorkloadCellProjectBreakdown,
  type ProjectWorkloadExportCsvResult,
  type ProjectWorkloadHeatBand,
  type ProjectWorkloadHoliday,
  type ProjectWorkloadHorizon,
  type ProjectWorkloadHrSyncStatus,
  type ProjectWorkloadMemberRow,
  type ProjectWorkloadOverloadReason,
  type ProjectWorkloadProjectOption,
  type ProjectWorkloadRebalanceBatchResult,
  type ProjectWorkloadRebalanceInput,
  type ProjectWorkloadRebalanceResult,
  type ProjectWorkloadSummary,
  type ProjectWorkloadSummaryInput,
  type ProjectWorkloadTaskItem,
  type ProjectWorkloadUnassignedWeekCell,
  type ProjectWorkloadWeekBucket,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { assertProjectTaskMutable } from './cycles.ts';
import { projectsManifest } from './manifest.ts';
import { addLocalDays } from './recurring.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  READERS,
  WRITERS,
  assertNotArchived,
  assertOrgMembers,
  loadOrgMembers,
  loadProject,
  memberProfilesMap,
  taskNotFound,
  userOf,
} from './shared.ts';
import { computeTimeHoursString, projectTimeCsvCell } from './time.ts';

const TABLES = projectsManifest.tables;
const ZERO_DEC = new Decimal(0);
const HUNDRED_DEC = new Decimal(100);
export const PROJECT_WORKLOAD_NEAR_LIMIT_PCT = 80;

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

/** Returns the Monday (`YYYY-MM-DD`) of the ISO week containing `date` (`YYYY-MM-DD`). */
export function isoWeekStart(date: string): string {
  const wd = weekdayOf(date);
  return addLocalDays(date, -(wd - 1));
}

/** Computes ISO week metadata (`weekStart`, `weekEnd`, `isoWeek`, `isoYear`) for a calendar date. */
export function isoWeekInfo(date: string): ProjectWorkloadWeekBucket {
  const weekStart = isoWeekStart(date);
  const weekEnd = addLocalDays(weekStart, 6);
  const thursday = addLocalDays(weekStart, 3);
  const isoYear = Number(thursday.slice(0, 4));
  const week1Monday = isoWeekStart(`${String(isoYear).padStart(4, '0')}-01-04`);
  const diffDays = Math.round((Date.parse(`${weekStart}T00:00:00Z`) - Date.parse(`${week1Monday}T00:00:00Z`)) / 86_400_000);
  const isoWeek = Math.floor(diffDays / 7) + 1;
  return { weekStart, weekEnd, isoWeek, isoYear };
}

/** Builds `1w`, `2w`, `4w`, or `6w` consecutive Monday-Sunday ISO week buckets starting at `anchorDate`'s ISO week. */
export function buildWorkloadWeekBuckets(anchorDate: string, horizon: ProjectWorkloadHorizon): ProjectWorkloadWeekBucket[] {
  const count = horizon === '1w' ? 1 : horizon === '4w' ? 4 : horizon === '6w' ? 6 : 2;
  const firstMonday = isoWeekStart(anchorDate);
  const weeks: ProjectWorkloadWeekBucket[] = [];
  for (let i = 0; i < count; i++) {
    weeks.push(isoWeekInfo(addLocalDays(firstMonday, i * 7)));
  }
  return weeks;
}

/** Returns Vietnamese statutory public holidays falling within `[startDate, endDate]` (inclusive), sorted by date. */
export function listVietnamHolidaysInWindow(startDate: string, endDate: string): ProjectWorkloadHoliday[] {
  const startYear = Number(startDate.slice(0, 4));
  const endYear = Number(endDate.slice(0, 4));
  const items: ProjectWorkloadHoliday[] = [];
  for (let year = startYear; year <= endYear; year += 1) {
    for (const h of vietnamHolidays(year)) {
      if (h.date < startDate || h.date > endDate) continue;
      items.push({
        date: h.date,
        name: h.name,
        kind: 'holiday',
        source: 'vietnam_statutory',
      });
    }
  }
  items.sort((a, b) => a.date.localeCompare(b.date));
  return items;
}

function isWorkingNonHolidayDate(date: string, holidayByDate: ReadonlyMap<string, ProjectWorkloadHoliday>): boolean {
  const entry = holidayByDate.get(date);
  if (entry?.kind === 'holiday') return false;
  if (entry?.kind === 'compensatory_workday') return true;
  if (isVietnamHoliday(date)) return false;
  const wd = weekdayOf(date);
  return wd >= 1 && wd <= 5;
}

function countLeaveWorkingDates(
  startOn: string,
  endOn: string,
  holidayByDate: ReadonlyMap<string, ProjectWorkloadHoliday>,
): number {
  if (endOn < startOn) return 0;
  let count = 0;
  let cursor = startOn;
  let guard = 0;
  while (cursor <= endOn && guard < 120) {
    if (isWorkingNonHolidayDate(cursor, holidayByDate)) count += 1;
    cursor = addLocalDays(cursor, 1);
    guard += 1;
  }
  return count;
}

export interface WeekWorkingCalendar {
  baseWorkingDays: number;
  holidayDates: string[];
  holidayDays: number;
  workingNonHolidayDates: string[];
}

/** Computes a week's standard working days (Mon-Fri + weekend compensatory workdays) and Mon-Fri public holidays. */
export function computeWeekWorkingCalendar(
  weekStart: string,
  holidays: readonly ProjectWorkloadHoliday[],
): WeekWorkingCalendar {
  const holidayByDate = new Map(holidays.map((h) => [h.date, h]));
  const holidayDates: string[] = [];
  const workingNonHolidayDates: string[] = [];
  let weekendCompensatoryDays = 0;

  for (let i = 0; i < 7; i += 1) {
    const d = addLocalDays(weekStart, i);
    const wd = weekdayOf(d);
    const entry = holidayByDate.get(d);
    if (wd >= 1 && wd <= 5) {
      if (entry?.kind === 'holiday') {
        holidayDates.push(d);
      } else {
        workingNonHolidayDates.push(d);
      }
    } else if (entry?.kind === 'compensatory_workday') {
      weekendCompensatoryDays += 1;
      workingNonHolidayDates.push(d);
    }
  }

  return {
    baseWorkingDays: 5 + weekendCompensatoryDays,
    holidayDates,
    holidayDays: holidayDates.length,
    workingNonHolidayDates,
  };
}

export interface MemberWeekAvailability {
  baseWorkingDays: number;
  holidayDates: string[];
  holidayDays: number;
  leaveDates: string[];
  leaveDays: number;
  availableDays: number;
  effectiveWeeklyMinutes: number;
}

function parsePositiveLeaveDays(raw: string): InstanceType<typeof Decimal> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new Decimal(trimmed);
    return parsed.isFinite() && parsed.gt(ZERO_DEC) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Computes effective weekly capacity for one member in one week bucket after deducting Vietnamese/org public holidays
 * and approved HR leave days using exact `Decimal` (`ROUND_HALF_UP`), clamped to `[0, baseWorkingDays - holidayDays]`.
 */
export function computeMemberWeekAvailability(params: {
  weekStart: string;
  baseWeeklyMinutes: number;
  holidays: readonly ProjectWorkloadHoliday[];
  leaves: readonly Pick<HrWorkloadApprovedLeave, 'startOn' | 'endOn' | 'days'>[];
}): MemberWeekAvailability {
  const calendar = computeWeekWorkingCalendar(params.weekStart, params.holidays);
  const holidayByDate = new Map(params.holidays.map((h) => [h.date, h]));
  const leaveDateSet = new Set<string>();
  let rawLeaveDaysDec: InstanceType<typeof Decimal> = ZERO_DEC;

  for (const leave of params.leaves) {
    const overlapWorkDates = calendar.workingNonHolidayDates.filter((d) => d >= leave.startOn && d <= leave.endOn);
    if (overlapWorkDates.length === 0) continue;
    for (const d of overlapWorkDates) leaveDateSet.add(d);

    const overlapDec = new Decimal(overlapWorkDates.length);
    const parsedDays = parsePositiveLeaveDays(leave.days);
    if (parsedDays === null) {
      rawLeaveDaysDec = rawLeaveDaysDec.plus(overlapDec);
      continue;
    }
    const totalLeaveWorkDates = countLeaveWorkingDates(leave.startOn, leave.endOn, holidayByDate);
    if (totalLeaveWorkDates <= 0) continue;
    const totalDec = new Decimal(totalLeaveWorkDates);
    if (parsedDays.gte(totalDec)) {
      rawLeaveDaysDec = rawLeaveDaysDec.plus(overlapDec);
    } else if (overlapWorkDates.length === totalLeaveWorkDates) {
      rawLeaveDaysDec = rawLeaveDaysDec.plus(parsedDays);
    } else {
      rawLeaveDaysDec = rawLeaveDaysDec.plus(parsedDays.mul(overlapDec).div(totalDec));
    }
  }

  const leaveDates = [...leaveDateSet].sort();
  const baseWorkingDaysDec = new Decimal(calendar.baseWorkingDays);
  const holidayDaysDec = new Decimal(calendar.holidayDays);
  const maxLeaveDaysDec = Decimal.max(ZERO_DEC, baseWorkingDaysDec.minus(holidayDaysDec));
  const clampedLeaveDaysDec = Decimal.max(
    ZERO_DEC,
    Decimal.min(maxLeaveDaysDec, new Decimal(leaveDates.length), rawLeaveDaysDec),
  );
  const leaveDaysDec = clampedLeaveDaysDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const availableDaysDec = Decimal.max(
    ZERO_DEC,
    baseWorkingDaysDec.minus(holidayDaysDec).minus(leaveDaysDec),
  ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const effectiveWeeklyMinutes =
    calendar.baseWorkingDays > 0
      ? Decimal.max(
          ZERO_DEC,
          new Decimal(params.baseWeeklyMinutes)
            .mul(availableDaysDec)
            .div(baseWorkingDaysDec)
            .toDecimalPlaces(0, Decimal.ROUND_HALF_UP),
        ).toNumber()
      : 0;

  return {
    baseWorkingDays: calendar.baseWorkingDays,
    holidayDates: calendar.holidayDates,
    holidayDays: calendar.holidayDays,
    leaveDates,
    leaveDays: leaveDaysDec.toNumber(),
    availableDays: availableDaysDec.toNumber(),
    effectiveWeeklyMinutes,
  };
}

async function fetchHrWorkloadAvailability(
  ctx: QueryContext,
  startOn: string,
  endOn: string,
): Promise<HrWorkloadAvailabilityResult | null> {
  if (!ctx.installed('hr')) return null;
  if (ctx.appEnabled && !(await ctx.appEnabled('hr'))) return null;
  try {
    const res = await ctx.query<HrWorkloadAvailabilityResult>('hr.workload.availability', { startOn, endOn });
    if (res.status !== 'ok') return null;
    return res.value;
  } catch (error) {
    if (
      error instanceof DomainError &&
      (error.code === 'MODULE_OFF' ||
        error.code === 'FORBIDDEN' ||
        error.code === 'QUERY_NOT_FOUND' ||
        error.code === 'APP_DISABLED')
    ) {
      return null;
    }
    throw error;
  }
}

/** Evaluates deterministic weekly overload flags (`estimatedMinutes > weeklyMinutes` or `openTasks > maxActiveTasks`). */
export function computeOverloadState(
  estimatedMinutes: number,
  openTasks: number,
  capacity: { weeklyMinutes: number; maxActiveTasks: number | null },
): { overloaded: boolean; overloadReasons: ProjectWorkloadOverloadReason[] } {
  const overloadReasons: ProjectWorkloadOverloadReason[] = [];
  if (estimatedMinutes > capacity.weeklyMinutes) overloadReasons.push('minutes');
  if (capacity.maxActiveTasks !== null && openTasks > capacity.maxActiveTasks) overloadReasons.push('tasks');
  return { overloaded: overloadReasons.length > 0, overloadReasons };
}

/** Computes integer utilization percentage (`>= 0`) via exact `Decimal` (`ROUND_HALF_UP`). */
export function computeWorkloadUtilizationPct(estimatedMinutes: number, effectiveWeeklyMinutes: number): number {
  if (estimatedMinutes <= 0) return 0;
  if (effectiveWeeklyMinutes <= 0) return 100;
  return new Decimal(estimatedMinutes)
    .mul(HUNDRED_DEC)
    .div(effectiveWeeklyMinutes)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
}

/** Classifies a member-week cell into a deterministic heatmap band (`idle | healthy | near_limit | overloaded | unavailable`). */
export function classifyWorkloadHeatBand(params: {
  estimatedMinutes: number;
  effectiveWeeklyMinutes: number;
  openTasks: number;
  maxActiveTasks: number | null;
  overloaded: boolean;
  utilizationPct?: number;
}): ProjectWorkloadHeatBand {
  if (params.overloaded) return 'overloaded';
  if (params.effectiveWeeklyMinutes <= 0) return 'unavailable';
  if (params.openTasks <= 0 && params.estimatedMinutes <= 0) return 'idle';
  const pct =
    params.utilizationPct ?? computeWorkloadUtilizationPct(params.estimatedMinutes, params.effectiveWeeklyMinutes);
  if (pct >= PROJECT_WORKLOAD_NEAR_LIMIT_PCT) return 'near_limit';
  if (params.maxActiveTasks !== null && params.maxActiveTasks > 0 && params.openTasks > 0) {
    const taskPct = new Decimal(params.openTasks)
      .mul(HUNDRED_DEC)
      .div(params.maxActiveTasks)
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      .toNumber();
    if (taskPct >= PROJECT_WORKLOAD_NEAR_LIMIT_PCT) return 'near_limit';
  }
  return 'healthy';
}

/**
 * Aggregates per-project load from already-RLS-filtered cell tasks, sorted by
 * `estimatedMinutes DESC, openTasks DESC, projectName ASC, projectId ASC`.
 */
export function computeCellProjectBreakdown(
  tasks: readonly Pick<ProjectWorkloadTaskItem, 'projectId' | 'projectName' | 'estimatedMinutes'>[],
): ProjectWorkloadCellProjectBreakdown[] {
  if (tasks.length === 0) return [];
  const byProject = new Map<string, ProjectWorkloadCellProjectBreakdown>();
  for (const task of tasks) {
    const minutes = task.estimatedMinutes ?? 0;
    const existing = byProject.get(task.projectId);
    if (existing) {
      existing.openTasks += 1;
      existing.estimatedMinutes += minutes;
    } else {
      byProject.set(task.projectId, {
        projectId: task.projectId,
        projectName: task.projectName,
        openTasks: 1,
        estimatedMinutes: minutes,
      });
    }
  }
  return [...byProject.values()].sort(
    (a, b) =>
      b.estimatedMinutes - a.estimatedMinutes ||
      b.openTasks - a.openTasks ||
      a.projectName.localeCompare(b.projectName) ||
      a.projectId.localeCompare(b.projectId),
  );
}

/**
 * Classifies a task's calendar due date (`YYYY-MM-DD`) against `today` and `[startDate, endDate]`.
 *
 * Intentional overlap: a mid-week overdue task due earlier in the current week (`startDate <= dueDate < today`)
 * has BOTH `isOverdue = true` (shown in the Overdue column for immediate triage) AND `inWindow = true` with its
 * current-week `weekKey` (counted in the current week's capacity cell so weekly overload calculation stays accurate).
 * Tasks due before `startDate` have `isOverdue = true` and `weekKey = null` (Overdue column only).
 */
export function classifyWorkloadTaskSchedule(
  dueDate: string | null,
  today: string,
  startDate: string,
  endDate: string,
): { isOverdue: boolean; inWindow: boolean; weekKey: string | null } {
  const isOverdue = dueDate !== null && dueDate < today;
  const inWindow = dueDate !== null && dueDate >= startDate && dueDate <= endDate;
  const weekKey = inWindow ? isoWeekStart(dueDate) : null;
  return { isOverdue, inWindow, weekKey };
}

function staleTaskRevisionError(details: { revision?: number; estimatedMinutes?: number | null }): DomainError {
  return new DomainError(
    'TASK_STALE_REVISION',
    409,
    'Việc này vừa được người khác cập nhật; hãy tải lại để xem bản mới',
    details,
  );
}

interface RawWorkloadTaskRow {
  project_id: string;
  project_name: string;
  id: string;
  title: string;
  tainted: boolean;
  status: string;
  assignee_position_id: string | null;
  start_on: string | null;
  due: Date | string | null;
  estimated_minutes: number | null;
  story_points: number | null;
  revision: number;
  checked_out: boolean;
  open_blocker_count: number;
}

function makeEmptyMemberCell(weekStart: string, effectiveWeeklyMinutes = 0): ProjectWorkloadCell {
  return {
    weekStart,
    openTasks: 0,
    todoTasks: 0,
    inProgressTasks: 0,
    inReviewTasks: 0,
    waitingTasks: 0,
    blockedTasks: 0,
    estimatedMinutes: 0,
    unestimatedTasks: 0,
    loggedMinutes: 0,
    storyPoints: 0,
    effectiveWeeklyMinutes,
    utilizationPct: 0,
    heatBand: effectiveWeeklyMinutes <= 0 ? 'unavailable' : 'idle',
    holidayDays: 0,
    leaveDays: 0,
    leaveDates: [],
    holidayDates: [],
    hasLeaveConflict: false,
    hasHolidayConflict: false,
    overloaded: false,
    overloadReasons: [],
    projectBreakdown: [],
    tasks: [],
  };
}

function makeEmptyUnassignedCell(weekStart: string): ProjectWorkloadUnassignedWeekCell {
  return {
    weekStart,
    openTasks: 0,
    blockedTasks: 0,
    estimatedMinutes: 0,
    storyPoints: 0,
    tasks: [],
  };
}

async function computeWorkloadSummaryData(
  ctx: QueryContext,
  input: ProjectWorkloadSummaryInput,
): Promise<ProjectWorkloadSummary> {
  const viewerUserId = userOf(ctx.actor);
    const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
    const horizon = input.horizon ?? '2w';
    const now = new Date();
    const today = zonedDate(timeZone, now.getTime());
    const anchorDate = input.weekStart ?? today;
    const weeks = buildWorkloadWeekBuckets(anchorDate, horizon);
    const startDate = weeks[0]!.weekStart;
    const endDate = weeks[weeks.length - 1]!.weekEnd;

    if (input.projectId !== undefined) {
      await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    }

    const visibleProjectRows = await ctx.trx
      .selectFrom('ludy_projects.project')
      .select(['id', 'name', 'status', 'visibility'])
      .where('org_id', '=', ctx.orgId)
      .where('is_template', '=', false)
      .orderBy('name', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const projects: ProjectWorkloadProjectOption[] = visibleProjectRows.map((p) => ({
      id: p.id,
      name: p.name,
      status: p.status as ProjectStatus,
      visibility: p.visibility as ProjectVisibility,
    }));

    let targetProjectIds: string[];
    if (input.projectId !== undefined) {
      targetProjectIds = [input.projectId];
    } else if (input.projectStatus !== undefined) {
      const allowed = new Set(input.projectStatus);
      targetProjectIds = projects.filter((p) => allowed.has(p.status)).map((p) => p.id);
    } else {
      targetProjectIds = projects.filter((p) => p.status !== 'archived').map((p) => p.id);
    }

    const [orgMembers, capacityRows, positionRows] = await Promise.all([
      loadOrgMembers(ctx.trx, ctx.orgId),
      ctx.trx
        .selectFrom('ludy_projects.member_capacity')
        .select(['user_id', 'weekly_minutes', 'max_active_tasks'])
        .where('org_id', '=', ctx.orgId)
        .execute(),
      ctx.trx
        .selectFrom('ludy_kernel.position')
        .select(['id', 'title', 'status', 'holder_user_id', 'holder_agent_id'])
        .where('org_id', '=', ctx.orgId)
        .orderBy('title', 'asc')
        .orderBy('id', 'asc')
        .execute(),
    ]);

    const hrAvailability = await fetchHrWorkloadAvailability(ctx, startDate, endDate);
    const hrSyncStatus: ProjectWorkloadHrSyncStatus =
      hrAvailability === null ? 'hr_unavailable' : hrAvailability.scope === 'org' ? 'synced' : 'self_only';
    const windowHolidays: ProjectWorkloadHoliday[] =
      hrAvailability !== null ? hrAvailability.holidays : listVietnamHolidaysInWindow(startDate, endDate);
    const holidayOnlyDateSet = new Set(windowHolidays.filter((h) => h.kind === 'holiday').map((h) => h.date));
    const leavesByUser = new Map<string, HrWorkloadApprovedLeave[]>();
    if (hrAvailability !== null) {
      for (const leave of hrAvailability.leaves) {
        const list = leavesByUser.get(leave.userId) ?? [];
        list.push(leave);
        leavesByUser.set(leave.userId, list);
      }
    }

    const memberIds = orgMembers.map((m) => m.userId);
    const orgMemberSet = new Set(memberIds);
    const agentIds = positionRows.map((p) => p.holder_agent_id).filter((id): id is string => id !== null);

    const [profiles, agentRows] = await Promise.all([
      memberProfilesMap(ctx.trx, memberIds),
      agentIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_kernel.agent')
            .select(['id', 'display_name'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', agentIds)
            .execute()
        : Promise.resolve([]),
    ]);

    const agentNames = new Map(agentRows.map((a) => [a.id, a.display_name]));
    const capacityByUser = new Map(capacityRows.map((r) => [r.user_id, r]));

    const positionMap = new Map(positionRows.map((p) => [p.id, p]));
    const positionsByUser = new Map<string, Array<{ id: string; title: string }>>();

    for (const p of positionRows) {
      if (p.holder_user_id !== null && p.status !== 'archived') {
        const list = positionsByUser.get(p.holder_user_id) ?? [];
        list.push({ id: p.id, title: p.title });
        positionsByUser.set(p.holder_user_id, list);
      }
    }

    let rawTasks: RawWorkloadTaskRow[] = [];
    let hiddenByEntityCount = 0;
    let timeRows: Array<{ user_id: string | null; started_at: Date | string; duration_minutes: number | null }> = [];

    if (targetProjectIds.length > 0) {
      const windowStartInstant = new Date(zonedInstant(timeZone, addLocalDays(startDate, -1), 0));
      const windowEndExclusiveInstant = new Date(zonedInstant(timeZone, addLocalDays(endDate, 2), 0));

      const [taskResult, hiddenResult, timeResult] = await Promise.all([
        sql<RawWorkloadTaskRow>`
          SELECT pt.project_id,
                 p.name AS project_name,
                 t.id,
                 t.title,
                 t.tainted,
                 t.status,
                 t.assignee_position_id,
                 pt.start_on::text AS start_on,
                 t.due,
                 pt.estimated_minutes,
                 pt.story_points,
                 t.revision,
                 (t.checkout_run_id IS NOT NULL AND t.lock_expires_at > pg_catalog.now()) AS checked_out,
                 COALESCE((
                   SELECT pg_catalog.count(*)::int
                     FROM ludy_projects.task_dependency d
                     JOIN ludy_kernel.task bt
                       ON bt.org_id = d.org_id AND bt.id = d.blocker_task_id
                    WHERE d.org_id = pt.org_id
                      AND d.project_id = pt.project_id
                      AND d.blocked_task_id = pt.task_id
                      AND bt.status NOT IN ('done', 'cancelled')
                 ), 0)::int AS open_blocker_count
            FROM ludy_projects.project_task pt
            JOIN ludy_projects.project p
              ON p.org_id = pt.org_id AND p.id = pt.project_id
            JOIN ludy_kernel.task t
              ON t.org_id = pt.org_id AND t.id = pt.task_id
           WHERE pt.org_id = ${ctx.orgId}::uuid
             AND pt.project_id = ANY(${targetProjectIds}::uuid[])
             AND NOT p.is_template
             AND t.status NOT IN ('done', 'cancelled')
           ORDER BY t.due ASC NULLS LAST, t.created_at ASC, t.id ASC
           LIMIT ${PROJECT_WORKLOAD_TASKS_LIMIT + 1}`.execute(ctx.trx),
        sql<{ n: number }>`
          SELECT pg_catalog.count(*)::int AS n
            FROM ludy_projects.project_task pt
           WHERE pt.org_id = ${ctx.orgId}::uuid
             AND pt.project_id = ANY(${targetProjectIds}::uuid[])
             AND NOT EXISTS (
               SELECT 1 FROM ludy_kernel.task t
                WHERE t.org_id = pt.org_id AND t.id = pt.task_id
             )`.execute(ctx.trx),
        sql<{ user_id: string | null; started_at: Date | string; duration_minutes: number | null }>`
          SELECT te.user_id, te.started_at, te.duration_minutes
            FROM ludy_projects.time_entry te
            LEFT JOIN ludy_kernel.task t
              ON t.org_id = te.org_id AND t.id = te.task_id
           WHERE te.org_id = ${ctx.orgId}::uuid
             AND te.project_id = ANY(${targetProjectIds}::uuid[])
             AND te.user_id IS NOT NULL
             AND te.duration_minutes IS NOT NULL
             AND te.started_at >= ${windowStartInstant}
             AND te.started_at < ${windowEndExclusiveInstant}
             AND (te.task_id IS NULL OR t.id IS NOT NULL)`.execute(ctx.trx),
      ]);

      rawTasks = taskResult.rows;
      hiddenByEntityCount = Number(hiddenResult.rows[0]?.n ?? 0);
      timeRows = timeResult.rows;
    }

    const truncated = rawTasks.length > PROJECT_WORKLOAD_TASKS_LIMIT;
    const taskPage = truncated ? rawTasks.slice(0, PROJECT_WORKLOAD_TASKS_LIMIT) : rawTasks;

    const usedPositionIds = new Set(
      taskPage.map((task) => task.assignee_position_id).filter((id): id is string => id !== null),
    );
    const seats: ProjectSeat[] = [];
    for (const p of positionRows) {
      if (p.status === 'archived' && !usedPositionIds.has(p.id)) continue;
      let holder: ProjectSeatHolder | null = null;
      if (p.holder_user_id !== null) {
        const prof = profiles.get(p.holder_user_id);
        holder = {
          type: 'user',
          userId: p.holder_user_id,
          displayName: prof?.displayName ?? null,
          email: prof?.email ?? null,
        };
      } else if (p.holder_agent_id !== null) {
        holder = {
          type: 'agent',
          agentId: p.holder_agent_id,
          name: agentNames.get(p.holder_agent_id) ?? null,
        };
      }
      seats.push({
        id: p.id,
        title: p.title,
        status: p.status as ProjectSeat['status'],
        onProject: true,
        holder,
      });
    }

    const canEditAnyCapacity = ctx.role === 'owner' || ctx.role === 'admin';
    const canEditOwnCapacity = ctx.role === 'owner' || ctx.role === 'admin' || ctx.role === 'member';
    const canWriteTasks = ctx.role === 'owner' || ctx.role === 'admin' || ctx.role === 'member';

    const memberRowByUser = new Map<string, ProjectWorkloadMemberRow>();
    const memberCellByUserWeek = new Map<string, Map<string, ProjectWorkloadCell>>();

    for (const m of orgMembers) {
      const prof = profiles.get(m.userId);
      const override = capacityByUser.get(m.userId);
      const held = positionsByUser.get(m.userId) ?? [];
      const baseWeeklyMinutes = override?.weekly_minutes ?? PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES;
      const memberLeaves = leavesByUser.get(m.userId) ?? [];
      const weekMap = new Map<string, ProjectWorkloadCell>();
      const cells = weeks.map((w) => {
        const availability = computeMemberWeekAvailability({
          weekStart: w.weekStart,
          baseWeeklyMinutes,
          holidays: windowHolidays,
          leaves: memberLeaves,
        });
        const cell = makeEmptyMemberCell(w.weekStart, availability.effectiveWeeklyMinutes);
        cell.holidayDays = availability.holidayDays;
        cell.holidayDates = availability.holidayDates;
        cell.leaveDays = availability.leaveDays;
        cell.leaveDates = availability.leaveDates;
        weekMap.set(w.weekStart, cell);
        return cell;
      });
      const row: ProjectWorkloadMemberRow = {
        userId: m.userId,
        role: m.role,
        displayName: prof?.displayName ?? null,
        email: prof?.email ?? null,
        positionIds: held.map((h) => h.id),
        positionTitles: held.map((h) => h.title),
        capacity: {
          weeklyMinutes: baseWeeklyMinutes,
          maxActiveTasks: override !== undefined ? override.max_active_tasks : PROJECT_WORKLOAD_DEFAULT_MAX_ACTIVE_TASKS,
          hasOverride: override !== undefined,
          canEdit: canEditAnyCapacity || (canEditOwnCapacity && m.userId === viewerUserId),
        },
        weeks: cells,
        overdue: {
          openTasks: 0,
          blockedTasks: 0,
          estimatedMinutes: 0,
          unestimatedTasks: 0,
          storyPoints: 0,
          tasks: [],
        },
        unscheduledCount: 0,
        unscheduledTasks: [],
      };
      memberRowByUser.set(m.userId, row);
      memberCellByUserWeek.set(m.userId, weekMap);
    }

    // Aggregate logged minutes from time_entry into member week cells.
    let loggedMinutesInWindow = 0;
    for (const entry of timeRows) {
      if (!entry.user_id || entry.duration_minutes === null) continue;
      const entryDate = zonedDate(timeZone, new Date(entry.started_at).getTime());
      if (entryDate < startDate || entryDate > endDate) continue;
      const wk = isoWeekStart(entryDate);
      const cell = memberCellByUserWeek.get(entry.user_id)?.get(wk);
      if (cell) {
        cell.loggedMinutes += entry.duration_minutes;
        loggedMinutesInWindow += entry.duration_minutes;
      }
    }

    const unassignedWeekMap = new Map<string, ProjectWorkloadUnassignedWeekCell>();
    const unassignedWeeks = weeks.map((w) => {
      const cell = makeEmptyUnassignedCell(w.weekStart);
      unassignedWeekMap.set(w.weekStart, cell);
      return cell;
    });
    const unassignedTasksList: ProjectWorkloadTaskItem[] = [];
    let unassignedOverdueCount = 0;
    let unassignedUnscheduledCount = 0;
    let unassignedBlockedCount = 0;
    let unassignedEstimatedMinutes = 0;
    let unassignedStoryPoints = 0;

    const unscheduledTasksList: ProjectWorkloadTaskItem[] = [];
    let unscheduledEstimatedMinutes = 0;

    const agentStripMap = new Map<string, ProjectWorkloadAgentStripItem>();

    let openTasksInWindow = 0;
    let overdueTasks = 0;
    let blockedTasks = 0;
    let estimatedMinutesInWindow = 0;
    let leaveConflictTasks = 0;
    let holidayConflictTasks = 0;

    for (const raw of taskPage) {
      const dueIso = raw.due === null ? null : new Date(raw.due).toISOString();
      const dueDate = dueIso === null ? null : zonedDate(timeZone, new Date(dueIso).getTime());
      // Intentional overlap: mid-week overdue tasks (startDate <= dueDate < today) remain in their current-week
      // capacity cell (`inWindow = true`, `weekKey !== null`) while also appearing in the Overdue column (`isOverdue = true`).
      const { isOverdue, inWindow, weekKey } = classifyWorkloadTaskSchedule(dueDate, today, startDate, endDate);
      const isBlocked = raw.open_blocker_count > 0 || raw.status === 'waiting';
      const pos = raw.assignee_position_id !== null ? positionMap.get(raw.assignee_position_id) : undefined;
      const activePos = pos && pos.status !== 'archived' ? pos : undefined;
      const assigneeUserId =
        activePos?.holder_user_id && orgMemberSet.has(activePos.holder_user_id) ? activePos.holder_user_id : null;
      const assigneeAgentId = activePos?.holder_agent_id ?? null;

      const assigneeLeaves = assigneeUserId !== null ? (leavesByUser.get(assigneeUserId) ?? []) : [];
      const onLeaveConflict =
        dueDate !== null && assigneeLeaves.some((leave) => dueDate >= leave.startOn && dueDate <= leave.endOn);
      const onHolidayConflict = dueDate !== null && holidayOnlyDateSet.has(dueDate);

      const item: ProjectWorkloadTaskItem = {
        id: raw.id,
        projectId: raw.project_id,
        projectName: raw.project_name,
        title: raw.title,
        tainted: raw.tainted,
        status: raw.status as ProjectWorkloadTaskItem['status'],
        assigneePositionId: raw.assignee_position_id,
        assigneeUserId,
        startOn: raw.start_on ? String(raw.start_on).slice(0, 10) : null,
        due: dueIso,
        dueDate,
        estimatedMinutes: raw.estimated_minutes,
        storyPoints: raw.story_points,
        openBlockerCount: raw.open_blocker_count,
        isBlocked,
        isOverdue,
        checkedOut: Boolean(raw.checked_out),
        revision: raw.revision,
        onLeaveConflict,
        onHolidayConflict,
      };

      if (isOverdue) overdueTasks += 1;
      if (isBlocked) blockedTasks += 1;

      if (inWindow) {
        openTasksInWindow += 1;
        estimatedMinutesInWindow += raw.estimated_minutes ?? 0;
        if (onLeaveConflict) leaveConflictTasks += 1;
        if (onHolidayConflict) holidayConflictTasks += 1;
      }
      if (dueDate === null) {
        unscheduledTasksList.push(item);
        unscheduledEstimatedMinutes += raw.estimated_minutes ?? 0;
      }

      if (assigneeUserId !== null) {
        const memberRow = memberRowByUser.get(assigneeUserId)!;
        if (isOverdue) {
          memberRow.overdue.openTasks += 1;
          if (isBlocked) memberRow.overdue.blockedTasks += 1;
          memberRow.overdue.estimatedMinutes += raw.estimated_minutes ?? 0;
          if (raw.estimated_minutes === null) memberRow.overdue.unestimatedTasks += 1;
          memberRow.overdue.storyPoints += raw.story_points ?? 0;
          memberRow.overdue.tasks.push(item);
        }
        if (dueDate === null) {
          memberRow.unscheduledCount += 1;
          memberRow.unscheduledTasks.push(item);
        } else if (weekKey !== null) {
          const cell = memberCellByUserWeek.get(assigneeUserId)?.get(weekKey);
          if (cell) {
            cell.openTasks += 1;
            if (raw.status === 'todo') cell.todoTasks += 1;
            else if (raw.status === 'in_progress') cell.inProgressTasks += 1;
            else if (raw.status === 'in_review') cell.inReviewTasks += 1;
            else if (raw.status === 'waiting') cell.waitingTasks += 1;
            if (isBlocked) cell.blockedTasks += 1;
            if (raw.estimated_minutes !== null) cell.estimatedMinutes += raw.estimated_minutes;
            else cell.unestimatedTasks += 1;
            cell.storyPoints += raw.story_points ?? 0;
            if (onLeaveConflict) cell.hasLeaveConflict = true;
            if (onHolidayConflict) cell.hasHolidayConflict = true;
            cell.tasks.push(item);
          }
        }
      } else if (assigneeAgentId !== null && pos) {
        let strip = agentStripMap.get(pos.id);
        if (!strip) {
          strip = {
            positionId: pos.id,
            positionTitle: pos.title,
            agentId: assigneeAgentId,
            agentName: agentNames.get(assigneeAgentId) ?? null,
            openTasks: 0,
            overdueCount: 0,
            blockedCount: 0,
            estimatedMinutes: 0,
            tasks: [],
          };
          agentStripMap.set(pos.id, strip);
        }
        strip.openTasks += 1;
        if (isOverdue) strip.overdueCount += 1;
        if (isBlocked) strip.blockedCount += 1;
        strip.estimatedMinutes += raw.estimated_minutes ?? 0;
        strip.tasks.push(item);
      } else {
        unassignedTasksList.push(item);
        if (isOverdue) unassignedOverdueCount += 1;
        if (dueDate === null) unassignedUnscheduledCount += 1;
        if (isBlocked) unassignedBlockedCount += 1;
        unassignedEstimatedMinutes += raw.estimated_minutes ?? 0;
        unassignedStoryPoints += raw.story_points ?? 0;
        if (weekKey !== null) {
          const cell = unassignedWeekMap.get(weekKey);
          if (cell) {
            cell.openTasks += 1;
            if (isBlocked) cell.blockedTasks += 1;
            cell.estimatedMinutes += raw.estimated_minutes ?? 0;
            cell.storyPoints += raw.story_points ?? 0;
            cell.tasks.push(item);
          }
        }
      }
    }

    let overloadedMembersCount = 0;
    let overloadedCellsCount = 0;
    const members: ProjectWorkloadMemberRow[] = [];

    for (const m of orgMembers) {
      const row = memberRowByUser.get(m.userId)!;
      let memberOverloaded = false;
      for (const cell of row.weeks) {
        const status = computeOverloadState(cell.estimatedMinutes, cell.openTasks, {
          weeklyMinutes: cell.effectiveWeeklyMinutes,
          maxActiveTasks: row.capacity.maxActiveTasks,
        });
        cell.overloaded = status.overloaded;
        cell.overloadReasons = status.overloadReasons;
        cell.utilizationPct = computeWorkloadUtilizationPct(cell.estimatedMinutes, cell.effectiveWeeklyMinutes);
        cell.heatBand = classifyWorkloadHeatBand({
          estimatedMinutes: cell.estimatedMinutes,
          effectiveWeeklyMinutes: cell.effectiveWeeklyMinutes,
          openTasks: cell.openTasks,
          maxActiveTasks: row.capacity.maxActiveTasks,
          overloaded: status.overloaded,
          utilizationPct: cell.utilizationPct,
        });
        cell.projectBreakdown = computeCellProjectBreakdown(cell.tasks);
        if (status.overloaded) {
          overloadedCellsCount += 1;
          memberOverloaded = true;
        }
      }
      if (memberOverloaded) overloadedMembersCount += 1;
      members.push(row);
    }

    members.sort((a, b) => {
      const aLabel = (a.displayName ?? a.email ?? a.userId).toLowerCase();
      const bLabel = (b.displayName ?? b.email ?? b.userId).toLowerCase();
      return aLabel.localeCompare(bLabel) || a.userId.localeCompare(b.userId);
    });

    const aiAgents = [...agentStripMap.values()].sort(
      (a, b) => a.positionTitle.localeCompare(b.positionTitle) || a.positionId.localeCompare(b.positionId),
    );

    return {
      timeZone,
      today,
      horizon,
      window: {
        startDate,
        endDate,
        weeks,
        holidays: windowHolidays,
      },
      hrSyncStatus,
      defaults: {
        weeklyMinutes: PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES,
        maxActiveTasks: PROJECT_WORKLOAD_DEFAULT_MAX_ACTIVE_TASKS,
      },
      canEditAnyCapacity,
      canEditOwnCapacity,
      canWriteTasks,
      viewerUserId,
      projects,
      seats,
      members,
      unassigned: {
        totalOpenTasks: unassignedTasksList.length,
        overdueCount: unassignedOverdueCount,
        unscheduledCount: unassignedUnscheduledCount,
        blockedCount: unassignedBlockedCount,
        estimatedMinutes: unassignedEstimatedMinutes,
        storyPoints: unassignedStoryPoints,
        weeks: unassignedWeeks,
        tasks: unassignedTasksList,
      },
      unscheduled: {
        totalCount: unscheduledTasksList.length,
        unassignedCount: unassignedUnscheduledCount,
        estimatedMinutes: unscheduledEstimatedMinutes,
        tasks: unscheduledTasksList,
      },
      aiAgents,
      totals: {
        membersCount: members.length,
        overloadedMembersCount,
        overloadedCellsCount,
        openTasksInWindow,
        overdueTasks,
        blockedTasks,
        unassignedTasks: unassignedTasksList.length,
        unscheduledTasks: unscheduledTasksList.length,
        estimatedMinutesInWindow,
        loggedMinutesInWindow,
        hiddenByEntityCount,
        leaveConflictTasks,
        holidayConflictTasks,
      },
      truncated,
    };
}

export const projectWorkloadSummary = defineQuery({
  name: 'projects.workload.summary',
  input: zProjectWorkloadSummaryInput,
  access: READERS,
  handler: (ctx, input): Promise<ProjectWorkloadSummary> => computeWorkloadSummaryData(ctx, input),
});

export const PROJECT_WORKLOAD_CSV_HEADERS = [
  'Thành viên',
  'Vai trò',
  'Vị trí',
  'Tuần',
  'Từ ngày',
  'Đến ngày',
  'Định mức (giờ)',
  'Định mức khả dụng (giờ)',
  'Ngày lễ',
  'Ngày nghỉ phép',
  'Giới hạn việc mở',
  'Việc đang mở',
  'Cần làm',
  'Đang làm',
  'Chờ duyệt',
  'Đang chờ',
  'Bị chặn',
  'Quá hạn',
  'Chưa xếp lịch',
  'Ước lượng (giờ)',
  'Đã ghi (giờ)',
  'Điểm',
  'Trạng thái tải',
  'Công việc',
] as const;

/** Builds a UTF-8 BOM + RFC 4180 formula-safe CSV export from a caller-scoped workload summary. */
export function buildWorkloadCsv(summary: ProjectWorkloadSummary): ProjectWorkloadExportCsvResult {
  const csvLines: string[] = [];

  for (const member of summary.members) {
    const memberLabel = member.displayName ?? member.email ?? member.userId;
    const positionsLabel = member.positionTitles.join('; ');
    const capHours = computeTimeHoursString(member.capacity.weeklyMinutes);
    const maxTasks = member.capacity.maxActiveTasks === null ? '' : String(member.capacity.maxActiveTasks);

    summary.window.weeks.forEach((week, idx) => {
      const cell = member.weeks[idx] ?? makeEmptyMemberCell(week.weekStart, member.capacity.weeklyMinutes);
      const taskTitles = cell.tasks.map((t) => t.title).join('; ');
      const overloadLabel = cell.overloaded ? 'Quá tải' : 'Bình thường';

      csvLines.push(
        [
          memberLabel,
          member.role,
          positionsLabel,
          `Tuần ${week.isoWeek} (${week.isoYear})`,
          week.weekStart,
          week.weekEnd,
          capHours,
          computeTimeHoursString(cell.effectiveWeeklyMinutes),
          String(cell.holidayDays),
          String(cell.leaveDays),
          maxTasks,
          String(cell.openTasks),
          String(cell.todoTasks),
          String(cell.inProgressTasks),
          String(cell.inReviewTasks),
          String(cell.waitingTasks),
          String(cell.blockedTasks),
          String(idx === 0 ? member.overdue.openTasks : 0),
          String(idx === 0 ? member.unscheduledCount : 0),
          computeTimeHoursString(cell.estimatedMinutes),
          computeTimeHoursString(cell.loggedMinutes),
          String(cell.storyPoints),
          overloadLabel,
          taskTitles,
        ]
          .map(projectTimeCsvCell)
          .join(','),
      );
    });
  }

  summary.window.weeks.forEach((week, idx) => {
    const cell = summary.unassigned.weeks[idx];
    if (!cell || cell.openTasks === 0) return;
    csvLines.push(
      [
        'Chưa giao',
        '',
        '',
        `Tuần ${week.isoWeek} (${week.isoYear})`,
        week.weekStart,
        week.weekEnd,
        '',
        '',
        '',
        '',
        '',
        String(cell.openTasks),
        '',
        '',
        '',
        '',
        String(cell.blockedTasks),
        String(idx === 0 ? summary.unassigned.overdueCount : 0),
        String(idx === 0 ? summary.unassigned.unscheduledCount : 0),
        computeTimeHoursString(cell.estimatedMinutes),
        '0.00',
        String(cell.storyPoints),
        'Chưa giao',
        cell.tasks.map((t) => t.title).join('; '),
      ]
        .map(projectTimeCsvCell)
        .join(','),
    );
  });

  const outsideWindowUnassigned = summary.unassigned.tasks.filter(
    (t) => t.dueDate === null || t.dueDate < summary.window.startDate || t.dueDate > summary.window.endDate,
  );
  if (outsideWindowUnassigned.length > 0) {
    csvLines.push(
      [
        'Chưa giao (Ngoài khung / Chưa xếp lịch)',
        '',
        '',
        '',
        summary.window.startDate,
        summary.window.endDate,
        '',
        '',
        '',
        '',
        '',
        String(outsideWindowUnassigned.length),
        '',
        '',
        '',
        '',
        String(outsideWindowUnassigned.filter((t) => t.isBlocked).length),
        String(outsideWindowUnassigned.filter((t) => t.isOverdue).length),
        String(outsideWindowUnassigned.filter((t) => t.dueDate === null).length),
        computeTimeHoursString(outsideWindowUnassigned.reduce((acc, t) => acc + (t.estimatedMinutes ?? 0), 0)),
        '0.00',
        String(outsideWindowUnassigned.reduce((acc, t) => acc + (t.storyPoints ?? 0), 0)),
        'Chưa giao',
        outsideWindowUnassigned.map((t) => t.title).join('; '),
      ]
        .map(projectTimeCsvCell)
        .join(','),
    );
  }

  const filename = `ludy-khoi-luong-${summary.window.startDate}-${summary.window.endDate}.csv`;
  const csv = `\uFEFF${[PROJECT_WORKLOAD_CSV_HEADERS.map(projectTimeCsvCell).join(','), ...csvLines].join('\r\n')}\r\n`;

  return {
    filename,
    csv,
    rowCount: csvLines.length,
    truncated: summary.truncated,
  };
}

export const projectWorkloadExportCsv = defineQuery({
  name: 'projects.workload.export_csv',
  input: zProjectWorkloadExportCsvInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectWorkloadExportCsvResult> => {
    const summary = await computeWorkloadSummaryData(ctx, input);
    return buildWorkloadCsv(summary);
  },
});

const WORKLOAD_ASSIST_MEMBERS_LIMIT = 30;
const WORKLOAD_ASSIST_SEATS_LIMIT = 50;
const WORKLOAD_ASSIST_TASKS_LIMIT = 40;

export interface ProjectWorkloadRebalanceAssistSource {
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  today: string;
  window: {
    startDate: string;
    endDate: string;
    weeks: ReadonlyArray<{ weekStart: string; weekEnd: string; isoWeek: number; holidayDates?: string[] }>;
  };
  holidayDates?: string[];
  members: Array<{
    userId: string;
    label: string;
    weeklyMinutes: number;
    maxActiveTasks: number | null;
    overdueCount: number;
    weeks: Array<{
      weekStart: string;
      weekEnd: string;
      isoWeek: number;
      effectiveWeeklyMinutes?: number;
      holidayDates?: string[];
      leaveDates?: string[];
      openTasks: number;
      estimatedMinutes: number;
      remainingMinutes: number;
      overloaded: boolean;
    }>;
  }>;
  seats: Array<{
    positionId: string;
    userId: string;
    label: string;
    remainingMinutes: number;
  }>;
  tasks: Array<{
    taskId: string;
    projectId: string;
    projectName: string;
    title: string;
    tainted: boolean;
    status: string;
    assigneePositionId: string | null;
    assigneeUserId: string | null;
    dueDate: string | null;
    estimatedMinutes: number | null;
    openBlockerCount: number;
    isOverdue: boolean;
    onLeaveConflict?: boolean;
    onHolidayConflict?: boolean;
    revision: number;
  }>;
}

export const projectWorkloadRebalanceAssistSource = defineQuery({
  name: 'projects.workload.rebalance_assist_source',
  input: zProjectWorkloadSummaryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectWorkloadRebalanceAssistSource> => {
    userOf(ctx.actor);
    if (ctx.role === 'viewer') {
      if (input.projectId !== undefined) {
        await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
      }
      const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
      const horizon = input.horizon ?? '2w';
      const today = zonedDate(timeZone, Date.now());
      const anchorDate = input.weekStart ?? today;
      const weeks = buildWorkloadWeekBuckets(anchorDate, horizon);
      return {
        aiAllowed: false,
        aiStopped: false,
        aiBudgetSpent: false,
        today,
        window: {
          startDate: weeks[0]!.weekStart,
          endDate: weeks[weeks.length - 1]!.weekEnd,
          weeks: weeks.map((w) => ({
            weekStart: w.weekStart,
            weekEnd: w.weekEnd,
            isoWeek: w.isoWeek,
            holidayDates: [],
          })),
        },
        holidayDates: [],
        members: [],
        seats: [],
        tasks: [],
      };
    }

    const [summary, meta] = await Promise.all([
      computeWorkloadSummaryData(ctx, input),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const archivedProjects = new Set(summary.projects.filter((p) => p.status === 'archived').map((p) => p.id));
    const memberByUserId = new Map(summary.members.map((m) => [m.userId, m]));

    const members = summary.members.slice(0, WORKLOAD_ASSIST_MEMBERS_LIMIT).map((m) => ({
      userId: m.userId,
      label: (m.displayName ?? m.email ?? m.userId).slice(0, 120),
      weeklyMinutes: m.capacity.weeklyMinutes,
      maxActiveTasks: m.capacity.maxActiveTasks,
      overdueCount: m.overdue.openTasks,
      weeks: summary.window.weeks.map((wk, idx) => {
        const cell = m.weeks[idx] ?? makeEmptyMemberCell(wk.weekStart, m.capacity.weeklyMinutes);
        return {
          weekStart: wk.weekStart,
          weekEnd: wk.weekEnd,
          isoWeek: wk.isoWeek,
          effectiveWeeklyMinutes: cell.effectiveWeeklyMinutes,
          holidayDates: cell.holidayDates,
          leaveDates: cell.leaveDates,
          openTasks: cell.openTasks,
          estimatedMinutes: cell.estimatedMinutes,
          remainingMinutes: Math.max(0, cell.effectiveWeeklyMinutes - cell.estimatedMinutes),
          overloaded: cell.overloaded,
        };
      }),
    }));

    const seats = summary.seats
      .filter((s) => s.status !== 'archived' && s.holder?.type === 'user')
      .slice(0, WORKLOAD_ASSIST_SEATS_LIMIT)
      .map((s) => {
        const holder = s.holder as Extract<ProjectSeatHolder, { type: 'user' }>;
        const m = memberByUserId.get(holder.userId);
        const holderLabel = holder.displayName ?? holder.email ?? holder.userId;
        const weekRemaining =
          m && m.weeks.length > 0
            ? Math.max(...m.weeks.map((w) => Math.max(0, w.effectiveWeeklyMinutes - w.estimatedMinutes)))
            : PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES;
        return {
          positionId: s.id,
          userId: holder.userId,
          label: `${s.title} (${holderLabel})`.slice(0, 120),
          remainingMinutes: weekRemaining,
        };
      });

    const candidateMap = new Map<string, ProjectWorkloadTaskItem>();
    const pushCandidate = (task: ProjectWorkloadTaskItem) => {
      if (candidateMap.size >= WORKLOAD_ASSIST_TASKS_LIMIT) return;
      if (archivedProjects.has(task.projectId)) return;
      if (task.checkedOut) return;
      if (!candidateMap.has(task.id)) candidateMap.set(task.id, task);
    };

    for (const m of summary.members) {
      for (const cell of m.weeks) {
        if (cell.overloaded || cell.hasLeaveConflict) {
          for (const task of cell.tasks) pushCandidate(task);
        }
      }
    }
    for (const m of summary.members) {
      for (const task of m.overdue.tasks) pushCandidate(task);
    }
    for (const task of summary.unassigned.tasks) pushCandidate(task);
    for (const m of summary.members) {
      for (const cell of m.weeks) {
        for (const task of cell.tasks) pushCandidate(task);
      }
      for (const task of m.unscheduledTasks) pushCandidate(task);
    }

    return {
      aiAllowed: true,
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
      today: summary.today,
      window: {
        startDate: summary.window.startDate,
        endDate: summary.window.endDate,
        weeks: summary.window.weeks.map((w) => ({
          weekStart: w.weekStart,
          weekEnd: w.weekEnd,
          isoWeek: w.isoWeek,
          holidayDates: computeWeekWorkingCalendar(w.weekStart, summary.window.holidays).holidayDates,
        })),
      },
      holidayDates: summary.window.holidays.filter((h) => h.kind === 'holiday').map((h) => h.date),
      members,
      seats,
      tasks: [...candidateMap.values()].map((t) => ({
        taskId: t.id,
        projectId: t.projectId,
        projectName: t.projectName.slice(0, 120),
        title: t.title.slice(0, 200),
        tainted: t.tainted,
        status: t.status,
        assigneePositionId: t.assigneePositionId,
        assigneeUserId: t.assigneeUserId,
        dueDate: t.dueDate,
        estimatedMinutes: t.estimatedMinutes,
        openBlockerCount: t.openBlockerCount,
        isOverdue: t.isOverdue,
        onLeaveConflict: t.onLeaveConflict,
        onHolidayConflict: t.onHolidayConflict,
        revision: t.revision,
      })),
    };
  },
});

export const projectCapacityUpsert = defineCommand({
  name: 'projects.capacity.upsert',
  input: zProjectCapacityUpsertInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'member_capacity', [
      'org_id',
      'user_id',
      'weekly_minutes',
      'max_active_tasks',
      'updated_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<ProjectCapacityUpsertResult> => {
    const actorUserId = userOf(ctx.actor);
    if (ctx.role !== 'owner' && ctx.role !== 'admin' && input.userId !== actorUserId) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn chỉ có thể chỉnh sửa định mức tuần của chính mình');
    }
    await assertOrgMembers(ctx.trx, ctx.orgId, [input.userId]);

    const row = await ctx.trx
      .insertInto('ludy_projects.member_capacity')
      .values({
        org_id: ctx.orgId,
        user_id: input.userId,
        weekly_minutes: input.weeklyMinutes,
        max_active_tasks: input.maxActiveTasks,
        updated_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'user_id']).doUpdateSet({
          weekly_minutes: input.weeklyMinutes,
          max_active_tasks: input.maxActiveTasks,
          updated_by: actorUserId,
          updated_at: ctx.now,
        }),
      )
      .returning(['user_id', 'weekly_minutes', 'max_active_tasks', 'updated_at'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      targetUserId: row.user_id,
      weeklyMinutes: row.weekly_minutes,
      maxActiveTasks: row.max_active_tasks,
    });
    await ctx.emit('projects.capacity.updated', {
      userId: row.user_id,
      weeklyMinutes: row.weekly_minutes,
      maxActiveTasks: row.max_active_tasks,
    });

    return {
      userId: row.user_id,
      weeklyMinutes: row.weekly_minutes,
      maxActiveTasks: row.max_active_tasks,
      hasOverride: true,
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  },
});

export const projectTaskSetEstimate = defineCommand({
  name: 'projects.task.set_estimate',
  input: zProjectTaskSetEstimateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_task', ['estimated_minutes'])],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectTaskSetEstimateResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    await assertProjectTaskMutable(ctx.trx, ctx.orgId, project.id, input.taskId, ctx.now);

    const currentRow = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(['estimated_minutes'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('task_id', '=', input.taskId)
      .forUpdate()
      .executeTakeFirst();
    if (!currentRow) throw taskNotFound();
    if (
      input.expectedEstimatedMinutes !== undefined &&
      currentRow.estimated_minutes !== input.expectedEstimatedMinutes
    ) {
      throw staleTaskRevisionError({ estimatedMinutes: currentRow.estimated_minutes });
    }

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_task')
      .set({ estimated_minutes: input.estimatedMinutes })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('task_id', '=', input.taskId)
      .returning('task_id')
      .executeTakeFirst();
    if (!updated) throw taskNotFound();

    ctx.audit({ projectId: project.id, taskId: input.taskId, estimatedMinutes: input.estimatedMinutes });
    await ctx.emit('projects.task.estimate_updated', {
      projectId: project.id,
      taskId: input.taskId,
      estimatedMinutes: input.estimatedMinutes,
    });
    return { projectId: project.id, taskId: input.taskId, estimatedMinutes: input.estimatedMinutes };
  },
});

async function applyWorkloadRebalanceMove(
  ctx: CommandContext,
  move: ProjectWorkloadRebalanceInput,
): Promise<ProjectWorkloadRebalanceResult> {
  const visibleLink = await ctx.trx
    .selectFrom('ludy_projects.project_task as pt')
    .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
    .select(['pt.task_id', 'pt.estimated_minutes', 't.assignee_position_id', 't.due', 't.revision'])
    .where('pt.org_id', '=', ctx.orgId)
    .where('pt.project_id', '=', move.projectId)
    .where('pt.task_id', '=', move.taskId)
    .forUpdate()
    .executeTakeFirst();
  if (!visibleLink) throw taskNotFound();

  if (
    move.expectedEstimatedMinutes !== undefined &&
    visibleLink.estimated_minutes !== move.expectedEstimatedMinutes
  ) {
    throw staleTaskRevisionError({
      revision: visibleLink.revision,
      estimatedMinutes: visibleLink.estimated_minutes,
    });
  }

  let nextRevision = visibleLink.revision;
  if (move.assigneePositionId !== undefined || move.due !== undefined) {
    const normalizedDue =
      move.due === undefined ? undefined : move.due === null ? null : new Date(move.due).toISOString();
    const updated = await ctx.run<{ taskId: string; revision: number }>('kernel.task.update', {
      id: move.taskId,
      ...(move.assigneePositionId !== undefined ? { assigneePositionId: move.assigneePositionId } : {}),
      ...(normalizedDue !== undefined ? { due: normalizedDue } : {}),
      ...(move.expectedRevision !== undefined ? { expectedRevision: move.expectedRevision } : {}),
    });
    nextRevision = updated.revision;
  } else if (move.expectedRevision !== undefined && visibleLink.revision !== move.expectedRevision) {
    throw staleTaskRevisionError({ revision: visibleLink.revision });
  }

  if (move.estimatedMinutes !== undefined) {
    await assertProjectTaskMutable(ctx.trx, ctx.orgId, move.projectId, move.taskId, ctx.now);
    const updated = await ctx.trx
      .updateTable('ludy_projects.project_task')
      .set({ estimated_minutes: move.estimatedMinutes })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', move.projectId)
      .where('task_id', '=', move.taskId)
      .returning('task_id')
      .executeTakeFirst();
    if (!updated) throw taskNotFound();
  }

  const latest = await ctx.trx
    .selectFrom('ludy_projects.project_task as pt')
    .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
    .select(['t.assignee_position_id', 't.due', 't.revision', 'pt.estimated_minutes'])
    .where('pt.org_id', '=', ctx.orgId)
    .where('pt.project_id', '=', move.projectId)
    .where('pt.task_id', '=', move.taskId)
    .executeTakeFirstOrThrow();

  await ctx.emit('projects.workload.rebalanced', {
    projectId: move.projectId,
    taskId: move.taskId,
    assigneePositionId: latest.assignee_position_id,
  });

  return {
    projectId: move.projectId,
    taskId: move.taskId,
    revision: Math.max(nextRevision, latest.revision),
    assigneePositionId: latest.assignee_position_id,
    due: latest.due === null ? null : new Date(latest.due).toISOString(),
    estimatedMinutes: latest.estimated_minutes,
  };
}

export const projectWorkloadRebalance = defineCommand({
  name: 'projects.workload.rebalance',
  input: zProjectWorkloadRebalanceInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: delegates assigneePositionId/due changes to kernel.task.update via ctx.run, preserving TASK_CHECKED_OUT,
  // POSITION_ARCHIVED, OUTSIDE_LEGAL_ENTITY, and kernel.task.assigned notifications (human-only command).
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectWorkloadRebalanceResult> => {
    userOf(ctx.actor);
    const preview = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(preview);
    if (input.assigneePositionId !== undefined) {
      await lockChartChanges(ctx);
    }
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const result = await applyWorkloadRebalanceMove(ctx, { ...input, projectId: project.id });
    ctx.audit({
      projectId: result.projectId,
      taskId: result.taskId,
      assigneePositionId: result.assigneePositionId,
      due: result.due,
      estimatedMinutes: result.estimatedMinutes,
    });
    return result;
  },
});

export const projectWorkloadRebalanceBatch = defineCommand({
  name: 'projects.workload.rebalance_batch',
  input: zProjectWorkloadRebalanceBatchInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: delegates assigneePositionId/due changes to kernel.task.update via ctx.run inside a single
  // atomic DB transaction, preserving TASK_CHECKED_OUT, POSITION_ARCHIVED, OUTSIDE_LEGAL_ENTITY, CAS, and notifications.
  target: (input) => {
    const projectIds = new Set(input.moves.map((m) => m.projectId.toLowerCase()));
    if (projectIds.size === 1) {
      return { type: 'projects.project', id: input.moves[0]!.projectId };
    }
    return null;
  },
  handler: async (ctx, input): Promise<ProjectWorkloadRebalanceBatchResult> => {
    userOf(ctx.actor);

    const projectIdByLower = new Map<string, string>();
    for (const move of input.moves) {
      const lower = move.projectId.toLowerCase();
      if (!projectIdByLower.has(lower)) projectIdByLower.set(lower, move.projectId);
    }
    const sortedProjectIds = [...projectIdByLower.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, original]) => original);
    // Verify caller visibility and non-archived status on every referenced project before acquiring org-chart locks.
    for (const projectId of sortedProjectIds) {
      const preview = await loadProject(ctx.trx, ctx.orgId, projectId, false);
      assertNotArchived(preview);
    }

    if (input.moves.some((m) => m.assigneePositionId !== undefined)) {
      await lockChartChanges(ctx);
    }

    // Lock every referenced project in deterministic sorted order to avoid cross-project deadlocks.
    for (const projectId of sortedProjectIds) {
      const project = await loadProject(ctx.trx, ctx.orgId, projectId, true);
      assertNotArchived(project);
    }

    // Lock and apply each move in deterministic sorted taskId order; any failure rolls back the entire transaction.
    const sortedMoves = [...input.moves].sort((a, b) => {
      const ka = a.taskId.toLowerCase();
      const kb = b.taskId.toLowerCase();
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    const resultByTaskId = new Map<string, ProjectWorkloadRebalanceResult>();
    for (const move of sortedMoves) {
      const result = await applyWorkloadRebalanceMove(ctx, move);
      resultByTaskId.set(move.taskId.toLowerCase(), result);
    }

    const results = input.moves.map((move) => resultByTaskId.get(move.taskId.toLowerCase())!);
    ctx.audit({
      appliedCount: results.length,
      projectIds: sortedProjectIds,
      taskIds: results.map((r) => r.taskId),
      moves: results.map((r) => ({
        projectId: r.projectId,
        taskId: r.taskId,
        assigneePositionId: r.assigneePositionId,
        due: r.due,
        estimatedMinutes: r.estimatedMinutes,
      })),
    });

    return {
      appliedCount: results.length,
      results,
    };
  },
});

export const projectsWorkloadCommands = [
  projectCapacityUpsert,
  projectTaskSetEstimate,
  projectWorkloadRebalance,
  projectWorkloadRebalanceBatch,
];

export const projectsWorkloadQueries = [
  projectWorkloadSummary,
  projectWorkloadExportCsv,
  projectWorkloadRebalanceAssistSource,
];
