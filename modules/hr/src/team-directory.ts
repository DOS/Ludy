// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7B (#5379): team absence calendar ("Who's Out"), visual org chart,
// RBAC-safe internal directory, upcoming birthdays/anniversaries, and Ly absence coverage snapshot.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { memberProfiles } from '@ludy/kernel';
import {
  HR_TEAM_ABSENCE_MAX_SPAN_DAYS,
  vietnamToday,
  zHrAbsenceCoverageAsk,
  zHrAbsenceCoverageAudit,
  zHrTeamAbsencesAsk,
  zHrTeamCelebrationsAsk,
  zHrTeamDirectoryAsk,
  zHrTeamOrgChartAsk,
  type HrAbsenceCarryoverEntry,
  type HrAbsenceCarryoverSnapshot,
  type HrAbsenceCoverageAsk,
  type HrAbsenceCoverageAudit,
  type HrAbsenceCoverageDepartment,
  type HrAbsenceCoverageEntry,
  type HrAbsenceCoverageSnapshot,
  type HrAbsenceOverlap,
  type HrOrgChartDepartment,
  type HrPayFunction,
  type HrTeamAbsenceItem,
  type HrTeamAbsencesResult,
  type HrTeamCelebrationItem,
  type HrTeamCelebrationsResult,
  type HrTeamDirectoryMember,
  type HrTeamDirectoryResult,
  type HrTeamOrgChartResult,
  type HrTenureBucket,
} from '@ludy/kernel-contract';
import { computeCarryoverQ1Expiry, diffCalendarDays, money, parseIsoCalendarDate, toMoney } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { memberLabel, userOf } from './employees.ts';
import { loadTakenDaysBeforeExpiryByEntry } from './leave-carryover.ts';
import { isoDate } from './payroll-dates.ts';

const STAFF_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];

const selfNotLinked = () =>
  new DomainError('HR_SELF_NOT_LINKED', 403, 'Tài khoản của bạn chưa được liên kết với hồ sơ nhân viên nào');

