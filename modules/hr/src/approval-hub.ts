// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 12B (#6671, S12-2): Unified HR Approval Hub, Batch Approve Clean Operational Groups,
// and Out-of-Office Date-Bounded Approval Delegation (`ludy_hr.approval_delegation`).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { memberProfiles } from '@ludy/kernel';
import {
  HR_APPROVAL_BATCH_FORBIDDEN_KINDS,
  HR_OVERTIME_DAILY_MAX_HOURS,
  HR_OVERTIME_MONTHLY_CAP_HOURS,
  auditValue,
  tableWrite,
  vietnamToday,
  zHrApprovalDelegationCreate,
  zHrApprovalDelegationList,
  zHrApprovalDelegationRevoke,
  zHrApprovalTriageAsk,
  zHrApprovalTriageAudit,
  zHrApprovalsBatchDecide,
  zHrApprovalsInboxAsk,
  type HrApprovalAttentionFlag,
  type HrApprovalDelegationCreate,
  type HrApprovalDelegationList,
  type HrApprovalDelegationListResult,
  type HrApprovalDelegationRevoke,
  type HrApprovalDelegationView,
  type HrApprovalHubKind,
  type HrApprovalInboxItem,
  type HrApprovalManagedEntity,
  type HrApprovalMemberOption,
  type HrApprovalTriageAiState,
  type HrApprovalsBatchDecide,
  type HrApprovalsBatchDecideResult,
  type HrApprovalsBatchItemResult,
  type HrApprovalsInboxAsk,
  type HrApprovalsInboxResult,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { assertLegalEntityAllowed, memberLabel, resolveEntity, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { evaluateAnnualOvertimeCap, readOvertimeSettings } from './overtime.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { resolveSelfEmployee, STAFF_ROLES } from './self-helpers.ts';
import { isSoleOwnerOrg, normalizeStage6bMoney } from './stage6b-shared.ts';
import { computeTeammateOverlaps } from './team-directory.ts';

const DELEGATION_TABLE = hrManifest.tables.ludy_hr.approval_delegation;

const delegationNotFound = () =>
  new DomainError('HR_APPROVAL_DELEGATION_NOT_FOUND', 404, 'Không tìm thấy ủy quyền duyệt đơn này');

const batchForbiddenError = (message: string) =>
  new DomainError('HR_APPROVAL_BATCH_FORBIDDEN_KIND', 403, message);

const FORBIDDEN_BATCH_KIND_SET = new Set<string>(HR_APPROVAL_BATCH_FORBIDDEN_KINDS);

export interface HrApprovalTriageAiSource {
  todayVn: string;
  cleanGroupCount: number;
  needsReviewCount: number;
  mfaExcludedCount: number;
  items: Array<{
    alias: string;
    kind: HrApprovalHubKind;
    subKind: string | null;
    workDate: string | null;
    approvalStage: 'l1' | 'final' | 'single';
    isBatchEligible: boolean;
    attentionFlags: string[];
  }>;
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

function isoTs(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoTsNullable(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return isoTs(value);
}

interface RawDelegationRow {
  id: string;
  legal_entity_id: string;
  delegator_user_id: string;
  delegate_user_id: string;
  starts_on: Date | string;
  ends_on: Date | string;
  scope: 'hr_operational';
  note: string | null;
  status: 'active' | 'revoked';
  revoked_by: string | null;
  revoked_at: Date | string | null;
  created_at: Date | string;
}

async function hydrateDelegationViews(
  trx: QueryContext['trx'],
  rows: readonly RawDelegationRow[],
  todayVn: string,
): Promise<HrApprovalDelegationView[]> {
  if (rows.length === 0) return [];
  const userIds = [
    ...new Set(rows.flatMap((r) => [r.delegator_user_id, r.delegate_user_id])),
  ];
  const profiles = await memberProfiles(trx, userIds);
  return rows.map((r) => {
    const startsOn = iso(r.starts_on);
    const endsOn = iso(r.ends_on);
    const isActiveToday = r.status === 'active' && startsOn <= todayVn && endsOn >= todayVn;
    return {
      id: r.id,
      legalEntityId: r.legal_entity_id,
      delegatorUserId: r.delegator_user_id,
      delegatorName: memberLabel(profiles.get(r.delegator_user_id)) ?? '',
      delegateUserId: r.delegate_user_id,
      delegateName: memberLabel(profiles.get(r.delegate_user_id)) ?? '',
      startsOn,
      endsOn,
      scope: 'hr_operational',
      note: r.note,
      status: r.status,
      isActiveToday,
      revokedBy: r.revoked_by,
      revokedAt: isoTsNullable(r.revoked_at),
      createdAt: isoTs(r.created_at),
    };
  });
}

async function loadActiveDelegationsForDelegate(
  trx: QueryContext['trx'],
  orgId: string,
  delegateUserId: string,
  todayVn: string,
): Promise<HrApprovalDelegationView[]> {
  const rows = (await trx
    .selectFrom('ludy_hr.approval_delegation')
    .select([
      'id',
      'legal_entity_id',
      'delegator_user_id',
      'delegate_user_id',
      'starts_on',
      'ends_on',
      'scope',
      'note',
      'status',
      'revoked_by',
      'revoked_at',
      'created_at',
    ])
    .where('org_id', '=', orgId)
    .where('delegate_user_id', '=', delegateUserId)
    .where('status', '=', 'active')
    .where('scope', '=', 'hr_operational')
    .where('starts_on', '<=', todayVn)
    .where('ends_on', '>=', todayVn)
    .orderBy('starts_on', 'asc')
    .orderBy('id', 'asc')
    .execute()) as RawDelegationRow[];
  return hydrateDelegationViews(trx, rows, todayVn);
}

interface CallerApprovalScope {
  callerUserId: string;
  role: 'owner' | 'admin' | 'member';
  isAdmin: boolean;
  soleOwner: boolean;
  callerEmployeeId: string | null;
  managedDeptIds: Set<string>;
  delegatedDeptMap: Map<string, { delegatorUserId: string; delegatorName: string; legalEntityId: string }>;
  activeDelegationsAsDelegate: HrApprovalDelegationView[];
}

function approvalDelegationScopeKey(delegatorUserId: string, legalEntityId: string): string {
  return `${delegatorUserId}:${legalEntityId}`;
}

async function resolveCallerApprovalScope(
  trx: QueryContext['trx'],
  orgId: string,
  callerUserId: string,
  roleRaw: MemberRole | null | undefined,
  todayVn: string,
): Promise<CallerApprovalScope> {
  if (!roleRaw || roleRaw === 'viewer') {
    throw new DomainError('FORBIDDEN', 403, 'Người xem (viewer) không có quyền xem hoặc duyệt đơn nhân sự');
  }
  const role = roleRaw as 'owner' | 'admin' | 'member';
  const isAdmin = role === 'owner' || role === 'admin';
  const [callerEmp, soleOwner, activeDelegationsAsDelegate, orgDepts] = await Promise.all([
    resolveSelfEmployee(trx, orgId, callerUserId),
    isAdmin ? isSoleOwnerOrg(trx, orgId, callerUserId, role) : Promise.resolve(false),
    loadActiveDelegationsForDelegate(trx, orgId, callerUserId, todayVn),
    trx
      .selectFrom('ludy_hr.department')
      .select(['id', 'legal_entity_id', 'manager_user_id', 'archived_at'])
      .where('org_id', '=', orgId)
      .where('archived_at', 'is', null)
      .execute(),
  ]);

  const managedDeptIds = new Set<string>();
  const delegationByScope = new Map<string, HrApprovalDelegationView>();
  for (const d of activeDelegationsAsDelegate) {
    const scopeKey = approvalDelegationScopeKey(d.delegatorUserId, d.legalEntityId);
    if (!delegationByScope.has(scopeKey)) {
      delegationByScope.set(scopeKey, d);
    }
  }

  const delegatedDeptMap = new Map<string, { delegatorUserId: string; delegatorName: string; legalEntityId: string }>();
  for (const dept of orgDepts) {
    if (dept.manager_user_id === callerUserId) {
      managedDeptIds.add(dept.id);
    } else if (dept.manager_user_id) {
      const del = delegationByScope.get(approvalDelegationScopeKey(dept.manager_user_id, dept.legal_entity_id));
      if (del && del.legalEntityId === dept.legal_entity_id) {
        delegatedDeptMap.set(dept.id, {
          delegatorUserId: del.delegatorUserId,
          delegatorName: del.delegatorName,
          legalEntityId: dept.legal_entity_id,
        });
      }
    }
  }

  return {
    callerUserId,
    role,
    isAdmin,
    soleOwner,
    callerEmployeeId: callerEmp?.id ?? null,
    managedDeptIds,
    delegatedDeptMap,
    activeDelegationsAsDelegate,
  };
}

function l1DeptMeta(
  scope: CallerApprovalScope,
  departmentId: string | null,
  legalEntityId?: string,
): { authorizedL1: boolean; viaDelegation: boolean; delegatorUserId: string | null; delegatorName: string | null } {
  if (departmentId !== null) {
    if (scope.managedDeptIds.has(departmentId)) {
      return { authorizedL1: true, viaDelegation: false, delegatorUserId: null, delegatorName: null };
    }
    const del = scope.delegatedDeptMap.get(departmentId);
    if (del && (legalEntityId === undefined || del.legalEntityId === legalEntityId)) {
      return {
        authorizedL1: true,
        viaDelegation: true,
        delegatorUserId: del.delegatorUserId,
        delegatorName: del.delegatorName,
      };
    }
  }
  return {
    authorizedL1: scope.isAdmin,
    viaDelegation: false,
    delegatorUserId: null,
    delegatorName: null,
  };
}

function isSelfBlocked(scope: CallerApprovalScope, employeeId: string): boolean {
  return scope.callerEmployeeId === employeeId && !scope.soleOwner;
}

function isInboxItemVisible(scope: CallerApprovalScope, isL1Stage: boolean, authorizedL1: boolean): boolean {
  return scope.isAdmin || (isL1Stage && authorizedL1);
}

async function computeInboxPayload(
  ctx: { trx: QueryContext['trx']; orgId: string; actor: QueryContext['actor']; role: MemberRole | null },
  input: { legalEntityId?: string | undefined; departmentId?: string | undefined; kind?: HrApprovalHubKind | undefined; limit: number },
  todayVn: string,
): Promise<HrApprovalsInboxResult> {
  const callerUserId = userOf(ctx.actor);
  const scope = await resolveCallerApprovalScope(ctx.trx, ctx.orgId, callerUserId, ctx.role, todayVn);
  const memberAllowedDepts = [...new Set([...scope.managedDeptIds, ...scope.delegatedDeptMap.keys()])];

  if (!scope.isAdmin && memberAllowedDepts.length === 0) {
    return {
      todayVn,
      callerRole: scope.role,
      items: [],
      counts: { total: 0, batchEligible: 0, needsReview: 0, mfaExcluded: 0, delegated: 0 },
      activeDelegationsAsDelegate: scope.activeDelegationsAsDelegate,
    };
  }

  const wants = (k: HrApprovalHubKind) => input.kind === undefined || input.kind === k;
  const perSourceLimit = Math.min(input.limit, 100);
  const filterDepts =
    input.departmentId !== undefined
      ? scope.isAdmin || memberAllowedDepts.includes(input.departmentId)
        ? [input.departmentId]
        : []
      : scope.isAdmin
        ? null
        : memberAllowedDepts;

  if (filterDepts !== null && filterDepts.length === 0) {
    return {
      todayVn,
      callerRole: scope.role,
      items: [],
      counts: { total: 0, batchEligible: 0, needsReview: 0, mfaExcluded: 0, delegated: 0 },
      activeDelegationsAsDelegate: scope.activeDelegationsAsDelegate,
    };
  }

  // 1. Leave requests
  const leavePromise = wants('leave_request')
    ? (() => {
        let q = ctx.trx
          .selectFrom('ludy_hr.leave_request as r')
          .leftJoin('ludy_hr.department as d', (j) => j.onRef('d.org_id', '=', 'r.org_id').onRef('d.id', '=', 'r.department_id'))
          .select([
            'r.id',
            'r.legal_entity_id',
            'r.employee_id',
            sql<string | null>`ludy_hr.leave_request_employee_name(r.org_id, r.id)`.as('employee_name'),
            'r.department_id',
            'd.name as department_name',
            'r.start_on',
            'r.end_on',
            'r.kind',
            'r.days',
            'r.status',
            'r.created_at',
          ])
          .where('r.org_id', '=', ctx.orgId)
          .where('r.status', 'in', scope.isAdmin ? ['pending_l1', 'pending_final'] : ['pending_l1']);
        if (input.legalEntityId) q = q.where('r.legal_entity_id', '=', input.legalEntityId);
        if (filterDepts) q = q.where('r.department_id', 'in', filterDepts);
        return q.orderBy('r.created_at', 'desc').limit(perSourceLimit).execute();
      })()
    : Promise.resolve([]);

  // 2. Overtime requests
  const otPromise = wants('overtime_request')
    ? (() => {
        let q = ctx.trx
          .selectFrom('ludy_hr.overtime_request as ot')
          .leftJoin('ludy_hr.department as d', (j) => j.onRef('d.org_id', '=', 'ot.org_id').onRef('d.id', '=', 'ot.department_id'))
          .select([
            'ot.id',
            'ot.legal_entity_id',
            'ot.employee_id',
            sql<string | null>`ludy_hr.overtime_request_employee_name(ot.org_id, ot.id)`.as('employee_name'),
            'ot.department_id',
            'd.name as department_name',
            'ot.month',
            'ot.work_date',
            'ot.hours',
            'ot.day_type',
            'ot.status',
            'ot.created_at',
          ])
          .where('ot.org_id', '=', ctx.orgId)
          .where('ot.status', 'in', scope.isAdmin ? ['pending_l1', 'pending_final'] : ['pending_l1']);
        if (input.legalEntityId) q = q.where('ot.legal_entity_id', '=', input.legalEntityId);
        if (filterDepts) q = q.where('ot.department_id', 'in', filterDepts);
        return q.orderBy('ot.created_at', 'desc').limit(perSourceLimit).execute();
      })()
    : Promise.resolve([]);

  // 3. Attendance corrections
  const correctionPromise = wants('attendance_correction')
    ? (() => {
        let q = ctx.trx
          .selectFrom('ludy_hr.attendance_correction_request as c')
          .leftJoin('ludy_hr.department as d', (j) => j.onRef('d.org_id', '=', 'c.org_id').onRef('d.id', '=', 'c.department_id'))
          .select([
            'c.id',
            'c.legal_entity_id',
            'c.employee_id',
            sql<string | null>`ludy_hr.attendance_correction_employee_name(c.org_id, c.id)`.as('employee_name'),
            'c.department_id',
            'd.name as department_name',
            'c.kind',
            'c.attendance_date',
            'c.status',
            'c.created_at',
          ])
          .where('c.org_id', '=', ctx.orgId)
          .where('c.status', 'in', scope.isAdmin ? ['pending', 'pending_l1', 'pending_final'] : ['pending', 'pending_l1']);
        if (input.legalEntityId) q = q.where('c.legal_entity_id', '=', input.legalEntityId);
        if (filterDepts) q = q.where('c.department_id', 'in', filterDepts);
        return q.orderBy('c.created_at', 'desc').limit(perSourceLimit).execute();
      })()
    : Promise.resolve([]);

  // 4. Shift swaps
  const swapPromise = wants('shift_swap')
    ? (() => {
        let q = ctx.trx
          .selectFrom('ludy_hr.shift_swap_request as s')
          .leftJoin('ludy_hr.department as d', (j) => j.onRef('d.org_id', '=', 's.org_id').onRef('d.id', '=', 's.department_id'))
          .select([
            's.id',
            's.legal_entity_id',
            's.requester_employee_id',
            's.target_employee_id',
            's.department_id',
            'd.name as department_name',
            's.work_date',
            's.status',
            's.created_at',
          ])
          .where('s.org_id', '=', ctx.orgId)
          .where('s.status', '=', 'pending');
        if (input.legalEntityId) q = q.where('s.legal_entity_id', '=', input.legalEntityId);
        if (filterDepts) q = q.where('s.department_id', 'in', filterDepts);
        return q.orderBy('s.created_at', 'desc').limit(perSourceLimit).execute();
      })()
    : Promise.resolve([]);

  // 5. Business trips
  const tripPromise = wants('business_trip')
    ? (() => {
        let q = ctx.trx
          .selectFrom('ludy_hr.business_trip_request as t')
          .leftJoin('ludy_hr.department as d', (j) => j.onRef('d.org_id', '=', 't.org_id').onRef('d.id', '=', 't.department_id'))
          .select([
            't.id',
            't.legal_entity_id',
            't.employee_id',
            sql<string | null>`ludy_hr.hr_stage6b_request_employee_name(t.org_id, 'business_trip', t.id)`.as('employee_name'),
            't.department_id',
            'd.name as department_name',
            't.destination',
            't.start_on',
            't.end_on',
            't.estimated_allowance',
            't.status',
            't.created_at',
          ])
          .where('t.org_id', '=', ctx.orgId)
          .where('t.status', 'in', scope.isAdmin ? ['pending_l1', 'pending_final'] : ['pending_l1']);
        if (input.legalEntityId) q = q.where('t.legal_entity_id', '=', input.legalEntityId);
        if (filterDepts) q = q.where('t.department_id', 'in', filterDepts);
        return q.orderBy('t.created_at', 'desc').limit(perSourceLimit).execute();
      })()
    : Promise.resolve([]);

  // 6 & 7. Profile changes & Employment letters (owner/admin only)
  const profilePromise =
    scope.isAdmin && wants('profile_change')
      ? (() => {
          let q = ctx.trx
            .selectFrom('ludy_hr.employee_profile_change_request as p')
            .innerJoin('ludy_hr.payroll_employee as e', (j) =>
              j.onRef('e.org_id', '=', 'p.org_id').onRef('e.id', '=', 'p.employee_id'),
            )
            .leftJoin('ludy_hr.department as d', (j) =>
              j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
            )
            .select([
              'p.id',
              'p.legal_entity_id',
              'p.employee_id',
              'e.display_name as employee_name',
              'e.erased_at',
              'e.department_id',
              'd.name as department_name',
              'p.request_kind',
              'p.proposed_bank_code',
              'p.proposed_bank_account_masked',
              'p.status',
              'p.created_at',
            ])
            .where('p.org_id', '=', ctx.orgId)
            .where('p.status', '=', 'pending')
            .where('e.erased_at', 'is', null);
          if (input.legalEntityId) q = q.where('p.legal_entity_id', '=', input.legalEntityId);
          if (input.departmentId) q = q.where('e.department_id', '=', input.departmentId);
          return q.orderBy('p.created_at', 'desc').limit(perSourceLimit).execute();
        })()
      : Promise.resolve([]);

  const letterPromise =
    scope.isAdmin && wants('employment_letter')
      ? (() => {
          let q = ctx.trx
            .selectFrom('ludy_hr.employment_letter_request as l')
            .innerJoin('ludy_hr.payroll_employee as e', (j) =>
              j.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.employee_id'),
            )
            .leftJoin('ludy_hr.department as d', (j) =>
              j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
            )
            .select([
              'l.id',
              'l.legal_entity_id',
              'l.employee_id',
              'e.display_name as employee_name',
              'e.erased_at',
              'e.department_id',
              'd.name as department_name',
              'l.letter_kind',
              'l.include_salary',
              'l.status',
              'l.created_at',
            ])
            .where('l.org_id', '=', ctx.orgId)
            .where('l.status', '=', 'pending')
            .where('e.erased_at', 'is', null);
          if (input.legalEntityId) q = q.where('l.legal_entity_id', '=', input.legalEntityId);
          if (input.departmentId) q = q.where('e.department_id', '=', input.departmentId);
          return q.orderBy('l.created_at', 'desc').limit(perSourceLimit).execute();
        })()
      : Promise.resolve([]);

  const [leaveRows, otRows, correctionRows, swapRows, tripRows, profileRows, letterRows] = await Promise.all([
    leavePromise,
    otPromise,
    correctionPromise,
    swapPromise,
    tripPromise,
    profilePromise,
    letterPromise,
  ]);

  // Enrich overlaps, OT caps, correction shift/trip matches, and swap employee names in parallel
  const [leaveOverlaps, tripOverlaps, otEvalMap, corrCleanSet, swapEmpNameMap] = await Promise.all([
    leaveRows.length > 0
      ? computeTeammateOverlaps(
          ctx.trx,
          ctx.orgId,
          leaveRows.map((r) => ({
            id: r.id,
            legalEntityId: r.legal_entity_id,
            employeeId: r.employee_id,
            departmentId: r.department_id,
            startOn: iso(r.start_on),
            endOn: iso(r.end_on),
            status: r.status,
          })),
        )
      : Promise.resolve(new Map()),
    tripRows.length > 0
      ? computeTeammateOverlaps(
          ctx.trx,
          ctx.orgId,
          tripRows.map((r) => ({
            id: r.id,
            legalEntityId: r.legal_entity_id,
            employeeId: r.employee_id,
            departmentId: r.department_id,
            startOn: iso(r.start_on),
            endOn: iso(r.end_on),
            status: r.status,
          })),
        )
      : Promise.resolve(new Map()),
    (async () => {
      const out = new Map<string, HrApprovalAttentionFlag[]>();
      if (otRows.length === 0) return out;
      const empIds = [...new Set(otRows.map((r) => r.employee_id))];
      const years = [...new Set(otRows.map((r) => r.month.slice(0, 4)))].sort();
      const [settings, activeRows] = await Promise.all([
        readOvertimeSettings(ctx.trx, ctx.orgId),
        ctx.trx
          .selectFrom('ludy_hr.overtime_request')
          .select(['employee_id', 'month', 'work_date', 'hours'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', empIds)
          .where('month', '>=', `${years[0]!}-01`)
          .where('month', '<=', `${years[years.length - 1]!}-12`)
          .where('status', 'in', ['pending_l1', 'pending_final', 'approved'])
          .execute(),
      ]);
      const monthTotals = new Map<string, ReturnType<typeof money>>();
      const dayTotals = new Map<string, ReturnType<typeof money>>();
      const yearTotals = new Map<string, ReturnType<typeof money>>();
      for (const a of activeRows) {
        const h = money(a.hours);
        const mk = `${a.employee_id}:${a.month}`;
        monthTotals.set(mk, (monthTotals.get(mk) ?? money(0)).plus(h));
        const dk = `${a.employee_id}:${iso(a.work_date)}`;
        dayTotals.set(dk, (dayTotals.get(dk) ?? money(0)).plus(h));
        const yk = `${a.employee_id}:${a.month.slice(0, 4)}`;
        yearTotals.set(yk, (yearTotals.get(yk) ?? money(0)).plus(h));
      }
      for (const r of otRows) {
        const flags: HrApprovalAttentionFlag[] = [];
        const yTotal = yearTotals.get(`${r.employee_id}:${r.month.slice(0, 4)}`) ?? money(0);
        const mTotal = monthTotals.get(`${r.employee_id}:${r.month}`) ?? money(0);
        const dTotal = dayTotals.get(`${r.employee_id}:${iso(r.work_date)}`) ?? money(0);
        const annual = evaluateAnnualOvertimeCap(yTotal, settings.annualCapHours);
        if (annual.exceedsAnnualCap) flags.push('exceeds_annual_ot_cap');
        else if (annual.nearAnnualCap) flags.push('near_annual_ot_cap');
        if (mTotal.greaterThan(money(HR_OVERTIME_MONTHLY_CAP_HOURS))) flags.push('exceeds_monthly_ot_cap');
        if (dTotal.greaterThan(money(HR_OVERTIME_DAILY_MAX_HOURS))) flags.push('exceeds_daily_ot_cap');
        out.set(r.id, flags);
      }
      return out;
    })(),
    (async () => {
      const cleanIds = new Set<string>();
      if (correctionRows.length === 0) return cleanIds;
      const empIds = [...new Set(correctionRows.map((r) => r.employee_id))];
      const dates = correctionRows.map((r) => iso(r.attendance_date)).sort();
      const minDate = dates[0]!;
      const maxDate = dates[dates.length - 1]!;
      const [shifts, trips] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.shift_assignment')
          .select(['employee_id', 'work_date'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', empIds)
          .where('work_date', '>=', minDate)
          .where('work_date', '<=', maxDate)
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.business_trip_request')
          .select(['employee_id', 'start_on', 'end_on'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', empIds)
          .where('status', '=', 'approved')
          .where('end_on', '>=', minDate)
          .where('start_on', '<=', maxDate)
          .execute(),
      ]);
      const shiftKeys = new Set(shifts.map((s) => `${s.employee_id}:${iso(s.work_date)}`));
      const tripsByEmp = new Map<string, Array<{ startOn: string; endOn: string }>>();
      for (const tr of trips) {
        const arr = tripsByEmp.get(tr.employee_id) ?? [];
        arr.push({ startOn: iso(tr.start_on), endOn: iso(tr.end_on) });
        tripsByEmp.set(tr.employee_id, arr);
      }
      for (const c of correctionRows) {
        const dStr = iso(c.attendance_date);
        const matchShift = shiftKeys.has(`${c.employee_id}:${dStr}`);
        const matchTrip = (tripsByEmp.get(c.employee_id) ?? []).some((t) => dStr >= t.startOn && dStr <= t.endOn);
        if (matchShift || matchTrip) cleanIds.add(c.id);
      }
      return cleanIds;
    })(),
    (async () => {
      const names = new Map<string, string>();
      if (swapRows.length === 0) return names;
      const entityIds = [...new Set(swapRows.map((s) => s.legal_entity_id))];
      const visibleLists = await Promise.all(
        entityIds.map(async (leId) => {
          const { rows } = await sql<{ id: string; display_name: string }>`
            SELECT id, display_name FROM ludy_hr.shift_visible_employees(${ctx.orgId}::uuid, ${leId}::uuid)
          `.execute(ctx.trx);
          return rows;
        }),
      );
      for (const list of visibleLists) {
        for (const emp of list) {
          names.set(emp.id, emp.display_name);
        }
      }
      return names;
    })(),
  ]);

  const items: HrApprovalInboxItem[] = [];

  for (const r of leaveRows) {
    if (!r.employee_name) continue;
    const isL1 = r.status === 'pending_l1';
    const meta = isL1 ? l1DeptMeta(scope, r.department_id, r.legal_entity_id) : { authorizedL1: scope.isAdmin, viaDelegation: false, delegatorUserId: null, delegatorName: null };
    const canApprove = (isL1 ? meta.authorizedL1 : scope.isAdmin) && !isSelfBlocked(scope, r.employee_id);
    if (!isInboxItemVisible(scope, isL1, meta.authorizedL1)) continue;
    const flags: string[] = [];
    if ((leaveOverlaps.get(r.id)?.length ?? 0) > 0) flags.push('team_overlap');
    const startOn = iso(r.start_on);
    const endOn = iso(r.end_on);
    items.push({
      kind: 'leave_request',
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      departmentId: r.department_id,
      departmentName: r.department_name,
      status: r.status,
      approvalStage: isL1 ? 'l1' : 'final',
      canCallerApprove: canApprove,
      viaDelegation: isL1 ? meta.viaDelegation : false,
      delegatorUserId: isL1 ? meta.delegatorUserId : null,
      delegatorName: isL1 ? meta.delegatorName : null,
      isBatchEligible: canApprove && flags.length === 0,
      attentionFlags: flags,
      subKind: r.kind,
      summary: `${r.kind} (${startOn} - ${endOn}, ${r.days}d)`,
      workDate: startOn,
      createdAt: isoTs(r.created_at),
    });
  }

  for (const r of otRows) {
    if (!r.employee_name) continue;
    const isL1 = r.status === 'pending_l1';
    const meta = isL1 ? l1DeptMeta(scope, r.department_id, r.legal_entity_id) : { authorizedL1: scope.isAdmin, viaDelegation: false, delegatorUserId: null, delegatorName: null };
    const canApprove = (isL1 ? meta.authorizedL1 : scope.isAdmin) && !isSelfBlocked(scope, r.employee_id);
    if (!isInboxItemVisible(scope, isL1, meta.authorizedL1)) continue;
    const flags = [...(otEvalMap.get(r.id) ?? [])];
    const workDate = iso(r.work_date);
    items.push({
      kind: 'overtime_request',
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      departmentId: r.department_id,
      departmentName: r.department_name,
      status: r.status,
      approvalStage: isL1 ? 'l1' : 'final',
      canCallerApprove: canApprove,
      viaDelegation: isL1 ? meta.viaDelegation : false,
      delegatorUserId: isL1 ? meta.delegatorUserId : null,
      delegatorName: isL1 ? meta.delegatorName : null,
      isBatchEligible: canApprove && flags.length === 0,
      attentionFlags: flags,
      subKind: r.day_type,
      summary: `OT ${workDate} (${r.hours}h, ${r.day_type})`,
      workDate,
      createdAt: isoTs(r.created_at),
    });
  }

  for (const r of correctionRows) {
    if (!r.employee_name) continue;
    const isL1 = r.status === 'pending' || r.status === 'pending_l1';
    const meta = isL1 ? l1DeptMeta(scope, r.department_id, r.legal_entity_id) : { authorizedL1: scope.isAdmin, viaDelegation: false, delegatorUserId: null, delegatorName: null };
    const canApprove = (isL1 ? meta.authorizedL1 : scope.isAdmin) && !isSelfBlocked(scope, r.employee_id);
    if (!isInboxItemVisible(scope, isL1, meta.authorizedL1)) continue;
    const flags: string[] = [];
    if (!corrCleanSet.has(r.id)) flags.push('correction_unmatched');
    const attDate = iso(r.attendance_date);
    items.push({
      kind: 'attendance_correction',
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      departmentId: r.department_id,
      departmentName: r.department_name,
      status: r.status,
      approvalStage: isL1 ? 'l1' : 'final',
      canCallerApprove: canApprove,
      viaDelegation: isL1 ? meta.viaDelegation : false,
      delegatorUserId: isL1 ? meta.delegatorUserId : null,
      delegatorName: isL1 ? meta.delegatorName : null,
      isBatchEligible: canApprove && flags.length === 0,
      attentionFlags: flags,
      subKind: r.kind,
      summary: `${r.kind} (${attDate})`,
      workDate: attDate,
      createdAt: isoTs(r.created_at),
    });
  }

  for (const r of swapRows) {
    const reqName = swapEmpNameMap.get(r.requester_employee_id);
    const tgtName = swapEmpNameMap.get(r.target_employee_id);
    if (!reqName || !tgtName) continue;
    const meta = l1DeptMeta(scope, r.department_id, r.legal_entity_id);
    const selfSwap =
      (scope.callerEmployeeId === r.requester_employee_id || scope.callerEmployeeId === r.target_employee_id) &&
      !scope.soleOwner;
    const canApprove = meta.authorizedL1 && !selfSwap;
    if (!isInboxItemVisible(scope, true, meta.authorizedL1)) continue;
    const workDate = iso(r.work_date);
    items.push({
      kind: 'shift_swap',
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.requester_employee_id,
      employeeName: `${reqName} -> ${tgtName}`,
      departmentId: r.department_id,
      departmentName: r.department_name,
      status: r.status,
      approvalStage: 'single',
      canCallerApprove: canApprove,
      viaDelegation: meta.viaDelegation,
      delegatorUserId: meta.delegatorUserId,
      delegatorName: meta.delegatorName,
      isBatchEligible: canApprove,
      attentionFlags: [],
      subKind: 'shift_swap',
      summary: `Shift swap (${workDate})`,
      workDate,
      createdAt: isoTs(r.created_at),
    });
  }

  for (const r of tripRows) {
    if (!r.employee_name) continue;
    const isL1 = r.status === 'pending_l1';
    const meta = isL1 ? l1DeptMeta(scope, r.department_id, r.legal_entity_id) : { authorizedL1: scope.isAdmin, viaDelegation: false, delegatorUserId: null, delegatorName: null };
    const canApprove = (isL1 ? meta.authorizedL1 : scope.isAdmin) && !isSelfBlocked(scope, r.employee_id);
    if (!isInboxItemVisible(scope, isL1, meta.authorizedL1)) continue;
    const flags: string[] = [];
    if ((tripOverlaps.get(r.id)?.length ?? 0) > 0) flags.push('team_overlap');
    const startOn = iso(r.start_on);
    const endOn = iso(r.end_on);
    const allowance = normalizeStage6bMoney(r.estimated_allowance);
    items.push({
      kind: 'business_trip',
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      departmentId: r.department_id,
      departmentName: r.department_name,
      status: r.status,
      approvalStage: isL1 ? 'l1' : 'final',
      canCallerApprove: canApprove,
      viaDelegation: isL1 ? meta.viaDelegation : false,
      delegatorUserId: isL1 ? meta.delegatorUserId : null,
      delegatorName: isL1 ? meta.delegatorName : null,
      isBatchEligible: canApprove && flags.length === 0,
      attentionFlags: flags,
      subKind: allowance === '0.00' ? 'trip' : 'trip_with_allowance',
      summary: `${r.destination ?? 'Trip'} (${startOn} - ${endOn})`,
      workDate: startOn,
      createdAt: isoTs(r.created_at),
    });
  }

  for (const r of profileRows) {
    const isBank = r.request_kind === 'bank_account';
    const canApprove = scope.isAdmin && !isSelfBlocked(scope, r.employee_id);
    const flags: string[] = isBank ? ['mfa_bank_excluded'] : [];
    items.push({
      kind: 'profile_change',
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      departmentId: r.department_id,
      departmentName: r.department_name,
      status: r.status,
      approvalStage: 'single',
      canCallerApprove: !isBank && canApprove,
      viaDelegation: false,
      delegatorUserId: null,
      delegatorName: null,
      isBatchEligible: !isBank && canApprove,
      attentionFlags: flags,
      subKind: r.request_kind,
      summary: isBank
        ? `Bank account (${r.proposed_bank_code ?? ''} ${r.proposed_bank_account_masked ?? ''})`.trim()
        : `Profile (${r.request_kind})`,
      workDate: null,
      createdAt: isoTs(r.created_at),
    });
  }

  for (const r of letterRows) {
    const canApprove = scope.isAdmin && !isSelfBlocked(scope, r.employee_id);
    const flags: string[] = r.include_salary ? ['income_salary_excluded'] : [];
    items.push({
      kind: 'employment_letter',
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      departmentId: r.department_id,
      departmentName: r.department_name,
      status: r.status,
      approvalStage: 'single',
      canCallerApprove: canApprove,
      viaDelegation: false,
      delegatorUserId: null,
      delegatorName: null,
      isBatchEligible: canApprove && flags.length === 0,
      attentionFlags: flags,
      subKind: r.letter_kind,
      summary: r.letter_kind,
      workDate: null,
      createdAt: isoTs(r.created_at),
    });
  }

  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  const sliced = items.slice(0, input.limit);

  let batchEligible = 0;
  let needsReview = 0;
  let mfaExcluded = 0;
  let delegated = 0;
  for (const item of sliced) {
    if (item.isBatchEligible) batchEligible += 1;
    else needsReview += 1;
    if (item.attentionFlags.includes('mfa_bank_excluded')) mfaExcluded += 1;
    if (item.viaDelegation) delegated += 1;
  }

  return {
    todayVn,
    callerRole: scope.role,
    items: sliced,
    counts: {
      total: sliced.length,
      batchEligible,
      needsReview,
      mfaExcluded,
      delegated,
    },
    activeDelegationsAsDelegate: scope.activeDelegationsAsDelegate,
  };
}

export const approvalsInbox = defineQuery({
  name: 'hr.approvals.inbox',
  input: zHrApprovalsInboxAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrApprovalsInboxAsk): Promise<HrApprovalsInboxResult> => {
    const parsed = zHrApprovalsInboxAsk.parse(input);
    const todayVn = vietnamToday(new Date());
    return computeInboxPayload(ctx, parsed, todayVn);
  },
});

export const approvalsBatchDecide = defineCommand({
  name: 'hr.approvals.batch_decide',
  input: zHrApprovalsBatchDecide,
  risk: 'R2',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  // Intentionally omits `writes`: all mutations execute inside `ctx.run(...)` on the canonical HR commands.
  handler: async (ctx, input: HrApprovalsBatchDecide): Promise<HrApprovalsBatchDecideResult> => {
    const parsed = zHrApprovalsBatchDecide.parse(input);
    const callerUserId = userOf(ctx.actor);
    const todayVn = vietnamToday(ctx.now);
    const scope = await resolveCallerApprovalScope(ctx.trx, ctx.orgId, callerUserId, ctx.role, todayVn);

    const seenKeys = new Set<string>();
    for (const item of parsed.items) {
      if (FORBIDDEN_BATCH_KIND_SET.has(item.kind)) {
        throw batchForbiddenError('Không được duyệt hàng loạt yêu cầu tạm ứng, chi trả tiền hoặc kỷ luật');
      }
      const key = `${item.kind}:${item.id}`;
      if (seenKeys.has(key)) {
        throw new DomainError('VALIDATION', 422, 'Danh sách duyệt hàng loạt chứa đơn bị trùng lặp');
      }
      seenKeys.add(key);
    }

    if (!scope.isAdmin && scope.managedDeptIds.size === 0 && scope.delegatedDeptMap.size === 0) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Bạn không có quyền duyệt hoặc ủy quyền duyệt đang hiệu lực cho các yêu cầu này',
      );
    }

    const profileIds = parsed.items.filter((i) => i.kind === 'profile_change').map((i) => i.id);
    if (profileIds.length > 0) {
      if (!scope.isAdmin) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới xử lý được yêu cầu đổi hồ sơ');
      }
      const profileKinds = await ctx.trx
        .selectFrom('ludy_hr.employee_profile_change_request')
        .select(['id', 'request_kind'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', profileIds)
        .execute();
      if (profileKinds.some((p) => p.request_kind === 'bank_account')) {
        throw batchForbiddenError('Thay đổi tài khoản ngân hàng yêu cầu xác thực MFA từng đơn, không thể duyệt hàng loạt');
      }
    }

    const results: HrApprovalsBatchItemResult[] = [];
    let delegatedCount = 0;

    for (const item of parsed.items) {
      const noteArg = parsed.note !== undefined ? { note: parsed.note } : {};
      const decisionNoteArg = parsed.note !== undefined ? { decisionNote: parsed.note } : {};

      if (item.kind === 'leave_request') {
        const row = await ctx.trx
          .selectFrom('ludy_hr.leave_request')
          .select(['id', 'legal_entity_id', 'department_id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', item.id)
          .executeTakeFirst();
        if (!row) {
          throw new DomainError('HR_LEAVE_REQUEST_NOT_FOUND', 404, 'Không tìm thấy đơn xin nghỉ phép này');
        }
        const meta = l1DeptMeta(scope, row.department_id, row.legal_entity_id);
        const viaDelegation = row.status === 'pending_l1' && meta.viaDelegation;
        if (parsed.decision === 'approve') {
          if (row.status === 'pending_l1') {
            const res = await ctx.run<{ status: string }>('hr.leave_request.approve_l1', { requestId: row.id, ...noteArg });
            results.push({ kind: 'leave_request', id: row.id, status: res.status, viaDelegation });
          } else {
            const res = await ctx.run<{ status: string }>('hr.leave_request.approve_final', { requestId: row.id, ...noteArg });
            results.push({ kind: 'leave_request', id: row.id, status: res.status, viaDelegation: false });
          }
        } else {
          const res = await ctx.run<{ status: string }>('hr.leave_request.reject', { requestId: row.id, ...noteArg });
          results.push({ kind: 'leave_request', id: row.id, status: res.status, viaDelegation });
        }
        if (viaDelegation) delegatedCount += 1;
      } else if (item.kind === 'overtime_request') {
        const row = await ctx.trx
          .selectFrom('ludy_hr.overtime_request')
          .select(['id', 'legal_entity_id', 'department_id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', item.id)
          .executeTakeFirst();
        if (!row) {
          throw new DomainError('HR_OVERTIME_NOT_FOUND', 404, 'Không tìm thấy đơn xin làm thêm giờ này');
        }
        const meta = l1DeptMeta(scope, row.department_id, row.legal_entity_id);
        const viaDelegation = row.status === 'pending_l1' && meta.viaDelegation;
        if (parsed.decision === 'approve') {
          if (row.status === 'pending_l1') {
            const res = await ctx.run<{ status: string }>('hr.overtime.approve_l1', { requestId: row.id, ...noteArg });
            results.push({ kind: 'overtime_request', id: row.id, status: res.status, viaDelegation });
          } else {
            const res = await ctx.run<{ status: string }>('hr.overtime.approve_final', { requestId: row.id, ...noteArg });
            results.push({ kind: 'overtime_request', id: row.id, status: res.status, viaDelegation: false });
          }
        } else {
          const res = await ctx.run<{ status: string }>('hr.overtime.reject', { requestId: row.id, ...noteArg });
          results.push({ kind: 'overtime_request', id: row.id, status: res.status, viaDelegation });
        }
        if (viaDelegation) delegatedCount += 1;
      } else if (item.kind === 'attendance_correction') {
        const row = await ctx.trx
          .selectFrom('ludy_hr.attendance_correction_request')
          .select(['id', 'legal_entity_id', 'department_id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', item.id)
          .executeTakeFirst();
        if (!row) {
          throw new DomainError('HR_ATTENDANCE_CORRECTION_NOT_FOUND', 404, 'Không tìm thấy đơn giải trình công này');
        }
        const isL1 = row.status === 'pending' || row.status === 'pending_l1';
        const meta = l1DeptMeta(scope, row.department_id, row.legal_entity_id);
        const viaDelegation = isL1 && meta.viaDelegation;
        if (parsed.decision === 'approve') {
          if (isL1) {
            const res = await ctx.run<{ status: string }>('hr.attendance.corrections.approve_l1', { requestId: row.id, ...noteArg });
            results.push({ kind: 'attendance_correction', id: row.id, status: res.status, viaDelegation });
          } else {
            const res = await ctx.run<{ status: string }>('hr.attendance.corrections.approve_final', { requestId: row.id, ...noteArg });
            results.push({ kind: 'attendance_correction', id: row.id, status: res.status, viaDelegation: false });
          }
        } else {
          const res = await ctx.run<{ status: string }>('hr.attendance.corrections.reject', { requestId: row.id, ...noteArg });
          results.push({ kind: 'attendance_correction', id: row.id, status: res.status, viaDelegation });
        }
        if (viaDelegation) delegatedCount += 1;
      } else if (item.kind === 'shift_swap') {
        const row = await ctx.trx
          .selectFrom('ludy_hr.shift_swap_request')
          .select(['id', 'legal_entity_id', 'department_id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', item.id)
          .executeTakeFirst();
        if (!row) {
          throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy yêu cầu đổi ca');
        }
        const meta = l1DeptMeta(scope, row.department_id, row.legal_entity_id);
        const viaDelegation = meta.viaDelegation;
        const cmd = parsed.decision === 'approve' ? 'hr.shift_swap.approve' : 'hr.shift_swap.reject';
        const res = await ctx.run<{ status: string }>(cmd, { swapId: row.id, ...decisionNoteArg });
        results.push({ kind: 'shift_swap', id: row.id, status: res.status, viaDelegation });
        if (viaDelegation) delegatedCount += 1;
      } else if (item.kind === 'business_trip') {
        const row = await ctx.trx
          .selectFrom('ludy_hr.business_trip_request')
          .select(['id', 'legal_entity_id', 'department_id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', item.id)
          .executeTakeFirst();
        if (!row) {
          throw new DomainError('HR_BUSINESS_TRIP_NOT_FOUND', 404, 'Không tìm thấy đơn công tác này');
        }
        const meta = l1DeptMeta(scope, row.department_id, row.legal_entity_id);
        const viaDelegation = row.status === 'pending_l1' && meta.viaDelegation;
        if (parsed.decision === 'approve') {
          if (row.status === 'pending_l1') {
            const res = await ctx.run<{ status: string }>('hr.business_trip.approve_l1', { requestId: row.id, ...noteArg });
            results.push({ kind: 'business_trip', id: row.id, status: res.status, viaDelegation });
          } else {
            const res = await ctx.run<{ status: string }>('hr.business_trip.approve_final', { requestId: row.id, ...noteArg });
            results.push({ kind: 'business_trip', id: row.id, status: res.status, viaDelegation: false });
          }
        } else {
          const res = await ctx.run<{ status: string }>('hr.business_trip.reject', { requestId: row.id, ...noteArg });
          results.push({ kind: 'business_trip', id: row.id, status: res.status, viaDelegation });
        }
        if (viaDelegation) delegatedCount += 1;
      } else if (item.kind === 'profile_change') {
        const res = await ctx.run<{ status: string }>('hr.profile_change.decide', {
          requestId: item.id,
          decision: parsed.decision,
          ...decisionNoteArg,
        });
        results.push({ kind: 'profile_change', id: item.id, status: res.status, viaDelegation: false });
      } else if (item.kind === 'employment_letter') {
        const res = await ctx.run<{ status: string }>('hr.employment_letter.decide', {
          requestId: item.id,
          decision: parsed.decision,
          ...decisionNoteArg,
        });
        results.push({ kind: 'employment_letter', id: item.id, status: res.status, viaDelegation: false });
      }
    }

    ctx.audit({
      decision: parsed.decision,
      processedCount: results.length,
      delegatedCount,
      kinds: [...new Set(results.map((r) => r.kind))],
      note: auditValue(DELEGATION_TABLE, 'note', parsed.note ?? null),
    });

    return {
      decision: parsed.decision,
      processedCount: results.length,
      results,
    };
  },
});

export const approvalDelegationList = defineQuery({
  name: 'hr.approvals.delegation.list',
  input: zHrApprovalDelegationList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrApprovalDelegationList): Promise<HrApprovalDelegationListResult> => {
    const parsed = zHrApprovalDelegationList.parse(input);
    const callerUserId = userOf(ctx.actor);
    const todayVn = vietnamToday(new Date());

    let q = ctx.trx
      .selectFrom('ludy_hr.approval_delegation')
      .select([
        'id',
        'legal_entity_id',
        'delegator_user_id',
        'delegate_user_id',
        'starts_on',
        'ends_on',
        'scope',
        'note',
        'status',
        'revoked_by',
        'revoked_at',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .orderBy('starts_on', 'desc')
      .orderBy('created_at', 'desc')
      .limit(parsed.limit ?? 100);

    if (parsed.status && parsed.status !== 'all') {
      q = q.where('status', '=', parsed.status);
    }

    const [rows, members, managedEntityRows] = await Promise.all([
      q.execute(),
      ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id', 'role'])
        .where('org_id', '=', ctx.orgId)
        .where('role', 'in', ['owner', 'admin', 'member'])
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.department as d')
        .innerJoin('ludy_kernel.legal_entity as le', (j) =>
          j.onRef('le.org_id', '=', 'd.org_id').onRef('le.id', '=', 'd.legal_entity_id'),
        )
        .select(['le.id', 'le.name', 'le.is_default'])
        .distinct()
        .where('d.org_id', '=', ctx.orgId)
        .where('d.manager_user_id', '=', callerUserId)
        .where('d.archived_at', 'is', null)
        .orderBy('le.is_default', 'desc')
        .orderBy('le.name', 'asc')
        .orderBy('le.id', 'asc')
        .execute(),
    ]);

    const memberProfilesMap =
      members.length > 0 ? await memberProfiles(ctx.trx, members.map((m) => m.user_id)) : new Map();
    const memberOptions: HrApprovalMemberOption[] = members
      .map((m) => ({
        userId: m.user_id,
        displayName: memberLabel(memberProfilesMap.get(m.user_id)) ?? '',
        role: m.role as 'owner' | 'admin' | 'member',
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));

    const items = await hydrateDelegationViews(ctx.trx, rows as RawDelegationRow[], todayVn);
    const managedEntities: HrApprovalManagedEntity[] = managedEntityRows.map((r) => ({
      id: r.id,
      name: r.name,
    }));
    return { todayVn, items, memberOptions, managedEntities };
  },
});

export const approvalDelegationCreate = defineCommand({
  name: 'hr.approvals.delegation.create',
  input: zHrApprovalDelegationCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'approval_delegation', [
      'org_id',
      'legal_entity_id',
      'delegator_user_id',
      'delegate_user_id',
      'starts_on',
      'ends_on',
      'scope',
      'note',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrApprovalDelegationCreate): Promise<HrApprovalDelegationView> => {
    const parsed = zHrApprovalDelegationCreate.parse(input);
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role || role === 'viewer') {
      throw new DomainError('FORBIDDEN', 403, 'Người xem (viewer) không thể tạo ủy quyền duyệt đơn');
    }
    const isAdmin = role === 'owner' || role === 'admin';
    const delegatorUserId = parsed.delegatorUserId ?? callerUserId;

    if (!isAdmin && delegatorUserId !== callerUserId) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên mới tạo được ủy quyền thay cho người khác');
    }
    if (delegatorUserId === parsed.delegateUserId) {
      throw new DomainError('HR_APPROVAL_DELEGATION_SELF', 422, 'Không thể ủy quyền duyệt đơn cho chính mình');
    }

    const managedDepts = await ctx.trx
      .selectFrom('ludy_hr.department')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('manager_user_id', '=', delegatorUserId)
      .where('archived_at', 'is', null)
      .orderBy('id', 'asc')
      .execute();

    if (!isAdmin && managedDepts.length === 0) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản lý phòng ban hoặc quản trị viên mới tạo được ủy quyền duyệt đơn');
    }

    const activeMembers = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'role'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', 'in', [delegatorUserId, parsed.delegateUserId])
      .where('role', 'in', ['owner', 'admin', 'member'])
      .execute();

    const delegatorMember = activeMembers.find((m) => m.user_id === delegatorUserId);
    const delegateMember = activeMembers.find((m) => m.user_id === parsed.delegateUserId);
    if (!delegatorMember || !delegateMember) {
      throw new DomainError(
        'HR_APPROVAL_DELEGATION_INVALID_MEMBER',
        422,
        'Người ủy quyền và người nhận ủy quyền phải là thành viên đang hoạt động (không phải viewer) của tổ chức',
      );
    }

    const managedEntityIds = [...new Set(managedDepts.map((d) => d.legal_entity_id))];
    let legalEntityId: string;
    if (parsed.legalEntityId !== undefined) {
      legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
      await assertLegalEntityAllowed(ctx, legalEntityId);
      // Members must manage at least one department (guarded above), and any delegator with
      // managed departments must scope delegations to an entity they manage; 0-dept admins can
      // still pass an allowed entity (such as activeEntityId in /hr/attendance).
      if (managedEntityIds.length > 0 && !managedEntityIds.includes(legalEntityId)) {
        if (isAdmin) {
          throw new DomainError(
            'HR_APPROVAL_DELEGATION_ENTITY_UNMANAGED',
            422,
            'Người ủy quyền không quản lý phòng ban nào thuộc pháp nhân này',
          );
        }
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Người ủy quyền không quản lý phòng ban nào thuộc pháp nhân này',
        );
      }
    } else if (managedEntityIds.length === 1) {
      legalEntityId = managedEntityIds[0]!;
      await assertLegalEntityAllowed(ctx, legalEntityId);
    } else if (managedEntityIds.length > 1) {
      throw new DomainError(
        'HR_APPROVAL_DELEGATION_LEGAL_ENTITY_REQUIRED',
        422,
        'Người quản lý phụ trách nhiều pháp nhân, vui lòng chọn pháp nhân cho ủy quyền này',
      );
    } else {
      legalEntityId = await resolveEntity(ctx, undefined);
      await assertLegalEntityAllowed(ctx, legalEntityId);
    }

    const overlapping = await ctx.trx
      .selectFrom('ludy_hr.approval_delegation')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('delegator_user_id', '=', delegatorUserId)
      .where('delegate_user_id', '=', parsed.delegateUserId)
      .where('status', '=', 'active')
      .where('starts_on', '<=', parsed.endsOn)
      .where('ends_on', '>=', parsed.startsOn)
      .limit(1)
      .executeTakeFirst();
    if (overlapping) {
      throw new DomainError(
        'HR_APPROVAL_DELEGATION_OVERLAP',
        409,
        'Đã tồn tại ủy quyền đang hoạt động trùng khoảng thời gian này',
      );
    }

    const inserted = (await ctx.trx
      .insertInto('ludy_hr.approval_delegation')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        delegator_user_id: delegatorUserId,
        delegate_user_id: parsed.delegateUserId,
        starts_on: parsed.startsOn,
        ends_on: parsed.endsOn,
        scope: 'hr_operational',
        note: parsed.note ?? null,
        status: 'active',
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'legal_entity_id',
        'delegator_user_id',
        'delegate_user_id',
        'starts_on',
        'ends_on',
        'scope',
        'note',
        'status',
        'revoked_by',
        'revoked_at',
        'created_at',
      ])
      .executeTakeFirstOrThrow()) as RawDelegationRow;

    ctx.audit({
      delegationId: inserted.id,
      legalEntityId,
      delegatorUserId,
      delegateUserId: parsed.delegateUserId,
      startsOn: parsed.startsOn,
      endsOn: parsed.endsOn,
      note: auditValue(DELEGATION_TABLE, 'note', parsed.note ?? null),
    });

    const todayVn = vietnamToday(ctx.now);
    const [view] = await hydrateDelegationViews(ctx.trx, [inserted], todayVn);
    return view!;
  },
});

export const approvalDelegationRevoke = defineCommand({
  name: 'hr.approvals.delegation.revoke',
  input: zHrApprovalDelegationRevoke,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { delegationId: string }) => ({ type: 'hr.approval_delegation', id: input.delegationId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'approval_delegation', [
      'status',
      'note',
      'revoked_by',
      'revoked_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrApprovalDelegationRevoke): Promise<HrApprovalDelegationView> => {
    const parsed = zHrApprovalDelegationRevoke.parse(input);
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role || role === 'viewer') {
      throw new DomainError('FORBIDDEN', 403, 'Người xem (viewer) không thể thu hồi ủy quyền');
    }
    const isAdmin = role === 'owner' || role === 'admin';

    const existing = await ctx.trx
      .selectFrom('ludy_hr.approval_delegation')
      .select(['id', 'delegator_user_id', 'delegate_user_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.delegationId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw delegationNotFound();

    if (!isAdmin && existing.delegator_user_id !== callerUserId) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người ủy quyền hoặc quản trị viên mới thu hồi được ủy quyền này');
    }
    if (existing.status !== 'active') {
      throw new DomainError('HR_APPROVAL_DELEGATION_ALREADY_REVOKED', 409, 'Ủy quyền này đã được thu hồi trước đó');
    }

    const updated = (await ctx.trx
      .updateTable('ludy_hr.approval_delegation')
      .set({
        status: 'revoked',
        revoked_by: callerUserId,
        revoked_at: ctx.now,
        ...(parsed.note !== undefined ? { note: parsed.note } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'legal_entity_id',
        'delegator_user_id',
        'delegate_user_id',
        'starts_on',
        'ends_on',
        'scope',
        'note',
        'status',
        'revoked_by',
        'revoked_at',
        'created_at',
      ])
      .executeTakeFirstOrThrow()) as RawDelegationRow;

    ctx.audit({
      delegationId: updated.id,
      delegatorUserId: existing.delegator_user_id,
      delegateUserId: existing.delegate_user_id,
      revokedBy: callerUserId,
      note: auditValue(DELEGATION_TABLE, 'note', parsed.note ?? null),
    });

    const todayVn = vietnamToday(ctx.now);
    const [view] = await hydrateDelegationViews(ctx.trx, [updated], todayVn);
    return view!;
  },
});

export const approvalTriageAiSource = defineQuery({
  name: 'hr.approvals.triage_source',
  input: zHrApprovalTriageAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrApprovalTriageAiSource> => {
    userOf(ctx.actor);
    const todayVn = vietnamToday(new Date());
    const [inbox, { rows: aiRows }] = await Promise.all([
      computeInboxPayload(
        ctx,
        {
          ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
          ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
          limit: 100,
        },
        todayVn,
      ),
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
               WHERE k.org_id = ${ctx.orgId}::uuid
                 AND k.released_at IS NULL
                 AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'hr'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'hr', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
    ]);

    const aliasByEmployee = new Map<string, string>();
    const forbiddenNamesSet = new Set<string>();
    const items = inbox.items.slice(0, 40).map((item) => {
      let alias = aliasByEmployee.get(item.employeeId);
      if (!alias) {
        alias = `E${aliasByEmployee.size + 1}`;
        aliasByEmployee.set(item.employeeId, alias);
      }
      for (const part of item.employeeName.split('->')) {
        const trimmed = part.trim();
        if (trimmed.length > 1) forbiddenNamesSet.add(trimmed);
      }
      return {
        alias,
        kind: item.kind,
        subKind: item.subKind,
        workDate: item.workDate,
        approvalStage: item.approvalStage,
        isBatchEligible: item.isBatchEligible,
        attentionFlags: item.attentionFlags,
      };
    });

    return {
      todayVn,
      cleanGroupCount: inbox.counts.batchEligible,
      needsReviewCount: inbox.counts.needsReview,
      mfaExcludedCount: inbox.counts.mfaExcluded,
      items,
      forbiddenNames: [...forbiddenNamesSet],
      aiStopped: aiRows[0]?.ai_stopped === true,
      aiBudgetSpent: aiRows[0]?.budget_spent === true,
    };
  },
});

export const approvalTriageAiAudit = defineCommand({
  name: 'hr.approvals.triage_audit',
  input: zHrApprovalTriageAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      aiStatus: input.aiStatus as HrApprovalTriageAiState,
      cleanGroupCount: input.cleanGroupCount,
      needsReviewCount: input.needsReviewCount,
      mfaExcludedCount: input.mfaExcludedCount,
    });
    return { ok: true };
  },
});

export const hrApprovalHubCommands = [
  approvalsBatchDecide,
  approvalDelegationCreate,
  approvalDelegationRevoke,
  approvalTriageAiAudit,
];

export const hrApprovalHubQueries = [
  approvalsInbox,
  approvalDelegationList,
  approvalTriageAiSource,
];
