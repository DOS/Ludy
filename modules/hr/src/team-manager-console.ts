// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 29 (S29-1, #9076): L1 Team Manager Console backend queries
// (`hr.team.manager_console.read`, `hr.team.manager_console.ai_status`) and zero-PII audit
// command (`hr.team.manager_console.ai_audit`).
// Strictly scoped to caller's managed departments (`department.manager_user_id`) and active
// operational L1 delegations (`ludy_hr.approval_delegation`). Never reads `payroll_line`,
// wages, bank accounts, or SubjectVault sealed columns (`0` unseals).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { memberProfiles } from '@ludy/kernel';
import {
  HR_OVERTIME_DAILY_MAX_HOURS,
  HR_OVERTIME_MONTHLY_CAP_HOURS,
  HR_TEAM_MANAGER_COVERAGE_DAYS,
  vietnamToday,
  zHrTeamManagerConsoleAiAuditCommandInput,
  zHrTeamManagerConsoleAiStatusInput,
  zHrTeamManagerConsoleReadInput,
  type HrApprovalAttentionFlag,
  type HrTeamManagerConsoleAiAuditCommandInput,
  type HrTeamManagerConsoleAiStatusInput,
  type HrTeamManagerConsoleAiStatusResult,
  type HrTeamManagerConsoleReadInput,
  type HrTeamManagerConsoleResult,
  type HrTeamManagerCoverageDay,
  type HrTeamManagerCoverageRiskLevel,
  type HrTeamManagerDepartmentMeta,
  type HrTeamManagerOtCapWatchItem,
  type HrTeamManagerQueueItem,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { defaultEmployeeCode } from './contract-pdf.ts';
import { memberLabel, userOf } from './employees.ts';
import {
  evaluateAnnualOvertimeCap,
  readOvertimeSettings,
} from './overtime.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { readHrSelfAiMeta } from './self-coworker.ts';
import { resolveSelfEmployee, STAFF_ROLES } from './self-helpers.ts';
import { isSoleOwnerOrg } from './stage6b-shared.ts';

const PER_SOURCE_LIMIT = 200;

interface ScopedDeptInfo {
  id: string;
  legalEntityId: string;
  name: string;
  viaDelegation: boolean;
  delegatorUserId: string | null;
  delegatorName: string | null;
}

interface ManagerConsoleScope {
  callerUserId: string;
  role: 'owner' | 'admin' | 'member';
  soleOwner: boolean;
  callerEmployeeId: string | null;
  departments: ScopedDeptInfo[];
  deptById: Map<string, ScopedDeptInfo>;
}

interface VisibleEmployeeRow {
  id: string;
  legal_entity_id: string;
  department_id: string | null;
  display_name: string;
  status: string;
}

function isoTs(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function addDaysLocalDate(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function formatHoursString(raw: ReturnType<typeof money>): string {
  const fixed = raw.toDecimalPlaces(2).toFixed();
  return fixed.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

function fallbackEmployeeCode(employeeId: string): string {
  return defaultEmployeeCode(employeeId) ?? `NV-${employeeId.slice(0, 8).toUpperCase()}`;
}

export function computeCoverageRiskLevel(
  activeHeadcount: number,
  approvedAbsenceCount: number,
  pendingLeaveCount: number,
): HrTeamManagerCoverageRiskLevel {
  if (activeHeadcount <= 0) return 'normal';
  const confirmedOut = Math.min(activeHeadcount, approvedAbsenceCount);
  const confirmedPct = Math.max(
    0,
    Math.round(((activeHeadcount - confirmedOut) / activeHeadcount) * 100),
  );
  const combinedOut = approvedAbsenceCount + pendingLeaveCount;
  const projectedOut = Math.min(activeHeadcount, combinedOut);
  const projectedPct = Math.max(
    0,
    Math.round(((activeHeadcount - projectedOut) / activeHeadcount) * 100),
  );
  if (confirmedPct <= 60 || (combinedOut >= 2 && projectedPct <= 60) || projectedPct < 50) {
    return 'risk';
  }
  if (
    confirmedPct <= 80 ||
    (combinedOut >= 2 && projectedPct <= 80) ||
    (approvedAbsenceCount >= 1 && pendingLeaveCount >= 1)
  ) {
    return 'watch';
  }
  return 'normal';
}

function delegationScopeKey(delegatorUserId: string, legalEntityId: string): string {
  return `${delegatorUserId}:${legalEntityId}`;
}

function emptyConsoleResult(asOfDate: string): HrTeamManagerConsoleResult {
  return {
    managesTeam: false,
    asOfDate,
    departments: [],
    selectedDepartmentId: null,
    kpis: {
      pendingCount: 0,
      cleanBatchEligibleCount: 0,
      highRiskDaysCount: 0,
      watchDaysCount: 0,
      otCapWatchCount: 0,
    },
    coverageStrip: [],
    pendingQueue: [],
    otCapWatch: [],
  };
}

async function resolveManagerConsoleScope(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>,
  todayVn: string,
): Promise<ManagerConsoleScope> {
  const callerUserId = userOf(ctx.actor);
  const roleRaw: MemberRole | null | undefined = ctx.role;
  if (!roleRaw || roleRaw === 'viewer') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Người xem (viewer) không có quyền truy cập bảng điều phối quản lý bộ phận',
    );
  }
  const role = roleRaw as 'owner' | 'admin' | 'member';
  const callerEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
  const soleOwner =
    role === 'owner' ? await isSoleOwnerOrg(ctx.trx, ctx.orgId, callerUserId, role) : false;

  const activeDelegations = await ctx.trx
    .selectFrom('ludy_hr.approval_delegation')
    .select(['id', 'legal_entity_id', 'delegator_user_id'])
    .where('org_id', '=', ctx.orgId)
    .where('delegate_user_id', '=', callerUserId)
    .where('status', '=', 'active')
    .where('scope', '=', 'hr_operational')
    .where('starts_on', '<=', todayVn)
    .where('ends_on', '>=', todayVn)
    .orderBy('starts_on', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const delegatorIds = [...new Set(activeDelegations.map((d) => d.delegator_user_id))];
  const delegatorProfiles =
    delegatorIds.length > 0 ? await memberProfiles(ctx.trx, delegatorIds) : new Map();

  const delegationByScope = new Map<
    string,
    { delegatorUserId: string; delegatorName: string | null; legalEntityId: string }
  >();
  for (const d of activeDelegations) {
    const scopeKey = delegationScopeKey(d.delegator_user_id, d.legal_entity_id);
    if (!delegationByScope.has(scopeKey)) {
      delegationByScope.set(scopeKey, {
        delegatorUserId: d.delegator_user_id,
        delegatorName: memberLabel(delegatorProfiles.get(d.delegator_user_id)) ?? null,
        legalEntityId: d.legal_entity_id,
      });
    }
  }

  // Merge direct department SELECT (covers direct managers even if unlinked) with
  // team_org_chart_departments (SECURITY DEFINER, covers cross-dept delegates when linked).
  const directDepts = await ctx.trx
    .selectFrom('ludy_hr.department')
    .select(['id', 'legal_entity_id', 'name', 'manager_user_id'])
    .where('org_id', '=', ctx.orgId)
    .where('archived_at', 'is', null)
    .orderBy('name', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const { rows: orgChartDepts } = await sql<{
    id: string;
    legal_entity_id: string;
    name: string;
    manager_user_id: string | null;
  }>`
    SELECT id, legal_entity_id, name, manager_user_id
      FROM ludy_hr.team_org_chart_departments(${ctx.orgId}::uuid, NULL::uuid)
  `.execute(ctx.trx);

  const rawDeptMap = new Map<
    string,
    { id: string; legalEntityId: string; name: string; managerUserId: string | null }
  >();
  for (const d of orgChartDepts) {
    rawDeptMap.set(d.id, {
      id: d.id,
      legalEntityId: d.legal_entity_id,
      name: d.name,
      managerUserId: d.manager_user_id,
    });
  }
  for (const d of directDepts) {
    if (!rawDeptMap.has(d.id)) {
      rawDeptMap.set(d.id, {
        id: d.id,
        legalEntityId: d.legal_entity_id,
        name: d.name,
        managerUserId: d.manager_user_id,
      });
    }
  }

  const scopedDepartments: ScopedDeptInfo[] = [];
  const seenDeptIds = new Set<string>();

  for (const dept of rawDeptMap.values()) {
    if (dept.managerUserId === callerUserId) {
      seenDeptIds.add(dept.id);
      scopedDepartments.push({
        id: dept.id,
        legalEntityId: dept.legalEntityId,
        name: dept.name,
        viaDelegation: false,
        delegatorUserId: null,
        delegatorName: null,
      });
    } else if (dept.managerUserId) {
      const del = delegationByScope.get(delegationScopeKey(dept.managerUserId, dept.legalEntityId));
      if (!del || del.legalEntityId !== dept.legalEntityId) continue;
      seenDeptIds.add(dept.id);
      scopedDepartments.push({
        id: dept.id,
        legalEntityId: dept.legalEntityId,
        name: dept.name,
        viaDelegation: true,
        delegatorUserId: del.delegatorUserId,
        delegatorName: del.delegatorName,
      });
    }
  }

  // Fallback for an unlinked non-manager member holding an active L1 delegation:
  // shift_visible_employees authorizes via is_active_operational_l1_delegate even when
  // has_team_visibility is false. Check actual has_team_visibility rather than
  // rawDeptMap.size === 0 (an ended employee can still read their old dept via directDepts)
  // or owner/admin roles, where shift_visible_employees returns the entire entity roster.
  if (role === 'member' && scopedDepartments.length === 0 && activeDelegations.length > 0) {
    const { rows: visRows } = await sql<{ visible: boolean }>`
      SELECT ludy_hr.has_team_visibility(${ctx.orgId}::uuid, NULL::uuid) AS visible
    `.execute(ctx.trx);
    if (visRows[0]?.visible !== true) {
      const delegationLeIds = [...new Set(activeDelegations.map((d) => d.legal_entity_id))];
      for (const leId of delegationLeIds) {
        const { rows: visibleRows } = await sql<VisibleEmployeeRow>`
          SELECT id, legal_entity_id, department_id, display_name, status
            FROM ludy_hr.shift_visible_employees(${ctx.orgId}::uuid, ${leId}::uuid)
        `.execute(ctx.trx);
        const empDeptIds = [
          ...new Set(
            visibleRows
              .filter(
                (emp): emp is VisibleEmployeeRow & { department_id: string } =>
                  emp.department_id !== null &&
                  emp.legal_entity_id === leId &&
                  !seenDeptIds.has(emp.department_id),
              )
              .map((emp) => emp.department_id),
          ),
        ];
        if (empDeptIds.length === 0) continue;
        const deptRows = await ctx.trx
          .selectFrom('ludy_hr.department')
          .select(['id', 'legal_entity_id', 'name', 'manager_user_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', empDeptIds)
          .where('archived_at', 'is', null)
          .orderBy('name', 'asc')
          .orderBy('id', 'asc')
          .execute();
        for (const dept of deptRows) {
          if (dept.legal_entity_id !== leId || !dept.manager_user_id || seenDeptIds.has(dept.id)) {
            continue;
          }
          const delInfo = delegationByScope.get(delegationScopeKey(dept.manager_user_id, leId));
          if (!delInfo || delInfo.legalEntityId !== leId) continue;
          seenDeptIds.add(dept.id);
          scopedDepartments.push({
            id: dept.id,
            legalEntityId: dept.legal_entity_id,
            name: dept.name,
            viaDelegation: true,
            delegatorUserId: delInfo.delegatorUserId,
            delegatorName: delInfo.delegatorName,
          });
        }
      }
    }
  }

  scopedDepartments.sort(
    (a, b) =>
      Number(a.viaDelegation) - Number(b.viaDelegation) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );

  const deptById = new Map(scopedDepartments.map((d) => [d.id, d]));

  return {
    callerUserId,
    role,
    soleOwner,
    callerEmployeeId: callerEmp?.id ?? null,
    departments: scopedDepartments,
    deptById,
  };
}

function isSelfBlocked(scope: ManagerConsoleScope, employeeId: string): boolean {
  return scope.callerEmployeeId === employeeId && !scope.soleOwner;
}

export async function computeTeamManagerConsole(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>,
  rawInput: HrTeamManagerConsoleReadInput,
): Promise<HrTeamManagerConsoleResult> {
  const parsed = zHrTeamManagerConsoleReadInput.parse(rawInput);
  const todayVn = vietnamToday(new Date());
  const asOfDate = parsed.asOfDate ?? todayVn;

  const scope = await resolveManagerConsoleScope(ctx, todayVn);

  if (parsed.departmentId !== undefined && !scope.deptById.has(parsed.departmentId)) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Bạn không quản lý hoặc không được ủy quyền duyệt cấp 1 cho bộ phận này',
    );
  }

  if (scope.departments.length === 0) {
    return emptyConsoleResult(asOfDate);
  }

  const selectedDepartmentId =
    parsed.departmentId !== undefined
      ? parsed.departmentId
      : scope.departments.length === 1
        ? scope.departments[0]!.id
        : null;

  const targetDepts =
    selectedDepartmentId !== null
      ? [scope.deptById.get(selectedDepartmentId)!]
      : scope.departments;
  const targetDeptIds = targetDepts.map((d) => d.id);
  const targetDeptIdSet = new Set(targetDeptIds);
  const allDeptIds = scope.departments.map((d) => d.id);

  // 1. Load active non-erased roster for all caller's managed/delegated departments.
  const distinctLeIds = [...new Set(scope.departments.map((d) => d.legalEntityId))];
  const rosterByDept = new Map<
    string,
    Array<{ id: string; displayName: string; departmentId: string; legalEntityId: string }>
  >();
  const rosterNameById = new Map<string, string>();
  const activeEmpIdsByDept = new Map<string, Set<string>>();
  const activeTargetEmpById = new Map<
    string,
    { id: string; displayName: string; departmentId: string; legalEntityId: string }
  >();

  for (const leId of distinctLeIds) {
    const { rows: visibleRows } = await sql<VisibleEmployeeRow>`
      SELECT id, legal_entity_id, department_id, display_name, status
        FROM ludy_hr.shift_visible_employees(${ctx.orgId}::uuid, ${leId}::uuid)
    `.execute(ctx.trx);
    for (const row of visibleRows) {
      rosterNameById.set(row.id, row.display_name);
      const scopedDept = row.department_id ? scope.deptById.get(row.department_id) : undefined;
      if (!scopedDept || scopedDept.legalEntityId !== row.legal_entity_id) continue;
      const list = rosterByDept.get(scopedDept.id) ?? [];
      const emp = {
        id: row.id,
        displayName: row.display_name,
        departmentId: scopedDept.id,
        legalEntityId: row.legal_entity_id,
      };
      list.push(emp);
      rosterByDept.set(scopedDept.id, list);

      let idSet = activeEmpIdsByDept.get(scopedDept.id);
      if (!idSet) {
        idSet = new Set<string>();
        activeEmpIdsByDept.set(scopedDept.id, idSet);
      }
      idSet.add(row.id);

      if (targetDeptIdSet.has(scopedDept.id)) {
        activeTargetEmpById.set(row.id, emp);
      }
    }
  }

  // 2. Load pending L1 items across all caller departments (so dept switcher badges stay accurate).
  const leaveRows = await ctx.trx
    .selectFrom('ludy_hr.leave_request as r')
    .select([
      'r.id',
      'r.legal_entity_id',
      'r.employee_id',
      sql<string | null>`ludy_hr.leave_request_employee_name(r.org_id, r.id)`.as('employee_name'),
      'r.department_id',
      'r.start_on',
      'r.end_on',
      'r.kind',
      'r.days',
      'r.status',
      'r.created_at',
    ])
    .where('r.org_id', '=', ctx.orgId)
    .where('r.status', '=', 'pending_l1')
    .where('r.department_id', 'in', allDeptIds)
    .orderBy('r.created_at', 'desc')
    .limit(PER_SOURCE_LIMIT)
    .execute();

  const otRows = await ctx.trx
    .selectFrom('ludy_hr.overtime_request as ot')
    .select([
      'ot.id',
      'ot.legal_entity_id',
      'ot.employee_id',
      sql<string | null>`ludy_hr.overtime_request_employee_name(ot.org_id, ot.id)`.as('employee_name'),
      'ot.department_id',
      'ot.month',
      'ot.work_date',
      'ot.hours',
      'ot.day_type',
      'ot.status',
      'ot.created_at',
    ])
    .where('ot.org_id', '=', ctx.orgId)
    .where('ot.status', '=', 'pending_l1')
    .where('ot.department_id', 'in', allDeptIds)
    .orderBy('ot.created_at', 'desc')
    .limit(PER_SOURCE_LIMIT)
    .execute();

  const correctionRows = await ctx.trx
    .selectFrom('ludy_hr.attendance_correction_request as c')
    .select([
      'c.id',
      'c.legal_entity_id',
      'c.employee_id',
      sql<string | null>`ludy_hr.attendance_correction_employee_name(c.org_id, c.id)`.as('employee_name'),
      'c.department_id',
      'c.kind',
      'c.attendance_date',
      'c.status',
      'c.created_at',
    ])
    .where('c.org_id', '=', ctx.orgId)
    .where('c.status', 'in', ['pending', 'pending_l1'])
    .where('c.department_id', 'in', allDeptIds)
    .orderBy('c.created_at', 'desc')
    .limit(PER_SOURCE_LIMIT)
    .execute();

  const swapRows = await ctx.trx
    .selectFrom('ludy_hr.shift_swap_request as s')
    .select([
      's.id',
      's.legal_entity_id',
      's.requester_employee_id',
      's.target_employee_id',
      's.department_id',
      's.work_date',
      's.status',
      's.created_at',
    ])
    .where('s.org_id', '=', ctx.orgId)
    .where('s.status', '=', 'pending')
    .where('s.department_id', 'in', allDeptIds)
    .orderBy('s.created_at', 'desc')
    .limit(PER_SOURCE_LIMIT)
    .execute();

  // Compute pendingCount across all caller departments (matching visible items only).
  const isScopedRequestRow = (deptId: string | null, legalEntityId: string): deptId is string => {
    if (!deptId) return false;
    const dept = scope.deptById.get(deptId);
    return dept !== undefined && dept.legalEntityId === legalEntityId;
  };
  const pendingCountByDept = new Map<string, number>();
  const bumpPending = (deptId: string) => {
    pendingCountByDept.set(deptId, (pendingCountByDept.get(deptId) ?? 0) + 1);
  };
  for (const r of leaveRows) {
    if (r.employee_name && isScopedRequestRow(r.department_id, r.legal_entity_id)) {
      bumpPending(r.department_id);
    }
  }
  for (const r of otRows) {
    if (r.employee_name && isScopedRequestRow(r.department_id, r.legal_entity_id)) {
      bumpPending(r.department_id);
    }
  }
  for (const r of correctionRows) {
    if (r.employee_name && isScopedRequestRow(r.department_id, r.legal_entity_id)) {
      bumpPending(r.department_id);
    }
  }
  for (const r of swapRows) {
    if (
      isScopedRequestRow(r.department_id, r.legal_entity_id) &&
      rosterNameById.has(r.requester_employee_id) &&
      rosterNameById.has(r.target_employee_id)
    ) {
      bumpPending(r.department_id);
    }
  }

  const departments: HrTeamManagerDepartmentMeta[] = scope.departments.map((d) => ({
    id: d.id,
    legalEntityId: d.legalEntityId,
    name: d.name,
    activeHeadcount: (rosterByDept.get(d.id) ?? []).length,
    pendingCount: pendingCountByDept.get(d.id) ?? 0,
    viaDelegation: d.viaDelegation,
    delegatorUserId: d.delegatorUserId,
    delegatorName: d.delegatorName,
  }));

  // Restrict pending rows to targetDeptIds for queue, coverage, and OT calculations.
  const targetLeaves = leaveRows.filter(
    (r) =>
      r.employee_name !== null &&
      isScopedRequestRow(r.department_id, r.legal_entity_id) &&
      targetDeptIdSet.has(r.department_id),
  );
  const targetOts = otRows.filter(
    (r) =>
      r.employee_name !== null &&
      isScopedRequestRow(r.department_id, r.legal_entity_id) &&
      targetDeptIdSet.has(r.department_id),
  );
  const targetCorrections = correctionRows.filter(
    (r) =>
      r.employee_name !== null &&
      isScopedRequestRow(r.department_id, r.legal_entity_id) &&
      targetDeptIdSet.has(r.department_id),
  );
  const targetSwaps = swapRows.filter(
    (r) =>
      isScopedRequestRow(r.department_id, r.legal_entity_id) &&
      targetDeptIdSet.has(r.department_id) &&
      rosterNameById.has(r.requester_employee_id) &&
      rosterNameById.has(r.target_employee_id),
  );

  // 3. Build 14-day coverage risk strip (D1..D14) + extended approved-absence range for pending leaves.
  const windowStart = asOfDate;
  const windowEnd = addDaysLocalDate(asOfDate, HR_TEAM_MANAGER_COVERAGE_DAYS - 1);

  let absenceMinDate = windowStart;
  let absenceMaxDate = windowEnd;
  for (const r of targetLeaves) {
    const startOn = iso(r.start_on);
    const endOn = iso(r.end_on);
    if (startOn < absenceMinDate) absenceMinDate = startOn;
    if (endOn > absenceMaxDate) absenceMaxDate = endOn;
  }

  const approvedLeaves = await ctx.trx
    .selectFrom('ludy_hr.leave_request')
    .select(['employee_id', 'department_id', 'start_on', 'end_on'])
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'approved')
    .where('department_id', 'in', targetDeptIds)
    .where('start_on', '<=', absenceMaxDate)
    .where('end_on', '>=', absenceMinDate)
    .execute();

  const approvedTrips = await ctx.trx
    .selectFrom('ludy_hr.business_trip_request')
    .select(['employee_id', 'department_id', 'start_on', 'end_on'])
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'approved')
    .where('department_id', 'in', targetDeptIds)
    .where('start_on', '<=', absenceMaxDate)
    .where('end_on', '>=', absenceMinDate)
    .execute();

  const windowPendingLeaves = await ctx.trx
    .selectFrom('ludy_hr.leave_request')
    .select(['employee_id', 'department_id', 'start_on', 'end_on'])
    .where('org_id', '=', ctx.orgId)
    .where('status', 'in', ['pending_l1', 'pending_final'])
    .where('department_id', 'in', targetDeptIds)
    .where('start_on', '<=', windowEnd)
    .where('end_on', '>=', windowStart)
    .execute();

  const activeApprovedAbsences: Array<{
    employeeId: string;
    departmentId: string;
    startOn: string;
    endOn: string;
  }> = [];

  for (const row of [...approvedLeaves, ...approvedTrips]) {
    if (!row.department_id) continue;
    if (!activeEmpIdsByDept.get(row.department_id)?.has(row.employee_id)) continue;
    activeApprovedAbsences.push({
      employeeId: row.employee_id,
      departmentId: row.department_id,
      startOn: iso(row.start_on),
      endOn: iso(row.end_on),
    });
  }

  const activeWindowPendingLeaves: Array<{
    employeeId: string;
    departmentId: string;
    startOn: string;
    endOn: string;
  }> = [];
  for (const row of windowPendingLeaves) {
    if (!row.department_id) continue;
    if (!activeEmpIdsByDept.get(row.department_id)?.has(row.employee_id)) continue;
    activeWindowPendingLeaves.push({
      employeeId: row.employee_id,
      departmentId: row.department_id,
      startOn: iso(row.start_on),
      endOn: iso(row.end_on),
    });
  }

  const stripDates = Array.from({ length: HR_TEAM_MANAGER_COVERAGE_DAYS }, (_, idx) =>
    addDaysLocalDate(asOfDate, idx),
  );

  // Track per-department risk level by date so multi-dept items evaluate overlap against their own dept.
  const deptRiskByDate = new Map<string, HrTeamManagerCoverageRiskLevel>();
  for (const deptId of targetDeptIds) {
    const deptHeadcount = (rosterByDept.get(deptId) ?? []).length;
    for (const date of stripDates) {
      const approvedSet = new Set<string>();
      for (const a of activeApprovedAbsences) {
        if (a.departmentId === deptId && a.startOn <= date && a.endOn >= date) {
          approvedSet.add(a.employeeId);
        }
      }
      const pendingSet = new Set<string>();
      for (const p of activeWindowPendingLeaves) {
        if (
          p.departmentId === deptId &&
          p.startOn <= date &&
          p.endOn >= date &&
          !approvedSet.has(p.employeeId)
        ) {
          pendingSet.add(p.employeeId);
        }
      }
      const risk = computeCoverageRiskLevel(deptHeadcount, approvedSet.size, pendingSet.size);
      deptRiskByDate.set(`${deptId}:${date}`, risk);
    }
  }

  const totalTargetHeadcount = [...activeTargetEmpById.values()].length;
  const coverageStrip: HrTeamManagerCoverageDay[] = stripDates.map((date, idx) => {
    const approvedSet = new Set<string>();
    for (const a of activeApprovedAbsences) {
      if (a.startOn <= date && a.endOn >= date) approvedSet.add(a.employeeId);
    }
    const pendingSet = new Set<string>();
    for (const p of activeWindowPendingLeaves) {
      if (p.startOn <= date && p.endOn >= date && !approvedSet.has(p.employeeId)) {
        pendingSet.add(p.employeeId);
      }
    }
    const activeHeadcount = totalTargetHeadcount;
    const approvedAbsenceCount = approvedSet.size;
    const pendingLeaveCount = pendingSet.size;
    const coveragePct =
      activeHeadcount === 0
        ? 100
        : Math.max(
            0,
            Math.round(((activeHeadcount - Math.min(activeHeadcount, approvedAbsenceCount)) / activeHeadcount) * 100),
          );
    const projectedCoveragePct =
      activeHeadcount === 0
        ? 100
        : Math.max(
            0,
            Math.round(
              ((activeHeadcount - Math.min(activeHeadcount, approvedAbsenceCount + pendingLeaveCount)) /
                activeHeadcount) *
                100,
            ),
          );
    const riskLevel = computeCoverageRiskLevel(
      activeHeadcount,
      approvedAbsenceCount,
      pendingLeaveCount,
    );
    return {
      date,
      dayAlias: `D${idx + 1}`,
      activeHeadcount,
      approvedAbsenceCount,
      pendingLeaveCount,
      coveragePct,
      projectedCoveragePct,
      riskLevel,
    };
  });

  // 4. OT settings, OT Cap Watch (>= 80% annual cap), and pending OT flags.
  const otSettings = await readOvertimeSettings(ctx.trx, ctx.orgId);
  const otYear = asOfDate.slice(0, 4);
  const targetEmpIds = [...activeTargetEmpById.keys()];

  const otCapWatch: HrTeamManagerOtCapWatchItem[] = [];
  if (targetEmpIds.length > 0) {
    const otYearRows = await ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['employee_id', 'hours'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', targetEmpIds)
      .where('month', '>=', `${otYear}-01`)
      .where('month', '<=', `${otYear}-12`)
      .where('status', 'in', ['pending_l1', 'pending_final', 'approved'])
      .execute();

    const activeHoursByEmp = new Map<string, ReturnType<typeof money>>();
    for (const row of otYearRows) {
      activeHoursByEmp.set(
        row.employee_id,
        (activeHoursByEmp.get(row.employee_id) ?? money(0)).plus(money(row.hours)),
      );
    }

    for (const [empId, activeHours] of activeHoursByEmp) {
      const emp = activeTargetEmpById.get(empId);
      if (!emp) continue;
      const annual = evaluateAnnualOvertimeCap(activeHours, otSettings.annualCapHours);
      if (!annual.nearAnnualCap) continue;
      const dept = scope.deptById.get(emp.departmentId);
      otCapWatch.push({
        employeeId: emp.id,
        employeeName: emp.displayName,
        employeeCode: fallbackEmployeeCode(emp.id),
        departmentId: emp.departmentId,
        departmentName: dept?.name ?? '',
        ytdHours: formatHoursString(activeHours),
        annualCapHours: otSettings.annualCapHours,
        utilizationPct: annual.percentOfCap,
        status: annual.exceedsAnnualCap ? 'exceeded' : 'warning',
      });
    }

    otCapWatch.sort(
      (a, b) =>
        money(b.ytdHours).comparedTo(money(a.ytdHours)) ||
        a.employeeName.localeCompare(b.employeeName) ||
        a.employeeId.localeCompare(b.employeeId),
    );
  }

  const otFlagsById = new Map<string, HrApprovalAttentionFlag[]>();
  const otExceedsById = new Set<string>();
  if (targetOts.length > 0) {
    const otQueueEmpIds = [...new Set(targetOts.map((r) => r.employee_id))];
    const years = [...new Set(targetOts.map((r) => r.month.slice(0, 4)))].sort();
    const activeOtRows = await ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['employee_id', 'month', 'work_date', 'hours'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', otQueueEmpIds)
      .where('month', '>=', `${years[0]!}-01`)
      .where('month', '<=', `${years[years.length - 1]!}-12`)
      .where('status', 'in', ['pending_l1', 'pending_final', 'approved'])
      .execute();

    const monthTotals = new Map<string, ReturnType<typeof money>>();
    const dayTotals = new Map<string, ReturnType<typeof money>>();
    const yearTotals = new Map<string, ReturnType<typeof money>>();
    for (const a of activeOtRows) {
      const h = money(a.hours);
      const mk = `${a.employee_id}:${a.month}`;
      monthTotals.set(mk, (monthTotals.get(mk) ?? money(0)).plus(h));
      const dk = `${a.employee_id}:${iso(a.work_date)}`;
      dayTotals.set(dk, (dayTotals.get(dk) ?? money(0)).plus(h));
      const yk = `${a.employee_id}:${a.month.slice(0, 4)}`;
      yearTotals.set(yk, (yearTotals.get(yk) ?? money(0)).plus(h));
    }
    for (const r of targetOts) {
      const flags: HrApprovalAttentionFlag[] = [];
      const yTotal = yearTotals.get(`${r.employee_id}:${r.month.slice(0, 4)}`) ?? money(0);
      const mTotal = monthTotals.get(`${r.employee_id}:${r.month}`) ?? money(0);
      const dTotal = dayTotals.get(`${r.employee_id}:${iso(r.work_date)}`) ?? money(0);
      const annual = evaluateAnnualOvertimeCap(yTotal, otSettings.annualCapHours);
      if (annual.exceedsAnnualCap) flags.push('exceeds_annual_ot_cap');
      else if (annual.nearAnnualCap) flags.push('near_annual_ot_cap');
      if (mTotal.greaterThan(money(HR_OVERTIME_MONTHLY_CAP_HOURS))) {
        flags.push('exceeds_monthly_ot_cap');
      }
      if (dTotal.greaterThan(money(HR_OVERTIME_DAILY_MAX_HOURS))) {
        flags.push('exceeds_daily_ot_cap');
      }
      otFlagsById.set(r.id, flags);
      if (
        annual.exceedsAnnualCap ||
        mTotal.greaterThan(money(HR_OVERTIME_MONTHLY_CAP_HOURS)) ||
        dTotal.greaterThan(money(HR_OVERTIME_DAILY_MAX_HOURS))
      ) {
        otExceedsById.add(r.id);
      }
    }
  }

  // Optional unmatched shift/trip indicator on attendance corrections (informational flag).
  const corrCleanSet = new Set<string>();
  if (targetCorrections.length > 0) {
    const corrEmpIds = [...new Set(targetCorrections.map((r) => r.employee_id))];
    const dates = targetCorrections.map((r) => iso(r.attendance_date)).sort();
    const minDate = dates[0]!;
    const maxDate = dates[dates.length - 1]!;
    const shifts = await ctx.trx
      .selectFrom('ludy_hr.shift_assignment')
      .select(['employee_id', 'work_date'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', corrEmpIds)
      .where('work_date', '>=', minDate)
      .where('work_date', '<=', maxDate)
      .execute();
    const trips = await ctx.trx
      .selectFrom('ludy_hr.business_trip_request')
      .select(['employee_id', 'start_on', 'end_on'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', corrEmpIds)
      .where('status', '=', 'approved')
      .where('end_on', '>=', minDate)
      .where('start_on', '<=', maxDate)
      .execute();

    const shiftKeys = new Set(shifts.map((s) => `${s.employee_id}:${iso(s.work_date)}`));
    const tripsByEmp = new Map<string, Array<{ startOn: string; endOn: string }>>();
    for (const tr of trips) {
      const arr = tripsByEmp.get(tr.employee_id) ?? [];
      arr.push({ startOn: iso(tr.start_on), endOn: iso(tr.end_on) });
      tripsByEmp.set(tr.employee_id, arr);
    }
    for (const c of targetCorrections) {
      const dStr = iso(c.attendance_date);
      const matchShift = shiftKeys.has(`${c.employee_id}:${dStr}`);
      const matchTrip = (tripsByEmp.get(c.employee_id) ?? []).some(
        (t) => dStr >= t.startOn && dStr <= t.endOn,
      );
      if (matchShift || matchTrip) corrCleanSet.add(c.id);
    }
  }

  // Helper: check if [startOn, endOn] overlaps any watch/risk day in dept's 14-day strip.
  const rangeHitsWatchOrRisk = (deptId: string, startOn: string, endOn: string): boolean => {
    for (const date of stripDates) {
      if (date < startOn || date > endOn) continue;
      const risk = deptRiskByDate.get(`${deptId}:${date}`);
      if (risk === 'watch' || risk === 'risk') return true;
    }
    return false;
  };

  // 5. Assemble unified pendingQueue across the 4 L1 operational kinds.
  const pendingQueue: HrTeamManagerQueueItem[] = [];

  for (const r of targetLeaves) {
    if (!r.employee_name || !r.department_id) continue;
    const dept = scope.deptById.get(r.department_id);
    if (!dept) continue;
    const startOn = iso(r.start_on);
    const endOn = iso(r.end_on);
    const selfBlocked = isSelfBlocked(scope, r.employee_id);

    const hasTeammateOverlap = activeApprovedAbsences.some(
      (a) =>
        a.departmentId === dept.id &&
        a.employeeId !== r.employee_id &&
        a.startOn <= endOn &&
        a.endOn >= startOn,
    );
    const hasCoverageOverlap =
      rangeHitsWatchOrRisk(dept.id, startOn, endOn) || hasTeammateOverlap;
    const attentionFlags: string[] = [];
    if (hasCoverageOverlap) attentionFlags.push('team_overlap');

    pendingQueue.push({
      id: r.id,
      kind: 'leave_request',
      subKind: r.kind,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      employeeCode: fallbackEmployeeCode(r.employee_id),
      departmentId: dept.id,
      departmentName: dept.name,
      submittedAt: isoTs(r.created_at),
      summary: `${r.kind} (${startOn} - ${endOn}, ${r.days}d)`,
      dateRange: { startOn, endOn },
      viaDelegation: dept.viaDelegation,
      delegatorUserId: dept.delegatorUserId,
      delegatorName: dept.delegatorName,
      isSelfBlocked: selfBlocked,
      hasCoverageOverlap,
      exceedsOtCap: false,
      cleanBatchEligible: !selfBlocked && !hasCoverageOverlap,
      attentionFlags,
      approvalPayload: { kind: 'leave_request', id: r.id },
    });
  }

  for (const r of targetOts) {
    if (!r.employee_name || !r.department_id) continue;
    const dept = scope.deptById.get(r.department_id);
    if (!dept) continue;
    const workDate = iso(r.work_date);
    const selfBlocked = isSelfBlocked(scope, r.employee_id);
    const hasCoverageOverlap = rangeHitsWatchOrRisk(dept.id, workDate, workDate);
    const exceedsOtCap = otExceedsById.has(r.id);
    const attentionFlags: string[] = [...(otFlagsById.get(r.id) ?? [])];
    if (hasCoverageOverlap) attentionFlags.push('team_overlap');

    pendingQueue.push({
      id: r.id,
      kind: 'overtime_request',
      subKind: r.day_type,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      employeeCode: fallbackEmployeeCode(r.employee_id),
      departmentId: dept.id,
      departmentName: dept.name,
      submittedAt: isoTs(r.created_at),
      summary: `OT ${workDate} (${r.hours}h, ${r.day_type})`,
      dateRange: { startOn: workDate, endOn: workDate },
      viaDelegation: dept.viaDelegation,
      delegatorUserId: dept.delegatorUserId,
      delegatorName: dept.delegatorName,
      isSelfBlocked: selfBlocked,
      hasCoverageOverlap,
      exceedsOtCap,
      cleanBatchEligible: !selfBlocked && !hasCoverageOverlap && !exceedsOtCap,
      attentionFlags,
      approvalPayload: { kind: 'overtime_request', id: r.id },
    });
  }

  for (const r of targetCorrections) {
    if (!r.employee_name || !r.department_id) continue;
    const dept = scope.deptById.get(r.department_id);
    if (!dept) continue;
    const attDate = iso(r.attendance_date);
    const selfBlocked = isSelfBlocked(scope, r.employee_id);
    const hasCoverageOverlap = rangeHitsWatchOrRisk(dept.id, attDate, attDate);
    const attentionFlags: string[] = [];
    if (!corrCleanSet.has(r.id)) attentionFlags.push('correction_unmatched');
    if (hasCoverageOverlap) attentionFlags.push('team_overlap');

    pendingQueue.push({
      id: r.id,
      kind: 'attendance_correction',
      subKind: r.kind,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      employeeCode: fallbackEmployeeCode(r.employee_id),
      departmentId: dept.id,
      departmentName: dept.name,
      submittedAt: isoTs(r.created_at),
      summary: `${r.kind} (${attDate})`,
      dateRange: { startOn: attDate, endOn: attDate },
      viaDelegation: dept.viaDelegation,
      delegatorUserId: dept.delegatorUserId,
      delegatorName: dept.delegatorName,
      isSelfBlocked: selfBlocked,
      hasCoverageOverlap,
      exceedsOtCap: false,
      cleanBatchEligible: !selfBlocked && !hasCoverageOverlap,
      attentionFlags,
      approvalPayload: { kind: 'attendance_correction', id: r.id },
    });
  }

  for (const r of targetSwaps) {
    if (!r.department_id) continue;
    const dept = scope.deptById.get(r.department_id);
    if (!dept) continue;
    const reqName = rosterNameById.get(r.requester_employee_id);
    const tgtName = rosterNameById.get(r.target_employee_id);
    if (!reqName || !tgtName) continue;
    const workDate = iso(r.work_date);
    const selfBlocked =
      (scope.callerEmployeeId === r.requester_employee_id ||
        scope.callerEmployeeId === r.target_employee_id) &&
      !scope.soleOwner;
    const hasCoverageOverlap = rangeHitsWatchOrRisk(dept.id, workDate, workDate);
    const attentionFlags: string[] = [];
    if (hasCoverageOverlap) attentionFlags.push('team_overlap');

    pendingQueue.push({
      id: r.id,
      kind: 'shift_swap',
      subKind: 'shift_swap',
      employeeId: r.requester_employee_id,
      employeeName: `${reqName} -> ${tgtName}`,
      employeeCode: fallbackEmployeeCode(r.requester_employee_id),
      departmentId: dept.id,
      departmentName: dept.name,
      submittedAt: isoTs(r.created_at),
      summary: `Shift swap (${workDate})`,
      dateRange: { startOn: workDate, endOn: workDate },
      viaDelegation: dept.viaDelegation,
      delegatorUserId: dept.delegatorUserId,
      delegatorName: dept.delegatorName,
      isSelfBlocked: selfBlocked,
      hasCoverageOverlap,
      exceedsOtCap: false,
      cleanBatchEligible: !selfBlocked && !hasCoverageOverlap,
      attentionFlags,
      approvalPayload: { kind: 'shift_swap', id: r.id },
    });
  }

  pendingQueue.sort(
    (a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.id.localeCompare(b.id),
  );

  const pendingCount = pendingQueue.length;
  const cleanBatchEligibleCount = pendingQueue.filter((i) => i.cleanBatchEligible).length;
  const highRiskDaysCount = coverageStrip.filter((d) => d.riskLevel === 'risk').length;
  const watchDaysCount = coverageStrip.filter((d) => d.riskLevel === 'watch').length;
  const otCapWatchCount = otCapWatch.length;

  return {
    managesTeam: true,
    asOfDate,
    departments,
    selectedDepartmentId,
    kpis: {
      pendingCount,
      cleanBatchEligibleCount,
      highRiskDaysCount,
      watchDaysCount,
      otCapWatchCount,
    },
    coverageStrip,
    pendingQueue,
    otCapWatch,
  };
}

export const teamManagerConsoleRead = defineQuery({
  name: 'hr.team.manager_console.read',
  input: zHrTeamManagerConsoleReadInput,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrTeamManagerConsoleResult> =>
    computeTeamManagerConsole(ctx, input),
});

export const teamManagerConsoleAiStatus = defineQuery({
  name: 'hr.team.manager_console.ai_status',
  input: zHrTeamManagerConsoleAiStatusInput,
  access: STAFF_ROLES,
  handler: async (
    ctx,
    input: HrTeamManagerConsoleAiStatusInput,
  ): Promise<HrTeamManagerConsoleAiStatusResult> => {
    const parsed = zHrTeamManagerConsoleAiStatusInput.parse(input);
    const todayVn = vietnamToday(new Date());
    const scope = await resolveManagerConsoleScope(ctx, todayVn);
    if (parsed.departmentId !== undefined && !scope.deptById.has(parsed.departmentId)) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Bạn không quản lý hoặc không được ủy quyền duyệt cấp 1 cho bộ phận này',
      );
    }
    if (scope.departments.length === 0) {
      return { aiStopped: false, aiBudgetSpent: false };
    }
    const meta = await readHrSelfAiMeta(ctx, false);
    return {
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
    };
  },
});

export const teamManagerConsoleAiAudit = defineCommand({
  name: 'hr.team.manager_console.ai_audit',
  input: zHrTeamManagerConsoleAiAuditCommandInput,
  risk: 'R0',
  sideEffect: 'none',
  access: STAFF_ROLES,
  writes: [],
  handler: async (
    ctx,
    input: HrTeamManagerConsoleAiAuditCommandInput,
  ): Promise<{ ok: true }> => {
    const parsed = zHrTeamManagerConsoleAiAuditCommandInput.parse(input);
    const todayVn = vietnamToday(ctx.now);
    const scope = await resolveManagerConsoleScope(ctx, todayVn);
    if (scope.departments.length === 0) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Bạn không quản lý hoặc không được ủy quyền duyệt cấp 1 cho bộ phận nào',
      );
    }
    ctx.audit({
      asOfDate: parsed.asOfDate,
      departmentCount: parsed.departmentCount,
      pendingCount: parsed.pendingCount,
      highRiskDaysCount: parsed.highRiskDaysCount,
      otCapWatchCount: parsed.otCapWatchCount,
      aiMode: parsed.aiMode,
    });
    return { ok: true };
  },
});

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() command collection shape.
export const hrTeamManagerConsoleCommands: CommandDef<any, any>[] = [
  teamManagerConsoleAiAudit,
];

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() query collection shape.
export const hrTeamManagerConsoleQueries: QueryDef<any, any>[] = [
  teamManagerConsoleRead,
  teamManagerConsoleAiStatus,
];