function addDaysLocalDate(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

interface RawDirectoryRow {
  id: string;
  legal_entity_id: string;
  display_name: string;
  job_title: string | null;
  department_id: string | null;
  department_name: string | null;
  user_id: string | null;
  started_on: Date | string | null;
}

interface RawOrgChartDeptRow {
  id: string;
  legal_entity_id: string;
  name: string;
  code: string | null;
  pay_function: string;
  manager_user_id: string | null;
  active_employees: number;
}

interface RawAbsenceRow {
  request_id: string;
  source: string;
  legal_entity_id: string;
  employee_id: string;
  employee_name: string;
  department_id: string | null;
  department_name: string | null;
  start_on: Date | string;
  end_on: Date | string;
  days: string;
}

interface RawCelebrationRow {
  employee_id: string;
  display_name: string;
  department_id: string | null;
  department_name: string | null;
  kind: string;
  day_month: string;
  occurrence_date: Date | string;
  years_of_service: number | null;
}

export function tenureBucketFor(startedOn: string | null, todayVn: string): HrTenureBucket {
  if (!startedOn || startedOn > todayVn) return 'unknown';
  const startYear = Number(startedOn.slice(0, 4));
  const todayYear = Number(todayVn.slice(0, 4));
  let completedYears = todayYear - startYear;
  if (todayVn.slice(5, 10) < startedOn.slice(5, 10)) {
    completedYears -= 1;
  }
  if (completedYears < 1) return 'under_1y';
  if (completedYears < 3) return '1_to_3y';
  if (completedYears < 5) return '3_to_5y';
  return '5y_plus';
}

async function assertTeamVisibility(
  trx: QueryContext['trx'],
  orgId: string,
  legalEntityId: string | null,
): Promise<void> {
  const { rows } = await sql<{ allowed: boolean }>`
    SELECT ludy_hr.has_team_visibility(${orgId}::uuid, ${legalEntityId}::uuid) AS allowed
  `.execute(trx);
  if (!rows[0]?.allowed) {
    throw selfNotLinked();
  }
}

async function loadDirectoryRows(
  trx: QueryContext['trx'],
  orgId: string,
  legalEntityId: string | null,
): Promise<RawDirectoryRow[]> {
  const { rows } = await sql<RawDirectoryRow>`
    SELECT id, legal_entity_id, display_name, job_title, department_id, department_name, user_id, started_on
      FROM ludy_hr.team_directory_list(${orgId}::uuid, ${legalEntityId}::uuid)
  `.execute(trx);
  return rows;
}

async function loadOrgChartDeptRows(
  trx: QueryContext['trx'],
  orgId: string,
  legalEntityId: string | null,
): Promise<RawOrgChartDeptRow[]> {
  const { rows } = await sql<RawOrgChartDeptRow>`
    SELECT id, legal_entity_id, name, code, pay_function, manager_user_id, active_employees
      FROM ludy_hr.team_org_chart_departments(${orgId}::uuid, ${legalEntityId}::uuid)
  `.execute(trx);
  return rows;
}

function hydrateDirectoryMembers(
  rows: readonly RawDirectoryRow[],
  profiles: ReadonlyMap<string, { userId: string; email: string; displayName: string | null }>,
  managerUserIds: ReadonlySet<string>,
  todayVn: string,
): HrTeamDirectoryMember[] {
  return rows.map((r) => {
    const startedOn = r.started_on === null ? null : isoDate(r.started_on);
    const workEmail = r.user_id ? (profiles.get(r.user_id)?.email ?? null) : null;
    return {
      id: r.id,
      legalEntityId: r.legal_entity_id,
      displayName: r.display_name,
      jobTitle: r.job_title,
      departmentId: r.department_id,
      departmentName: r.department_name,
      workEmail,
      startedOn,
      tenureBucket: tenureBucketFor(startedOn, todayVn),
      isManager: r.user_id !== null && managerUserIds.has(r.user_id),
    };
  });
}

export async function loadApprovedAbsencesInRange(
  trx: QueryContext['trx'],
  orgId: string,
  startOn: string,
  endOn: string,
  legalEntityId: string | null = null,
  departmentId: string | null = null,
): Promise<HrTeamAbsenceItem[]> {
  const { rows } = await sql<RawAbsenceRow>`
    SELECT request_id, source, legal_entity_id, employee_id, employee_name,
           department_id, department_name, start_on, end_on, days
      FROM ludy_hr.team_approved_absences(
        ${orgId}::uuid,
        ${startOn}::date,
        ${endOn}::date,
        ${legalEntityId}::uuid,
        ${departmentId}::uuid
      )
  `.execute(trx);

  return rows.map((r) => ({
    requestId: r.request_id,
    source: r.source === 'trip' ? 'trip' : 'leave',
    legalEntityId: r.legal_entity_id,
    employeeId: r.employee_id,
    employeeName: r.employee_name,
    departmentId: r.department_id,
    departmentName: r.department_name,
    startOn: isoDate(r.start_on),
    endOn: isoDate(r.end_on),
    days: r.days,
  }));
}

export async function loadUpcomingCelebrations(
  trx: QueryContext['trx'],
  orgId: string,
  todayVn: string,
  windowDays: number,
): Promise<HrTeamCelebrationItem[]> {
  const { rows } = await sql<RawCelebrationRow>`
    SELECT employee_id, display_name, department_id, department_name, kind, day_month, occurrence_date, years_of_service
      FROM ludy_hr.team_celebrations_upcoming(${orgId}::uuid, ${todayVn}::date, ${windowDays}::integer)
  `.execute(trx);

  return rows.map((r) => ({
    employeeId: r.employee_id,
    displayName: r.display_name,
    departmentId: r.department_id,
    departmentName: r.department_name,
    kind: r.kind === 'anniversary' ? 'anniversary' : 'birthday',
    dayMonth: r.day_month,
    occurrenceDate: isoDate(r.occurrence_date),
    yearsOfService: r.kind === 'anniversary' ? r.years_of_service : null,
  }));
}

/**
 * Computes department teammate overlaps for pending leave/trip approval views so managers
 * immediately see colleagues in the same department who already have approved absences.
 */
export async function computeTeammateOverlaps(
  trx: QueryContext['trx'],
  orgId: string,
  requests: ReadonlyArray<{
    id: string;
    legalEntityId: string;
    employeeId: string;
    departmentId: string | null;
    startOn: string;
    endOn: string;
    status: string;
  }>,
): Promise<Map<string, HrAbsenceOverlap[]>> {
  const pending = requests.filter(
    (r) => (r.status === 'pending_l1' || r.status === 'pending_final') && r.departmentId !== null,
  );
  const out = new Map<string, HrAbsenceOverlap[]>();
  if (pending.length === 0) return out;

  const groups = new Map<
    string,
    { legalEntityId: string; departmentId: string; minStart: string; maxEnd: string }
  >();
  for (const r of pending) {
    const deptId = r.departmentId!;
    const key = `${r.legalEntityId}:${deptId}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        legalEntityId: r.legalEntityId,
        departmentId: deptId,
        minStart: r.startOn,
        maxEnd: r.endOn,
      });
    } else {
      if (r.startOn < existing.minStart) existing.minStart = r.startOn;
      if (r.endOn > existing.maxEnd) existing.maxEnd = r.endOn;
    }
  }

  const approved: HrTeamAbsenceItem[] = [];
  for (const g of groups.values()) {
    const chunk = await loadApprovedAbsencesInRange(
      trx,
      orgId,
      g.minStart,
      g.maxEnd,
      g.legalEntityId,
      g.departmentId,
    );
    approved.push(...chunk);
  }
  if (approved.length === 0) return out;

  for (const r of pending) {
    const overlaps: HrAbsenceOverlap[] = [];
    for (const a of approved) {
      if (
        a.legalEntityId === r.legalEntityId &&
        a.departmentId === r.departmentId &&
        a.employeeId !== r.employeeId &&
        a.startOn <= r.endOn &&
        a.endOn >= r.startOn
      ) {
        overlaps.push({
          requestId: a.requestId,
          source: a.source,
          employeeId: a.employeeId,
          employeeName: a.employeeName,
          startOn: a.startOn,
          endOn: a.endOn,
        });
      }
    }
    if (overlaps.length > 0) {
      out.set(r.id, overlaps);
    }
  }
  return out;
}

/** Folds case and Vietnamese diacritics (including đ/Đ -> d) for accent-insensitive directory search. */
export function foldDirectorySearch(text: string): string {
  return text.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[đĐ]/g, 'd').toLowerCase();
}

/** Matches all whitespace-separated query tokens against non-sensitive directory fields. */
export function matchesDirectorySearch(
  member: Pick<HrTeamDirectoryMember, 'displayName' | 'jobTitle' | 'departmentName' | 'workEmail'>,
  query: string | undefined,
): boolean {
  const words = foldDirectorySearch(query?.trim() ?? '')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return true;
  const haystack = foldDirectorySearch(
    [member.displayName, member.jobTitle, member.departmentName, member.workEmail]
      .filter((v): v is string => v !== null && v !== '')
      .join(' '),
  );
  return words.every((word) => haystack.includes(word));
}

export const teamDirectoryList = defineQuery({
  name: 'hr.team.directory',
  input: zHrTeamDirectoryAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrTeamDirectoryResult> => {
    userOf(ctx.actor);
    const legalEntityId = input.legalEntityId ?? null;
    await assertTeamVisibility(ctx.trx, ctx.orgId, legalEntityId);

    const [dirRows, deptRows] = await Promise.all([
      loadDirectoryRows(ctx.trx, ctx.orgId, legalEntityId),
      loadOrgChartDeptRows(ctx.trx, ctx.orgId, legalEntityId),
    ]);

    const userIds = dirRows.map((r) => r.user_id).filter((id): id is string => id !== null);
    const profiles = await memberProfiles(ctx.trx, userIds);
    const managerUserIds = new Set(
      deptRows.map((d) => d.manager_user_id).filter((id): id is string => id !== null),
    );
    const todayVn = vietnamToday(new Date());
    const allMembers = hydrateDirectoryMembers(dirRows, profiles, managerUserIds, todayVn);

    const filtered = allMembers.filter((m) => {
      if (input.departmentId !== undefined && m.departmentId !== input.departmentId) return false;
      return matchesDirectorySearch(m, input.search);
    });

    return {
      items: filtered,
      totalActive: allMembers.length,
    };
  },
});

export const teamOrgChartGet = defineQuery({
  name: 'hr.team.org_chart',
  input: zHrTeamOrgChartAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrTeamOrgChartResult> => {
    userOf(ctx.actor);
    const legalEntityId = input.legalEntityId ?? null;
    await assertTeamVisibility(ctx.trx, ctx.orgId, legalEntityId);

    const [deptRows, dirRows] = await Promise.all([
      loadOrgChartDeptRows(ctx.trx, ctx.orgId, legalEntityId),
      loadDirectoryRows(ctx.trx, ctx.orgId, legalEntityId),
    ]);

    const profileIds = [
      ...dirRows.map((r) => r.user_id),
      ...deptRows.map((d) => d.manager_user_id),
    ].filter((id): id is string => id !== null);
    const profiles = await memberProfiles(ctx.trx, profileIds);
    const managerUserIds = new Set(
      deptRows.map((d) => d.manager_user_id).filter((id): id is string => id !== null),
    );
    const todayVn = vietnamToday(new Date());
    const members = hydrateDirectoryMembers(dirRows, profiles, managerUserIds, todayVn);

    const membersByDept = new Map<string, HrTeamDirectoryMember[]>();
    const unassignedMembers: HrTeamDirectoryMember[] = [];
    const activeDeptIds = new Set(deptRows.map((d) => d.id));

    for (const member of members) {
      if (member.departmentId && activeDeptIds.has(member.departmentId)) {
        const list = membersByDept.get(member.departmentId) ?? [];
        list.push(member);
        membersByDept.set(member.departmentId, list);
      } else {
        unassignedMembers.push(member);
      }
    }

    const departments: HrOrgChartDepartment[] = deptRows.map((d) => ({
      id: d.id,
      legalEntityId: d.legal_entity_id,
      name: d.name,
      code: d.code,
      payFunction: d.pay_function as HrPayFunction,
      managerUserId: d.manager_user_id,
      managerName: d.manager_user_id ? memberLabel(profiles.get(d.manager_user_id)) : null,
      activeEmployees: d.active_employees,
      members: membersByDept.get(d.id) ?? [],
    }));

    return {
      departments,
      unassignedMembers,
      unassignedCount: unassignedMembers.length,
      totalActive: members.length,
    };
  },
});

export const teamAbsencesList = defineQuery({
  name: 'hr.team.absences',
  input: zHrTeamAbsencesAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrTeamAbsencesResult> => {
    userOf(ctx.actor);
    const startCal = parseIsoCalendarDate(input.startOn);
    const endCal = parseIsoCalendarDate(input.endOn);
    if (!startCal || !endCal || diffCalendarDays(startCal, endCal) > HR_TEAM_ABSENCE_MAX_SPAN_DAYS) {
      throw new DomainError(
        'HR_ABSENCE_RANGE_TOO_LONG',
        422,
        `Khoảng thời gian xem lịch vắng mặt tối đa ${HR_TEAM_ABSENCE_MAX_SPAN_DAYS} ngày`,
      );
    }

    const legalEntityId = input.legalEntityId ?? null;
    await assertTeamVisibility(ctx.trx, ctx.orgId, legalEntityId);

    const items = await loadApprovedAbsencesInRange(
      ctx.trx,
      ctx.orgId,
      input.startOn,
      input.endOn,
      legalEntityId,
      input.departmentId ?? null,
    );

    return {
      startOn: input.startOn,
      endOn: input.endOn,
      items,
    };
  },
});

export const teamCelebrationsList = defineQuery({
  name: 'hr.team.celebrations',
  input: zHrTeamCelebrationsAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrTeamCelebrationsResult> => {
    userOf(ctx.actor);
    await assertTeamVisibility(ctx.trx, ctx.orgId, null);

    const now = input.now ? new Date(input.now) : new Date();
    const todayVn = vietnamToday(now);
    const items = await loadUpcomingCelebrations(ctx.trx, ctx.orgId, todayVn, input.windowDays);

    return {
      today: todayVn,
      items,
    };
  },
});

async function resolveCoverageScope(
  ctx: QueryContext,
  legalEntityId?: string,
  departmentId?: string,
): Promise<{ isAdmin: boolean; managedDeptIds: Set<string> }> {
  const callerUserId = userOf(ctx.actor);
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', callerUserId)
    .executeTakeFirst();
  if (!member || member.role === 'viewer') {
    throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền xem tóm tắt nhân sự vắng mặt');
  }
  const isAdmin = member.role === 'owner' || member.role === 'admin';
  const managedRows = await ctx.trx
    .selectFrom('ludy_hr.department')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('manager_user_id', '=', callerUserId)
    .where('archived_at', 'is', null)
    .where(
      sql<boolean>`('*' = ANY(COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[])) OR legal_entity_id::text = ANY(COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[])))`,
    )
    .$if(legalEntityId !== undefined, (qb) => qb.where('legal_entity_id', '=', legalEntityId!))
    .execute();
  const managedDeptIds = new Set(managedRows.map((d) => d.id));

  if (!isAdmin && managedDeptIds.size === 0) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên hoặc quản lý bộ phận mới xem được tóm tắt này');
  }
  if (!isAdmin && departmentId && !managedDeptIds.has(departmentId)) {
    throw new DomainError('FORBIDDEN', 403, 'Bạn không quản lý bộ phận này');
  }
  return { isAdmin, managedDeptIds };
}

export const teamAbsenceCoverageRead = defineQuery({
  name: 'hr.team.absence_coverage.read',
  input: zHrAbsenceCoverageAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrAbsenceCoverageAsk): Promise<HrAbsenceCoverageSnapshot> => {
    const parsed = zHrAbsenceCoverageAsk.parse(input);
    const { isAdmin, managedDeptIds } = await resolveCoverageScope(ctx, parsed.legalEntityId, parsed.departmentId);

    const todayVn = vietnamToday(new Date());
    const startOn = parsed.startOn ?? todayVn;
    const endOn = parsed.endOn ?? addDaysLocalDate(startOn, 14);
    const startCal = parseIsoCalendarDate(startOn);
    const endCal = parseIsoCalendarDate(endOn);
    if (!startCal || !endCal) {
      throw new DomainError('VALIDATION', 422, 'Ngày bắt đầu hoặc ngày kết thúc không hợp lệ');
    }
    const spanDays = diffCalendarDays(startCal, endCal);
    if (spanDays < 0) {
      throw new DomainError('HR_END_BEFORE_START', 422, 'Ngày kết thúc không thể trước ngày bắt đầu');
    }
    if (spanDays > HR_TEAM_ABSENCE_MAX_SPAN_DAYS) {
      throw new DomainError(
        'HR_ABSENCE_RANGE_TOO_LONG',
        422,
        `Khoảng thời gian kiểm tra tối đa ${HR_TEAM_ABSENCE_MAX_SPAN_DAYS} ngày`,
      );
    }

    const legalEntityId = parsed.legalEntityId ?? null;
    await assertTeamVisibility(ctx.trx, ctx.orgId, legalEntityId);

    const deptRows = await loadOrgChartDeptRows(ctx.trx, ctx.orgId, legalEntityId);
    const approvedItems: HrTeamAbsenceItem[] = [];
    if (parsed.departmentId || isAdmin) {
      approvedItems.push(
        ...(await loadApprovedAbsencesInRange(
          ctx.trx,
          ctx.orgId,
          startOn,
          endOn,
          legalEntityId,
          parsed.departmentId ?? null,
        )),
      );
    } else {
      for (const deptId of managedDeptIds) {
        approvedItems.push(
          ...(await loadApprovedAbsencesInRange(ctx.trx, ctx.orgId, startOn, endOn, legalEntityId, deptId)),
        );
      }
    }

    const scopedDepts = deptRows.filter((d) => {
      if (parsed.departmentId) return d.id === parsed.departmentId;
      if (isAdmin) return true;
      return managedDeptIds.has(d.id);
    });
    const scopedDeptMap = new Map(scopedDepts.map((d) => [d.id, d]));

    let pendingLeaveQ = ctx.trx
      .selectFrom('ludy_hr.leave_request as r')
      .leftJoin('ludy_hr.department as d', (j) => j.onRef('d.org_id', '=', 'r.org_id').onRef('d.id', '=', 'r.department_id'))
      .select([
        'r.id',
        'r.employee_id',
        'r.department_id',
        'd.name as department_name',
        'r.status',
        'r.start_on',
        'r.end_on',
        sql<string | null>`ludy_hr.leave_request_employee_name(r.org_id, r.id)`.as('employee_name'),
      ])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.status', 'in', isAdmin ? ['pending_l1', 'pending_final'] : ['pending_l1'])
      .where('r.start_on', '<=', endOn)
      .where('r.end_on', '>=', startOn)
      .where(
        sql<boolean>`('*' = ANY(COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[])) OR r.legal_entity_id::text = ANY(COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[])))`,
      );

    let pendingTripQ = ctx.trx
      .selectFrom('ludy_hr.business_trip_request as r')
      .leftJoin('ludy_hr.department as d', (j) => j.onRef('d.org_id', '=', 'r.org_id').onRef('d.id', '=', 'r.department_id'))
      .select([
        'r.id',
        'r.employee_id',
        'r.department_id',
        'd.name as department_name',
        'r.status',
        'r.start_on',
        'r.end_on',
        sql<string | null>`ludy_hr.hr_stage6b_request_employee_name(r.org_id, 'business_trip', r.id)`.as('employee_name'),
      ])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.status', 'in', isAdmin ? ['pending_l1', 'pending_final'] : ['pending_l1'])
      .where('r.start_on', '<=', endOn)
      .where('r.end_on', '>=', startOn)
      .where(
        sql<boolean>`('*' = ANY(COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[])) OR r.legal_entity_id::text = ANY(COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[])))`,
      );

    if (legalEntityId) {
      pendingLeaveQ = pendingLeaveQ.where('r.legal_entity_id', '=', legalEntityId);
      pendingTripQ = pendingTripQ.where('r.legal_entity_id', '=', legalEntityId);
    }
    if (parsed.departmentId) {
      pendingLeaveQ = pendingLeaveQ.where('r.department_id', '=', parsed.departmentId);
      pendingTripQ = pendingTripQ.where('r.department_id', '=', parsed.departmentId);
    } else if (!isAdmin) {
      pendingLeaveQ = pendingLeaveQ.where('r.department_id', 'in', [...managedDeptIds]);
      pendingTripQ = pendingTripQ.where('r.department_id', 'in', [...managedDeptIds]);
    }

    const [pendingLeaves, pendingTrips] = await Promise.all([pendingLeaveQ.execute(), pendingTripQ.execute()]);

    const absences: HrAbsenceCoverageEntry[] = [];
    for (const a of approvedItems) {
      if (!isAdmin && (!a.departmentId || !managedDeptIds.has(a.departmentId))) continue;
      absences.push({
        requestId: a.requestId,
        source: a.source,
        status: 'approved',
        employeeId: a.employeeId,
        employeeName: a.employeeName,
        departmentId: a.departmentId,
        departmentName: a.departmentName,
        startOn: a.startOn,
        endOn: a.endOn,
      });
    }

    for (const r of pendingLeaves) {
      if (!r.employee_name) continue;
      absences.push({
        requestId: r.id,
        source: 'leave',
        status: r.status === 'pending_final' ? 'pending_final' : 'pending_l1',
        employeeId: r.employee_id,
        employeeName: r.employee_name,
        departmentId: r.department_id,
        departmentName: r.department_name ?? null,
        startOn: isoDate(r.start_on),
        endOn: isoDate(r.end_on),
      });
    }

    for (const r of pendingTrips) {
      if (!r.employee_name) continue;
      absences.push({
        requestId: r.id,
        source: 'trip',
        status: r.status === 'pending_final' ? 'pending_final' : 'pending_l1',
        employeeId: r.employee_id,
        employeeName: r.employee_name,
        departmentId: r.department_id,
        departmentName: r.department_name ?? null,
        startOn: isoDate(r.start_on),
        endOn: isoDate(r.end_on),
      });
    }

    const statsByDept = new Map<
      string,
      {
        departmentId: string | null;
        departmentName: string | null;
        activeHeadcount: number;
        absentEmps: Set<string>;
        pendingEmps: Set<string>;
      }
    >();
    for (const d of scopedDepts) {
      statsByDept.set(d.id, {
        departmentId: d.id,
        departmentName: d.name,
        activeHeadcount: d.active_employees,
        absentEmps: new Set<string>(),
        pendingEmps: new Set<string>(),
      });
    }

    for (const a of absences) {
      const key = a.departmentId ?? '__unassigned__';
      let bucket = statsByDept.get(key);
      if (!bucket) {
        const knownDept = a.departmentId ? scopedDeptMap.get(a.departmentId) : undefined;
        bucket = {
          departmentId: a.departmentId,
          departmentName: knownDept?.name ?? a.departmentName,
          activeHeadcount: knownDept?.active_employees ?? 0,
          absentEmps: new Set<string>(),
          pendingEmps: new Set<string>(),
        };
        statsByDept.set(key, bucket);
      }
      if (a.status === 'approved') {
        bucket.absentEmps.add(a.employeeId);
      } else {
        bucket.pendingEmps.add(a.employeeId);
      }
    }

    const departments: HrAbsenceCoverageDepartment[] = [...statsByDept.values()].map((b) => ({
      departmentId: b.departmentId,
      departmentName: b.departmentName,
      activeHeadcount: b.activeHeadcount,
      absentCount: b.absentEmps.size,
      pendingCount: b.pendingEmps.size,
    }));

    let carryoverSummary: HrAbsenceCarryoverSnapshot | undefined;
    if (isAdmin) {
      const refYear = Number(startOn.slice(0, 4));
      let coQ = ctx.trx
        .selectFrom('ludy_hr.leave_carryover_entry as lce')
        .innerJoin('ludy_hr.payroll_employee as e', (j) =>
          j.onRef('e.org_id', '=', 'lce.org_id').onRef('e.id', '=', 'lce.employee_id'),
        )
        .leftJoin('ludy_hr.department as d', (j) =>
          j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
        )
        .select([
          'lce.id',
          'lce.employee_id',
          'e.display_name as employee_name',
          'e.department_id',
          'd.name as department_name',
          'lce.to_year',
          'lce.carried_days',
          'lce.used_carried_days',
          'lce.payout_days',
          'lce.payout_amount',
          'lce.expires_on',
          'lce.status',
        ])
        .where('lce.org_id', '=', ctx.orgId)
        .where('lce.status', 'in', ['preview', 'committed', 'expired', 'settled'])
        .where('lce.to_year', 'in', [refYear, refYear + 1])
        .where('e.erased_at', 'is', null)
        .where(
          sql<boolean>`('*' = ANY(COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[])) OR lce.legal_entity_id::text = ANY(COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[])))`,
        );

      if (legalEntityId) coQ = coQ.where('lce.legal_entity_id', '=', legalEntityId);
      if (parsed.departmentId) coQ = coQ.where('e.department_id', '=', parsed.departmentId);

      const coRows = await coQ.orderBy('lce.to_year', 'desc').orderBy('lce.expires_on', 'asc').limit(200).execute();
      if (coRows.length > 0) {
        const targetYear = coRows[0]!.to_year;
        const yearRows = coRows.filter((r) => r.to_year === targetYear);
        const committedRows = yearRows.filter((r) => r.status === 'committed' && money(r.carried_days).gt(0));
        const takenMap = await loadTakenDaysBeforeExpiryByEntry(ctx.trx, ctx.orgId, committedRows);
        const horizon = addDaysLocalDate(todayVn, 30);

        let committedEntries = 0;
        let expiringSoonEntries = 0;
        let totalCarried = money('0');
        let totalRemaining = money('0');
        let totalPayoutDays = money('0');
        let totalPayoutAmount = money('0');
        const coEntries: HrAbsenceCarryoverEntry[] = [];

        for (const r of yearRows) {
          const carried = money(r.carried_days);
          let used = money(r.used_carried_days);
          if (r.status === 'committed' && carried.gt(0)) {
            const takenQ1 = takenMap.get(r.id) ?? '0';
            used = money(
              computeCarryoverQ1Expiry({ carriedDays: r.carried_days, takenAnnualDaysBeforeExpiry: takenQ1 })
                .usedCarriedDays,
            );
          }
          const isTerminal = r.status === 'expired' || r.status === 'settled' || r.status === 'cancelled';
          const rem = isTerminal ? money('0') : carried.minus(used);
          const remPos = rem.gt(0) ? rem : money('0');
          const expIso = isoDate(r.expires_on);
          if (r.status === 'committed') {
            committedEntries += 1;
            if (remPos.gt(0) && expIso >= todayVn && expIso <= horizon) {
              expiringSoonEntries += 1;
            }
          }
          totalCarried = totalCarried.plus(carried);
          totalRemaining = totalRemaining.plus(remPos);
          totalPayoutDays = totalPayoutDays.plus(money(r.payout_days));
          totalPayoutAmount = totalPayoutAmount.plus(money(r.payout_amount));

          coEntries.push({
            employeeId: r.employee_id,
            employeeName: r.employee_name,
            departmentId: r.department_id,
            departmentName: r.department_name ?? null,
            carriedDays: carried.isZero() ? '0' : carried.toDecimalPlaces(2).toFixed(),
            remainingCarriedDays: remPos.isZero() ? '0' : remPos.toDecimalPlaces(2).toFixed(),
            payoutDays: money(r.payout_days).isZero() ? '0' : money(r.payout_days).toDecimalPlaces(2).toFixed(),
            expiresOn: expIso,
            status: r.status as HrAbsenceCarryoverEntry['status'],
          });
        }

        carryoverSummary = {
          toYear: targetYear,
          totalEntries: yearRows.length,
          committedEntries,
          expiringSoonEntries,
          totalCarriedDays: totalCarried.isZero() ? '0' : totalCarried.toDecimalPlaces(2).toFixed(),
          totalRemainingCarriedDays: totalRemaining.isZero() ? '0' : totalRemaining.toDecimalPlaces(2).toFixed(),
          totalPayoutDays: totalPayoutDays.isZero() ? '0' : totalPayoutDays.toDecimalPlaces(2).toFixed(),
          totalPayoutAmount: toMoney(totalPayoutAmount),
          entries: coEntries,
        };
      }
    }

    return {
      legalEntityId,
      startOn,
      endOn,
      lang: parsed.lang ?? 'vi',
      departments,
      absences,
      ...(carryoverSummary ? { carryoverSummary } : {}),
    };
  },
});

export const teamAbsenceCoverageAudit = defineCommand({
  name: 'hr.team.absence_coverage.audit',
  input: zHrAbsenceCoverageAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: STAFF_ROLES,
  writes: [],
  handler: async (ctx, input: HrAbsenceCoverageAudit): Promise<{ ok: true }> => {
    const parsed = zHrAbsenceCoverageAudit.parse(input);
    await resolveCoverageScope(ctx, parsed.legalEntityId ?? undefined, parsed.departmentId ?? undefined);
    ctx.audit({
      legalEntityId: parsed.legalEntityId,
      departmentId: parsed.departmentId ?? null,
      startOn: parsed.startOn,
      endOn: parsed.endOn,
      aiReason: parsed.aiReason,
      absenceCount: parsed.absenceCount,
    });
    return { ok: true };
  },
});

export const hrTeamCommands = [teamAbsenceCoverageAudit] as const;
export const hrTeamQueries = [
  teamDirectoryList,
  teamOrgChartGet,
  teamAbsencesList,
  teamCelebrationsList,
  teamAbsenceCoverageRead,
] as const;
