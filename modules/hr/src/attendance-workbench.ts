// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 45 (S45-1, #12889, #12939, docs/plan/payroll.md Section 47):
// Exception-First Time, OT & Pre-Payroll Freeze Workbench aggregator and safe batch approval.
// Reuses existing ludy_hr tables and canonical Runtime.execute() commands.
import { sql } from 'kysely';
import {
  HR_ERASED_NAME,
  isGlobalPack,
  localDateInTimeZone,
  localMonthInTimeZone,
  resolveOrgTimezone,
  vietnamToday,
  zHrAttendanceExceptionWorkbenchAiStatusInput,
  zHrAttendanceExceptionWorkbenchBatchApproveCleanInput,
  zHrAttendanceExceptionWorkbenchBatchApproveCleanResult,
  zHrAttendanceExceptionWorkbenchBriefAuditInput,
  zHrAttendanceExceptionWorkbenchBriefInput,
  zHrAttendanceExceptionWorkbenchReadInput,
  zHrAttendanceExceptionWorkbenchReadResult,
  type HrAttendanceExceptionWorkbenchAiStatusInput,
  type HrAttendanceExceptionWorkbenchAiStatusResult,
  type HrAttendanceExceptionWorkbenchBatchApproveCleanInput,
  type HrAttendanceExceptionWorkbenchBatchApproveCleanResult,
  type HrAttendanceExceptionWorkbenchBriefAuditInput,
  type HrAttendanceExceptionWorkbenchBriefInput,
  type HrAttendanceExceptionWorkbenchCapRiskDetail,
  type HrAttendanceExceptionWorkbenchItem,
  type HrAttendanceExceptionWorkbenchReadInput,
  type HrAttendanceExceptionWorkbenchReadResult,
  type HrAttendanceExceptionWorkbenchSkippedItem,
  type HrAttendanceWorkbenchAnomalyKind,
  type HrAttendanceWorkbenchPayrollStatus,
  type HrAttendanceWorkbenchTimesheetStatus,
  type HrAttendanceWorkbenchViewerCapability,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import {
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  lockEmployeeErasure,
  resolveEntity,
  userOf,
} from './employees.ts';
import { lockOvertimeEmployeeMonth, readOvertimeSettings } from './overtime.ts';
import {
  evaluateLaborCodeArt107Caps,
  loadShiftNormalHoursForEmployeeDates,
} from './overtime-caps.ts';
import { isoDate as iso, monthEnd, monthStart } from './payroll-dates.ts';
import { lockOvertimeRun } from './payroll-run.ts';
import { readHrSelfAiMeta } from './self-coworker.ts';
import { resolveSelfEmployee, STAFF_ROLES } from './self-helpers.ts';
import { loadVisibleEmployees } from './shifts.ts';
import { loadDepartmentNameMap } from './stage6b-shared.ts';
import { loadManagedLocationSet, loadWorkLocationLabels } from './work-locations.ts';

type Trx = QueryContext['trx'];

const ZERO = money(0);
const MAX_BUCKET_ROWS = 200;
const FINALIZED_PAYROLL_STATUSES = ['approved', 'paid', 'closed'] as const;
const PENDING_CORRECTION_STATUSES = ['pending', 'pending_l1', 'pending_final'] as const;
const PENDING_OT_STATUSES = ['pending_l1', 'pending_final'] as const;
const GEOFENCE_ANOMALY_STATUSES = ['out_of_zone', 'unverified'] as const;
const HR_OVERTIME_PHYSICAL_MONTH_MAX_HOURS = money(744);

const forbiddenWorkbenchError = () =>
  new DomainError(
    'FORBIDDEN',
    403,
    'Chỉ quản trị nhân sự, quản lý phòng ban, người được ủy quyền duyệt hoặc quản lý chi nhánh mới truy cập được bảng xử lý công',
  );

const forbiddenBatchError = () =>
  new DomainError(
    'FORBIDDEN',
    403,
    'Chỉ quản trị nhân sự, quản lý phòng ban hoặc người được ủy quyền duyệt đang hiệu lực mới duyệt nhanh hàng loạt được',
  );

function isoTs(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoTsNullable(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return isoTs(value);
}

function formatHoursDecimal(raw: DecimalValue): string {
  const fixed = raw.toDecimalPlaces(2).toFixed();
  return fixed.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

function shiftDateDays(isoDay: string, deltaDays: number): Date {
  const base = new Date(`${isoDay}T00:00:00.000Z`);
  return new Date(base.getTime() + deltaDays * 86_400_000);
}

// Matches canonical assertValidCheckPair in attendance-corrections.ts (0..24h inclusive).
function isValidCheckPair(checkIn: Date | null, checkOut: Date | null): boolean {
  if (!checkIn || !checkOut) return true;
  const diffMs = checkOut.getTime() - checkIn.getTime();
  return diffMs >= 0 && diffMs <= 24 * 60 * 60 * 1000;
}

function isGeofenceAnomalyStatus(status: string | null | undefined): boolean {
  return status === 'out_of_zone' || status === 'unverified';
}

async function lockOvertimeEmployeeYear(
  trx: Trx,
  orgId: string,
  employeeId: string,
  year: string,
): Promise<void> {
  const key = `hr_ot_emp_year:${orgId.toLowerCase()}:${employeeId.toLowerCase()}:${year}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

export interface TenantLocaleInfo {
  localizationPack: LocalizationPack;
  isGlobal: boolean;
  orgTimezone: string;
}

async function loadTenantLocaleInfo(trx: Trx, orgId: string): Promise<TenantLocaleInfo> {
  const tenant = await trx
    .selectFrom('ludy_kernel.tenant')
    .select(['localization_pack', 'country_code'])
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  const pack: LocalizationPack = tenant?.localization_pack === 'global' ? 'global' : 'vn';
  const globalPack = isGlobalPack(pack);
  const orgTimezone = resolveOrgTimezone({
    localizationPack: pack,
    countryCode: tenant?.country_code ?? null,
  });
  return { localizationPack: pack, isGlobal: globalPack, orgTimezone };
}

async function readCtxLeScope(trx: Trx): Promise<string[] | null> {
  const { rows } = await sql<{ scope: string[] | null }>`
    SELECT ludy_kernel.ctx_le_scope()::text[] AS scope
  `.execute(trx);
  return rows[0]?.scope ?? null;
}

function isEntityInScope(scope: string[] | null, legalEntityId: string): boolean {
  if (!scope) return false;
  return scope.includes('*') || scope.includes(legalEntityId);
}

export interface WorkbenchCallerScope {
  callerUserId: string;
  isAdmin: boolean;
  leScope: string[] | null;
  viewerCapability: HrAttendanceWorkbenchViewerCapability;
  callerEmployeeId: string | null;
  callerEmployeeLegalEntityId: string | null;
  legalEntityId: string;
  managedDeptIds: Set<string>;
  delegatedDeptIds: Set<string>;
  actionableDeptIds: Set<string>;
  managedLocationIds: Set<string>;
}

async function resolveWorkbenchScope(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'> & { now: Date },
  options: {
    requestedEntityId?: string | undefined;
    requestedDepartmentId?: string | undefined;
    allowBranchManagerOnly: boolean;
  },
): Promise<WorkbenchCallerScope> {
  const callerUserId = userOf(ctx.actor);
  const role = ctx.role;
  if (role !== 'owner' && role !== 'admin' && role !== 'member') {
    throw options.allowBranchManagerOnly ? forbiddenWorkbenchError() : forbiddenBatchError();
  }
  const isAdmin = role === 'owner' || role === 'admin';

  // Match Postgres RLS `is_active_operational_l1_delegate` and `resolveOperationalL1Authority` date basis.
  const delegationToday = vietnamToday(ctx.now);
  const [leScope, selfEmp, directManagedDepts, activeDelegations, managedLocs] = await Promise.all([
    readCtxLeScope(ctx.trx),
    resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId),
    ctx.trx
      .selectFrom('ludy_hr.department')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('manager_user_id', '=', callerUserId)
      .where('archived_at', 'is', null)
      .orderBy('id', 'asc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.approval_delegation')
      .select(['legal_entity_id', 'delegator_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('delegate_user_id', '=', callerUserId)
      .where('status', '=', 'active')
      .where('scope', '=', 'hr_operational')
      .where('starts_on', '<=', delegationToday)
      .where('ends_on', '>=', delegationToday)
      .execute(),
    isAdmin ? Promise.resolve([]) : loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId),
  ]);

  let delegatedDepts: Array<{ id: string; legal_entity_id: string }> = [];
  if (activeDelegations.length > 0) {
    const delegatorIds = [...new Set(activeDelegations.map((d) => d.delegator_user_id))];
    const delegationKeys = new Set(
      activeDelegations.map((d) => `${d.delegator_user_id}:${d.legal_entity_id}`),
    );
    const candidateDepts = await ctx.trx
      .selectFrom('ludy_hr.department as d')
      .innerJoin('ludy_kernel.tenant_member as mgr', (join) =>
        join
          .onRef('mgr.org_id', '=', 'd.org_id')
          .onRef('mgr.user_id', '=', 'd.manager_user_id'),
      )
      .select(['d.id', 'd.legal_entity_id', 'd.manager_user_id'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.archived_at', 'is', null)
      .where('d.manager_user_id', 'in', delegatorIds)
      .where('mgr.role', 'in', ['owner', 'admin', 'member'])
      .orderBy('d.id', 'asc')
      .execute();
    delegatedDepts = candidateDepts
      .filter(
        (d) =>
          d.manager_user_id !== null &&
          delegationKeys.has(`${d.manager_user_id}:${d.legal_entity_id}`),
      )
      .map((d) => ({ id: d.id, legal_entity_id: d.legal_entity_id }));
  }

  const scopedDirectDepts = directManagedDepts.filter((d) => isEntityInScope(leScope, d.legal_entity_id));
  const scopedDelegatedDepts = delegatedDepts.filter((d) => isEntityInScope(leScope, d.legal_entity_id));
  const scopedManagedLocs = managedLocs.filter((l) => isEntityInScope(leScope, l.legal_entity_id));

  if (!isAdmin) {
    const hasDeptScope = scopedDirectDepts.length > 0 || scopedDelegatedDepts.length > 0;
    const hasBranchScope = options.allowBranchManagerOnly && scopedManagedLocs.length > 0;
    if (!hasDeptScope && !hasBranchScope) {
      throw options.allowBranchManagerOnly ? forbiddenWorkbenchError() : forbiddenBatchError();
    }
  }

  let legalEntityId: string;
  if (options.requestedEntityId) {
    if (!isEntityInScope(leScope, options.requestedEntityId)) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền truy cập pháp nhân này');
    }
    legalEntityId = await resolveEntity(ctx, options.requestedEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);
  } else if (!isAdmin) {
    const candidateEntityId =
      scopedDirectDepts[0]?.legal_entity_id ??
      scopedDelegatedDepts[0]?.legal_entity_id ??
      scopedManagedLocs[0]?.legal_entity_id;
    legalEntityId = candidateEntityId ?? (await resolveEntity(ctx, undefined));
    await assertLegalEntityAllowed(ctx, legalEntityId);
  } else {
    const defaultEntity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('is_default', '=', true)
      .executeTakeFirst();
    if (defaultEntity && isEntityInScope(leScope, defaultEntity.id)) {
      legalEntityId = defaultEntity.id;
    } else if (leScope && leScope.length > 0 && !leScope.includes('*')) {
      const allowedEntity = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', leScope)
        .orderBy('id', 'asc')
        .limit(1)
        .executeTakeFirst();
      if (!allowedEntity) {
        throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền truy cập pháp nhân này');
      }
      legalEntityId = allowedEntity.id;
    } else {
      legalEntityId = await resolveEntity(ctx, undefined);
      await assertLegalEntityAllowed(ctx, legalEntityId);
    }
  }

  const entityManagedDepts = scopedDirectDepts.filter((d) => d.legal_entity_id === legalEntityId);
  const entityDelegatedDepts = scopedDelegatedDepts.filter((d) => d.legal_entity_id === legalEntityId);
  const entityManagedLocs = scopedManagedLocs.filter((l) => l.legal_entity_id === legalEntityId);

  const managedDeptIds = new Set(entityManagedDepts.map((d) => d.id));
  const delegatedDeptIds = new Set(entityDelegatedDepts.map((d) => d.id));
  const actionableDeptIds = new Set<string>([...managedDeptIds, ...delegatedDeptIds]);
  const managedLocationIds = new Set(entityManagedLocs.map((l) => l.id));

  if (options.requestedDepartmentId) {
    if (!isAdmin && !actionableDeptIds.has(options.requestedDepartmentId)) {
      throw forbiddenWorkbenchError();
    }
    const deptRow = await ctx.trx
      .selectFrom('ludy_hr.department')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('id', '=', options.requestedDepartmentId)
      .executeTakeFirst();
    if (!deptRow) {
      throw new DomainError('HR_DEPARTMENT_NOT_FOUND', 404, 'Không tìm thấy phòng ban trong pháp nhân này');
    }
  }

  let viewerCapability: HrAttendanceWorkbenchViewerCapability;
  if (isAdmin) {
    viewerCapability = 'admin';
  } else if (managedDeptIds.size > 0) {
    viewerCapability = 'l1_manager';
  } else if (delegatedDeptIds.size > 0) {
    viewerCapability = 'operational_delegate';
  } else {
    viewerCapability = 'branch_manager';
  }

  return {
    callerUserId,
    isAdmin,
    leScope,
    viewerCapability,
    callerEmployeeId: selfEmp?.id ?? null,
    callerEmployeeLegalEntityId: selfEmp?.legal_entity_id ?? null,
    legalEntityId,
    managedDeptIds,
    delegatedDeptIds,
    actionableDeptIds,
    managedLocationIds,
  };
}

// Checks whether the target entity/month has a finalized payroll run using the SECURITY DEFINER helper
// whenever the caller satisfies its entity HR-scope check (admins, linked entity employees, department
// managers, active hr_operational delegates, and branch managers), avoiding RLS blind spots on payroll_run.
async function isEntityPayrollLocked(
  trx: Trx,
  orgId: string,
  scope: WorkbenchCallerScope,
  month: string,
): Promise<boolean> {
  const canUseHelper =
    scope.isAdmin ||
    scope.managedDeptIds.size > 0 ||
    scope.delegatedDeptIds.size > 0 ||
    scope.managedLocationIds.size > 0 ||
    scope.callerEmployeeLegalEntityId === scope.legalEntityId;
  if (canUseHelper) {
    const { rows } = await sql<{ locked: boolean | null }>`
      SELECT ludy_hr.hr_stage6b_payroll_run_locked(${orgId}::uuid, ${scope.legalEntityId}::uuid, ${month}) AS locked
    `.execute(trx);
    return rows[0]?.locked === true;
  }
  const row = await trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id'])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', scope.legalEntityId)
    .where('month', '=', month)
    .where('status', 'in', [...FINALIZED_PAYROLL_STATUSES])
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

interface ApprovedOtBaseline {
  dayHours: Map<string, DecimalValue>;
  monthHours: Map<string, DecimalValue>;
  yearHours: Map<string, DecimalValue>;
}

async function loadApprovedOvertimeBaseline(
  trx: Trx,
  orgId: string,
  employeeIds: readonly string[],
  year: string,
): Promise<ApprovedOtBaseline> {
  const dayHours = new Map<string, DecimalValue>();
  const monthHours = new Map<string, DecimalValue>();
  const yearHours = new Map<string, DecimalValue>();
  const uniqueEmps = [...new Set(employeeIds)];
  if (uniqueEmps.length === 0) return { dayHours, monthHours, yearHours };

  const rows = await trx
    .selectFrom('ludy_hr.overtime_request')
    .select(['employee_id', 'month', 'work_date', 'hours'])
    .where('org_id', '=', orgId)
    .where('employee_id', 'in', uniqueEmps)
    .where('month', '>=', `${year}-01`)
    .where('month', '<=', `${year}-12`)
    .where('status', '=', 'approved')
    .execute();

  for (const r of rows) {
    const h = money(r.hours);
    const dKey = `${r.employee_id}:${iso(r.work_date)}`;
    dayHours.set(dKey, (dayHours.get(dKey) ?? ZERO).plus(h));
    const mKey = `${r.employee_id}:${r.month}`;
    monthHours.set(mKey, (monthHours.get(mKey) ?? ZERO).plus(h));
    const yKey = `${r.employee_id}:${r.month.slice(0, 4)}`;
    yearHours.set(yKey, (yearHours.get(yKey) ?? ZERO).plus(h));
  }
  return { dayHours, monthHours, yearHours };
}

function toCapRiskDetail(
  evalResult: ReturnType<typeof evaluateLaborCodeArt107Caps>,
): HrAttendanceExceptionWorkbenchCapRiskDetail {
  return {
    exceedsDailyCombined12h: evalResult.exceedsDailyCombinedCap,
    exceedsMonthly40h: evalResult.exceedsMonthlyCap,
    nearMonthly40h: evalResult.nearMonthlyCap,
    exceedsAnnualCap: evalResult.exceedsAnnualCap,
    nearAnnualCap: evalResult.nearAnnualCap,
    dailyCombinedHours: evalResult.dailyCombinedHours,
    monthlyOtHours: evalResult.monthlyOtHours,
    annualOtHours: evalResult.annualOtHours,
    annualCapHours: evalResult.annualLimitHours,
    warningCodes: evalResult.warnings.map((w) => w.code),
  };
}

function normalizePayrollStatus(raw: string | undefined): HrAttendanceWorkbenchPayrollStatus {
  if (
    raw === 'draft' ||
    raw === 'calculated' ||
    raw === 'approved' ||
    raw === 'paid' ||
    raw === 'closed'
  ) {
    return raw;
  }
  return 'none';
}

function normalizeTimesheetStatus(raw: string | undefined): HrAttendanceWorkbenchTimesheetStatus {
  if (raw === 'draft' || raw === 'published' || raw === 'locked') {
    return raw;
  }
  return 'not_published';
}

export interface ComputedWorkbenchData {
  result: HrAttendanceExceptionWorkbenchReadResult;
  allItems: HrAttendanceExceptionWorkbenchItem[];
  scope: WorkbenchCallerScope;
  locale: TenantLocaleInfo;
  todayInOrgTz: string;
}

export const ATTENDANCE_WORKBENCH_MAX_BUCKET_ROWS = MAX_BUCKET_ROWS;

export async function computeAttendanceExceptionWorkbenchData(
  ctx: QueryContext,
  parsed: HrAttendanceExceptionWorkbenchReadInput,
  now: Date,
): Promise<ComputedWorkbenchData> {
    const locale = await loadTenantLocaleInfo(ctx.trx, ctx.orgId);
    const todayInOrgTz = localDateInTimeZone(now, locale.orgTimezone);
    const month = parsed.month ?? localMonthInTimeZone(now, locale.orgTimezone);
    const start = monthStart(month);
    const end = monthEnd(month);
    const year = month.slice(0, 4);

    const scope = await resolveWorkbenchScope({ ...ctx, now }, {
      requestedEntityId: parsed.legalEntityId,
      requestedDepartmentId: parsed.departmentId,
      allowBranchManagerOnly: true,
    });

    const explicitDeptId = parsed.departmentId ?? null;
    const deptBucketFilterIds: string[] | null = explicitDeptId
      ? [explicitDeptId]
      : scope.isAdmin
        ? null
        : [...scope.actionableDeptIds];

    const canReadDeptItems = scope.isAdmin || scope.actionableDeptIds.size > 0;
    const canReadAttendanceLogs = scope.isAdmin || scope.managedLocationIds.size > 0;
    const kioskStartUtc = shiftDateDays(start, -1);
    const kioskEndUtc = shiftDateDays(end, 2);
    const kioskMonthSql = sql<boolean>`pg_catalog.to_char(kop.device_recorded_at AT TIME ZONE ${locale.orgTimezone}, 'YYYY-MM') = ${month}`;

    const [
      otSettings,
      periodRow,
      payrollRunRow,
      payrollLockedHelper,
      adminAttendanceLogs,
      branchAttendanceLogs,
      kioskOfflineRows,
      correctionRows,
      overtimeRows,
      visibleEmps,
      entityAggregateCounts,
    ] = await Promise.all([
      readOvertimeSettings(ctx.trx, ctx.orgId),
      ctx.trx
        .selectFrom('ludy_hr.timesheet_period')
        .select(['id', 'status', 'locked_at'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', scope.legalEntityId)
        .where('month', '=', month)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', scope.legalEntityId)
        .where('month', '=', month)
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
      isEntityPayrollLocked(ctx.trx, ctx.orgId, scope, month),
      scope.isAdmin
        ? (async () => {
            let q = ctx.trx
              .selectFrom('ludy_hr.attendance_log as al')
              .innerJoin('ludy_hr.payroll_employee as e', (join) =>
                join.onRef('e.org_id', '=', 'al.org_id').onRef('e.id', '=', 'al.employee_id'),
              )
              .select([
                'al.id',
                'al.employee_id',
                'al.work_date',
                'al.checked_in_at',
                'al.checked_out_at',
                'al.status',
                'al.geofence_status',
                'al.checkout_geofence_status',
                'al.exception_status',
                'al.work_location_id',
                'al.created_at',
                'e.display_name',
                'e.department_id',
              ])
              .where('al.org_id', '=', ctx.orgId)
              .where('al.legal_entity_id', '=', scope.legalEntityId)
              .where('al.work_date', '>=', start)
              .where('al.work_date', '<=', end)
              .where('e.erased_at', 'is', null)
              .where((eb) =>
                eb.or([
                  eb.and([
                    eb('al.work_date', '<', todayInOrgTz),
                    eb.or([
                      eb('al.status', '=', 'missing_checkout'),
                      eb.and([eb('al.checked_in_at', 'is not', null), eb('al.checked_out_at', 'is', null)]),
                    ]),
                  ]),
                  eb('al.exception_status', '=', 'pending'),
                  eb.and([
                    eb.or([
                      eb('al.geofence_status', 'in', [...GEOFENCE_ANOMALY_STATUSES]),
                      eb('al.checkout_geofence_status', 'in', [...GEOFENCE_ANOMALY_STATUSES]),
                    ]),
                    eb.or([
                      eb('al.exception_status', 'is', null),
                      eb('al.exception_status', '=', 'pending'),
                    ]),
                  ]),
                ]),
              );
            if (explicitDeptId) {
              q = q.where('e.department_id', '=', explicitDeptId);
            }
            return q.orderBy('al.work_date', 'desc').orderBy('al.id', 'asc').limit(MAX_BUCKET_ROWS * 2).execute();
          })()
        : Promise.resolve([]),
      !scope.isAdmin && scope.managedLocationIds.size > 0
        ? ctx.trx
            .selectFrom('ludy_hr.attendance_log as al')
            .select([
              'al.id',
              'al.employee_id',
              'al.work_date',
              'al.checked_in_at',
              'al.checked_out_at',
              'al.status',
              'al.geofence_status',
              'al.checkout_geofence_status',
              'al.exception_status',
              'al.work_location_id',
              'al.created_at',
            ])
            .where('al.org_id', '=', ctx.orgId)
            .where('al.legal_entity_id', '=', scope.legalEntityId)
            .where('al.work_location_id', 'in', [...scope.managedLocationIds])
            .where('al.work_date', '>=', start)
            .where('al.work_date', '<=', end)
            .where((eb) =>
              eb.or([
                eb.and([
                  eb('al.work_date', '<', todayInOrgTz),
                  eb.or([
                    eb('al.status', '=', 'missing_checkout'),
                    eb.and([eb('al.checked_in_at', 'is not', null), eb('al.checked_out_at', 'is', null)]),
                  ]),
                ]),
                eb('al.exception_status', '=', 'pending'),
                eb.and([
                  eb.or([
                    eb('al.geofence_status', 'in', [...GEOFENCE_ANOMALY_STATUSES]),
                    eb('al.checkout_geofence_status', 'in', [...GEOFENCE_ANOMALY_STATUSES]),
                  ]),
                  eb.or([
                    eb('al.exception_status', 'is', null),
                    eb('al.exception_status', '=', 'pending'),
                  ]),
                ]),
              ]),
            )
            .orderBy('al.work_date', 'desc')
            .orderBy('al.id', 'asc')
            .limit(MAX_BUCKET_ROWS * 2)
            .execute()
        : Promise.resolve([]),
      canReadAttendanceLogs
        ? (async () => {
            if (scope.isAdmin) {
              let q = ctx.trx
                .selectFrom('ludy_hr.kiosk_offline_punch as kop')
                .innerJoin('ludy_hr.kiosk_device as kd', (join) =>
                  join.onRef('kd.org_id', '=', 'kop.org_id').onRef('kd.id', '=', 'kop.kiosk_device_id'),
                )
                .innerJoin('ludy_hr.payroll_employee as e', (join) =>
                  join.onRef('e.org_id', '=', 'kop.org_id').onRef('e.id', '=', 'kop.employee_id'),
                )
                .select([
                  'kop.id',
                  'kop.employee_id',
                  'kop.punch_kind',
                  'kop.device_recorded_at',
                  'kop.pin_verified',
                  'kop.review_status',
                  'kop.created_at',
                  'kd.work_location_id',
                  'e.display_name as emp_display_name',
                  'e.department_id as emp_department_id',
                ])
                .where('kop.org_id', '=', ctx.orgId)
                .where('kop.legal_entity_id', '=', scope.legalEntityId)
                .where('kop.review_status', '=', 'pending')
                .where('kop.device_recorded_at', '>=', kioskStartUtc)
                .where('kop.device_recorded_at', '<=', kioskEndUtc)
                .where(kioskMonthSql)
                .where('e.erased_at', 'is', null);
              if (explicitDeptId) {
                q = q.where('e.department_id', '=', explicitDeptId);
              }
              return q.orderBy('kop.device_recorded_at', 'desc').orderBy('kop.id', 'asc').limit(MAX_BUCKET_ROWS).execute();
            }
            const branchRows = await ctx.trx
              .selectFrom('ludy_hr.kiosk_offline_punch as kop')
              .innerJoin('ludy_hr.kiosk_device as kd', (join) =>
                join.onRef('kd.org_id', '=', 'kop.org_id').onRef('kd.id', '=', 'kop.kiosk_device_id'),
              )
              .select([
                'kop.id',
                'kop.employee_id',
                'kop.punch_kind',
                'kop.device_recorded_at',
                'kop.pin_verified',
                'kop.review_status',
                'kop.created_at',
                'kd.work_location_id',
              ])
              .where('kop.org_id', '=', ctx.orgId)
              .where('kop.legal_entity_id', '=', scope.legalEntityId)
              .where('kop.review_status', '=', 'pending')
              .where('kop.device_recorded_at', '>=', kioskStartUtc)
              .where('kop.device_recorded_at', '<=', kioskEndUtc)
              .where(kioskMonthSql)
              .where('kd.work_location_id', 'in', [...scope.managedLocationIds])
              .orderBy('kop.device_recorded_at', 'desc')
              .orderBy('kop.id', 'asc')
              .limit(MAX_BUCKET_ROWS)
              .execute();
            return branchRows.map((r) => ({
              ...r,
              emp_display_name: null as string | null,
              emp_department_id: null as string | null,
            }));
          })()
        : Promise.resolve([]),
      canReadDeptItems
        ? (async () => {
            let q = ctx.trx
              .selectFrom('ludy_hr.attendance_correction_request as c')
              .select([
                'c.id',
                'c.employee_id',
                'c.department_id',
                'c.kind',
                'c.attendance_date',
                'c.requested_check_in',
                'c.requested_check_out',
                'c.status',
                'c.created_at',
                sql<string | null>`ludy_hr.attendance_correction_employee_name(c.org_id, c.id)`.as(
                  'employee_name',
                ),
              ])
              .where('c.org_id', '=', ctx.orgId)
              .where('c.legal_entity_id', '=', scope.legalEntityId)
              .where('c.attendance_date', '>=', start)
              .where('c.attendance_date', '<=', end)
              .where('c.status', 'in', [...PENDING_CORRECTION_STATUSES]);
            if (deptBucketFilterIds) {
              q = q.where('c.department_id', 'in', deptBucketFilterIds);
            }
            return q.orderBy('c.attendance_date', 'desc').orderBy('c.id', 'asc').limit(MAX_BUCKET_ROWS).execute();
          })()
        : Promise.resolve([]),
      canReadDeptItems
        ? (async () => {
            let q = ctx.trx
              .selectFrom('ludy_hr.overtime_request as ot')
              .select([
                'ot.id',
                'ot.employee_id',
                'ot.department_id',
                'ot.month',
                'ot.work_date',
                'ot.hours',
                'ot.day_type',
                'ot.is_night',
                'ot.credit_to_comp_off',
                'ot.status',
                'ot.created_at',
                sql<string | null>`ludy_hr.overtime_request_employee_name(ot.org_id, ot.id)`.as(
                  'employee_name',
                ),
              ])
              .where('ot.org_id', '=', ctx.orgId)
              .where('ot.legal_entity_id', '=', scope.legalEntityId)
              .where('ot.month', '=', month)
              .where('ot.status', 'in', [...PENDING_OT_STATUSES]);
            if (deptBucketFilterIds) {
              q = q.where('ot.department_id', 'in', deptBucketFilterIds);
            }
            return q.orderBy('ot.work_date', 'desc').orderBy('ot.id', 'asc').limit(MAX_BUCKET_ROWS).execute();
          })()
        : Promise.resolve([]),
      scope.isAdmin ? Promise.resolve([]) : loadVisibleEmployees(ctx.trx, ctx.orgId, scope.legalEntityId),
      // Uncapped exact entity-level blocker aggregates for admin `canLockTimesheet` accuracy.
      scope.isAdmin
        ? Promise.all([
            ctx.trx
              .selectFrom('ludy_hr.attendance_log as al')
              .innerJoin('ludy_hr.payroll_employee as e', (join) =>
                join.onRef('e.org_id', '=', 'al.org_id').onRef('e.id', '=', 'al.employee_id'),
              )
              .select([
                sql<string>`count(*) FILTER (WHERE al.work_date < ${todayInOrgTz}::date AND (al.status = 'missing_checkout' OR (al.checked_in_at IS NOT NULL AND al.checked_out_at IS NULL)))`.as(
                  'missing_checkout',
                ),
                sql<string>`count(*) FILTER (WHERE al.exception_status = 'pending' OR ((al.geofence_status IN ('out_of_zone', 'unverified') OR al.checkout_geofence_status IN ('out_of_zone', 'unverified')) AND (al.exception_status IS NULL OR al.exception_status = 'pending')))`.as(
                  'geofence_anomaly',
                ),
              ])
              .where('al.org_id', '=', ctx.orgId)
              .where('al.legal_entity_id', '=', scope.legalEntityId)
              .where('al.work_date', '>=', start)
              .where('al.work_date', '<=', end)
              .where('e.erased_at', 'is', null)
              .executeTakeFirstOrThrow(),
            ctx.trx
              .selectFrom('ludy_hr.attendance_correction_request')
              .select(sql<string>`count(*)`.as('n'))
              .where('org_id', '=', ctx.orgId)
              .where('legal_entity_id', '=', scope.legalEntityId)
              .where('attendance_date', '>=', start)
              .where('attendance_date', '<=', end)
              .where('status', 'in', [...PENDING_CORRECTION_STATUSES])
              .executeTakeFirstOrThrow(),
            ctx.trx
              .selectFrom('ludy_hr.overtime_request')
              .select(sql<string>`count(*)`.as('n'))
              .where('org_id', '=', ctx.orgId)
              .where('legal_entity_id', '=', scope.legalEntityId)
              .where('month', '=', month)
              .where('status', 'in', [...PENDING_OT_STATUSES])
              .executeTakeFirstOrThrow(),
            ctx.trx
              .selectFrom('ludy_hr.kiosk_offline_punch as kop')
              .innerJoin('ludy_hr.payroll_employee as e', (join) =>
                join.onRef('e.org_id', '=', 'kop.org_id').onRef('e.id', '=', 'kop.employee_id'),
              )
              .select(sql<string>`count(*)`.as('n'))
              .where('kop.org_id', '=', ctx.orgId)
              .where('kop.legal_entity_id', '=', scope.legalEntityId)
              .where('kop.review_status', '=', 'pending')
              .where('kop.device_recorded_at', '>=', kioskStartUtc)
              .where('kop.device_recorded_at', '<=', kioskEndUtc)
              .where(kioskMonthSql)
              .where('e.erased_at', 'is', null)
              .executeTakeFirstOrThrow(),
          ])
        : Promise.resolve(null),
    ]);

    const confirmationRows =
      periodRow && canReadDeptItems
        ? await (async () => {
            if (scope.isAdmin) {
              return ctx.trx
                .selectFrom('ludy_hr.timesheet_confirmation as tc')
                .innerJoin('ludy_hr.payroll_employee as e', (join) =>
                  join.onRef('e.org_id', '=', 'tc.org_id').onRef('e.id', '=', 'tc.employee_id'),
                )
                .select([
                  'tc.id',
                  'tc.employee_id',
                  'tc.department_id',
                  'tc.missing_checkout_count',
                  'tc.status',
                  'tc.disputed_at',
                  'tc.created_at',
                  'e.display_name as emp_display_name',
                  'e.status as emp_status',
                  'e.erased_at as emp_erased_at',
                ])
                .where('tc.org_id', '=', ctx.orgId)
                .where('tc.period_id', '=', periodRow.id)
                .orderBy('tc.created_at', 'desc')
                .orderBy('tc.id', 'asc')
                .execute();
            }
            const nonAdminRows = await ctx.trx
              .selectFrom('ludy_hr.timesheet_confirmation as tc')
              .select([
                'tc.id',
                'tc.employee_id',
                'tc.department_id',
                'tc.missing_checkout_count',
                'tc.status',
                'tc.disputed_at',
                'tc.created_at',
              ])
              .where('tc.org_id', '=', ctx.orgId)
              .where('tc.period_id', '=', periodRow.id)
              .where('tc.department_id', 'in', deptBucketFilterIds ?? [...scope.actionableDeptIds])
              .orderBy('tc.created_at', 'desc')
              .orderBy('tc.id', 'asc')
              .execute();
            return nonAdminRows.map((r) => ({
              ...r,
              emp_display_name: null as string | null,
              emp_status: 'active' as string,
              emp_erased_at: null as Date | null,
            }));
          })()
        : [];

    // Kiosk offline punches are already filtered to exact orgTimezone month bounds in SQL before LIMIT.
    const monthKioskPunches = kioskOfflineRows;

    // Build non-PII employee directory (display_name + department_id only; never unseals vault or reads salary/bank).
    const visibleEmpIds = new Set(visibleEmps.map((e) => e.id));
    const empMeta = new Map<string, { displayName: string; departmentId: string | null; erased: boolean }>();
    for (const e of visibleEmps) {
      empMeta.set(e.id, { displayName: e.display_name, departmentId: e.department_id, erased: false });
    }
    for (const r of adminAttendanceLogs) {
      empMeta.set(r.employee_id, {
        displayName: r.display_name,
        departmentId: r.department_id,
        erased: false,
      });
    }
    for (const r of monthKioskPunches) {
      if (r.emp_display_name !== null) {
        empMeta.set(r.employee_id, {
          displayName: r.emp_display_name,
          departmentId: r.emp_department_id,
          erased: false,
        });
      }
    }
    for (const r of confirmationRows) {
      if (r.emp_display_name !== null) {
        empMeta.set(r.employee_id, {
          displayName: r.emp_erased_at !== null ? HR_ERASED_NAME : r.emp_display_name,
          departmentId: r.department_id,
          erased: r.emp_erased_at !== null,
        });
      }
    }
    for (const r of correctionRows) {
      if (!empMeta.has(r.employee_id)) {
        empMeta.set(r.employee_id, {
          displayName: r.employee_name ?? HR_ERASED_NAME,
          departmentId: r.department_id,
          erased: r.employee_name === null,
        });
      }
    }
    for (const r of overtimeRows) {
      if (!empMeta.has(r.employee_id)) {
        empMeta.set(r.employee_id, {
          displayName: r.employee_name ?? HR_ERASED_NAME,
          departmentId: r.department_id,
          erased: r.employee_name === null,
        });
      }
    }

    const finalCorrectionEmpIds = scope.isAdmin
      ? [...new Set(correctionRows.filter((c) => c.status === 'pending_final').map((c) => c.employee_id))]
      : [];
    const finalCorrectionDates = scope.isAdmin
      ? [...new Set(correctionRows.filter((c) => c.status === 'pending_final').map((c) => iso(c.attendance_date)))]
      : [];

    const otEmpIds = [...new Set(overtimeRows.map((r) => r.employee_id))];
    const otWorkDates = [...new Set(overtimeRows.map((r) => iso(r.work_date)))];

    const [correctionExistingLogs, approvedOtBaseline, shiftHoursMap] = await Promise.all([
      finalCorrectionEmpIds.length > 0 && finalCorrectionDates.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.attendance_log')
            .select(['employee_id', 'work_date', 'checked_in_at', 'checked_out_at'])
            .where('org_id', '=', ctx.orgId)
            .where('employee_id', 'in', finalCorrectionEmpIds)
            .where('work_date', 'in', finalCorrectionDates)
            .execute()
        : Promise.resolve([]),
      !locale.isGlobal && otEmpIds.length > 0
        ? loadApprovedOvertimeBaseline(ctx.trx, ctx.orgId, otEmpIds, year)
        : Promise.resolve<ApprovedOtBaseline>({
            dayHours: new Map(),
            monthHours: new Map(),
            yearHours: new Map(),
          }),
      !locale.isGlobal && otEmpIds.length > 0 && otWorkDates.length > 0
        ? loadShiftNormalHoursForEmployeeDates(ctx.trx, ctx.orgId, otEmpIds, otWorkDates)
        : Promise.resolve(new Map<string, DecimalValue>()),
    ]);

    const corrLogByEmpDate = new Map(
      correctionExistingLogs.map((l) => [`${l.employee_id}:${iso(l.work_date)}`, l]),
    );

    const allDeptIds = new Set<string>();
    const allLocationIds = new Set<string>();
    for (const info of empMeta.values()) {
      if (info.departmentId) allDeptIds.add(info.departmentId);
    }
    for (const r of correctionRows) {
      if (r.department_id) allDeptIds.add(r.department_id);
    }
    for (const r of overtimeRows) {
      if (r.department_id) allDeptIds.add(r.department_id);
    }
    for (const r of confirmationRows) {
      if (r.department_id) allDeptIds.add(r.department_id);
    }
    for (const r of adminAttendanceLogs) {
      if (r.work_location_id) allLocationIds.add(r.work_location_id);
    }
    for (const r of branchAttendanceLogs) {
      if (r.work_location_id) allLocationIds.add(r.work_location_id);
    }
    for (const r of monthKioskPunches) {
      if (r.work_location_id) allLocationIds.add(r.work_location_id);
    }

    const needsBranchHomeLocMeta =
      !scope.isAdmin &&
      scope.managedLocationIds.size > 0 &&
      monthKioskPunches.some((p) => !p.pin_verified);

    const [deptMap, locationMap, kioskHomeLocRows] = await Promise.all([
      loadDepartmentNameMap(ctx.trx, ctx.orgId, [...allDeptIds]),
      loadWorkLocationLabels(ctx.trx, ctx.orgId, [...allLocationIds]),
      needsBranchHomeLocMeta
        ? sql<{ employee_id: string; home_location_id: string | null }>`
            SELECT employee_id, home_location_id
              FROM ludy_hr.kiosk_pin_list_meta(${ctx.orgId}::uuid, ${scope.legalEntityId}::uuid)
          `
            .execute(ctx.trx)
            .then((r) => r.rows)
        : Promise.resolve([]),
    ]);
    const kioskHomeLocByEmp = new Map(kioskHomeLocRows.map((r) => [r.employee_id, r.home_location_id]));

    const resolveEmpName = (employeeId: string, fallbackName?: string | null): string => {
      if (fallbackName) return fallbackName;
      return empMeta.get(employeeId)?.displayName ?? `Employee #${employeeId.slice(0, 8)}`;
    };

    const resolveEmpDeptId = (employeeId: string, explicitDeptId?: string | null): string | null =>
      explicitDeptId ?? empMeta.get(employeeId)?.departmentId ?? null;

    const timesheetStatus = normalizeTimesheetStatus(periodRow?.status);
    const rawPayrollRunStatus = normalizePayrollStatus(payrollRunRow?.status);
    const payrollLocked =
      payrollLockedHelper || (FINALIZED_PAYROLL_STATUSES as readonly string[]).includes(rawPayrollRunStatus);
    const payrollRunStatus: HrAttendanceWorkbenchPayrollStatus =
      rawPayrollRunStatus === 'none' && payrollLocked ? 'approved' : rawPayrollRunStatus;
    const timesheetLocked = timesheetStatus === 'locked';

    const allItems: HrAttendanceExceptionWorkbenchItem[] = [];

    // Location-scoped rows (attendance_log & kiosk_offline_punch) filter by department ONLY when explicitly asked.
    const matchesExplicitDeptFilter = (deptId: string | null): boolean =>
      explicitDeptId === null || deptId === explicitDeptId;

    // Department-scoped rows (corrections, OT, timesheet confirmations) enforce caller's department scope.
    const matchesDeptBucketFilter = (deptId: string | null): boolean => {
      if (!deptBucketFilterIds) return true;
      return deptId !== null && deptBucketFilterIds.includes(deptId);
    };

    // 1 & 2. Missing checkout + Geofence/exception anomalies from attendance_log
    const attendanceLogRows = scope.isAdmin
      ? adminAttendanceLogs.map((r) => ({
          ...r,
          resolvedName: r.display_name,
          resolvedDeptId: r.department_id,
        }))
      : branchAttendanceLogs.map((r) => ({
          ...r,
          resolvedName: resolveEmpName(r.employee_id),
          resolvedDeptId: resolveEmpDeptId(r.employee_id),
        }));

    const missingCheckoutEmpIdsFromLogs = new Set<string>();
    for (const row of attendanceLogRows) {
      const workDate = iso(row.work_date);
      const isMissingCheckout =
        workDate < todayInOrgTz &&
        (row.status === 'missing_checkout' || (row.checked_in_at !== null && row.checked_out_at === null));
      const checkInGeoAnomaly = isGeofenceAnomalyStatus(row.geofence_status);
      const checkOutGeoAnomaly = isGeofenceAnomalyStatus(row.checkout_geofence_status);
      const isGeofenceOutside =
        (checkInGeoAnomaly || checkOutGeoAnomaly) &&
        row.exception_status !== 'approved' &&
        row.exception_status !== 'rejected';
      const isExceptionPending = row.exception_status === 'pending';

      const isSelf = scope.callerEmployeeId !== null && row.employee_id === scope.callerEmployeeId;
      const locName = row.work_location_id ? (locationMap.get(row.work_location_id)?.name ?? null) : null;
      const deptName = row.resolvedDeptId ? (deptMap.get(row.resolvedDeptId)?.name ?? null) : null;

      if (isMissingCheckout && matchesExplicitDeptFilter(row.resolvedDeptId)) {
        missingCheckoutEmpIdsFromLogs.add(row.employee_id);
        allItems.push({
          id: `missing_checkout:${row.id}`,
          bucket: 'missing_checkout',
          sourceId: row.id,
          employeeId: row.employee_id,
          employeeName: row.resolvedName,
          departmentId: row.resolvedDeptId,
          departmentName: deptName,
          workLocationId: row.work_location_id,
          workLocationName: locName,
          workDate,
          status: row.status,
          hours: null,
          canAct: scope.isAdmin && !timesheetLocked && !payrollLocked,
          isSelf,
          batchEligible: false,
          capRisk: false,
          capNearRisk: false,
          capRiskDetail: null,
          anomalyKind: null,
          correctionKind: null,
          dayType: null,
          isNight: null,
          creditToCompOff: null,
          cleanMatch: null,
          missingCheckoutCount: 1,
          checkedInAt: isoTsNullable(row.checked_in_at),
          checkedOutAt: isoTsNullable(row.checked_out_at),
          createdAt: isoTs(row.created_at),
        });
      }

      if ((isGeofenceOutside || isExceptionPending) && matchesExplicitDeptFilter(row.resolvedDeptId)) {
        const anomalyStatusFallback = checkInGeoAnomaly
          ? row.geofence_status
          : checkOutGeoAnomaly && row.checkout_geofence_status
            ? row.checkout_geofence_status
            : row.geofence_status;
        allItems.push({
          id: `geofence_kiosk_anomaly:log:${row.id}`,
          bucket: 'geofence_kiosk_anomaly',
          sourceId: row.id,
          employeeId: row.employee_id,
          employeeName: row.resolvedName,
          departmentId: row.resolvedDeptId,
          departmentName: deptName,
          workLocationId: row.work_location_id,
          workLocationName: locName,
          workDate,
          status: row.exception_status ?? anomalyStatusFallback,
          hours: null,
          canAct: scope.isAdmin && !isSelf && !timesheetLocked && !payrollLocked,
          isSelf,
          batchEligible: false,
          capRisk: false,
          capNearRisk: false,
          capRiskDetail: null,
          anomalyKind: isGeofenceOutside ? 'geofence_outside' : 'attendance_exception_pending',
          correctionKind: null,
          dayType: null,
          isNight: null,
          creditToCompOff: null,
          cleanMatch: null,
          missingCheckoutCount: null,
          checkedInAt: isoTsNullable(row.checked_in_at),
          checkedOutAt: isoTsNullable(row.checked_out_at),
          createdAt: isoTs(row.created_at),
        });
      }
    }

    // 1b. Non-admin L1 dept manager / delegate fallback for missing checkouts via timesheet_confirmation snapshot
    if (!scope.isAdmin && scope.actionableDeptIds.size > 0) {
      for (const tc of confirmationRows) {
        if (tc.missing_checkout_count <= 0) continue;
        if (missingCheckoutEmpIdsFromLogs.has(tc.employee_id)) continue;
        const deptId = resolveEmpDeptId(tc.employee_id, tc.department_id);
        if (!matchesDeptBucketFilter(deptId)) continue;
        const isSelf = scope.callerEmployeeId !== null && tc.employee_id === scope.callerEmployeeId;
        allItems.push({
          id: `missing_checkout:tc:${tc.id}`,
          bucket: 'missing_checkout',
          sourceId: tc.id,
          employeeId: tc.employee_id,
          employeeName: resolveEmpName(tc.employee_id),
          departmentId: deptId,
          departmentName: deptId ? (deptMap.get(deptId)?.name ?? null) : null,
          workLocationId: null,
          workLocationName: null,
          workDate: end,
          status: 'missing_checkout',
          hours: null,
          canAct: false,
          isSelf,
          batchEligible: false,
          capRisk: false,
          capNearRisk: false,
          capRiskDetail: null,
          anomalyKind: null,
          correctionKind: null,
          dayType: null,
          isNight: null,
          creditToCompOff: null,
          cleanMatch: null,
          missingCheckoutCount: tc.missing_checkout_count,
          checkedInAt: null,
          checkedOutAt: null,
          createdAt: isoTs(tc.created_at),
        });
      }
    }

    // 2b. Pending kiosk offline punches (location-scoped; filter by department only if explicitly requested)
    const entityMonthKioskPendingCount = entityAggregateCounts
      ? Number(entityAggregateCounts[3].n)
      : 0;
    for (const punch of monthKioskPunches) {
      const empInfo = empMeta.get(punch.employee_id);
      if (empInfo?.erased) continue;
      const deptId = resolveEmpDeptId(punch.employee_id, punch.emp_department_id);
      if (!matchesExplicitDeptFilter(deptId)) continue;
      const isSelf = scope.callerEmployeeId !== null && punch.employee_id === scope.callerEmployeeId;
      const locName = punch.work_location_id ? (locationMap.get(punch.work_location_id)?.name ?? null) : null;
      const workDate = localDateInTimeZone(new Date(punch.device_recorded_at), locale.orgTimezone);
      allItems.push({
        id: `geofence_kiosk_anomaly:kiosk:${punch.id}`,
        bucket: 'geofence_kiosk_anomaly',
        sourceId: punch.id,
        employeeId: punch.employee_id,
        employeeName: resolveEmpName(punch.employee_id),
        departmentId: deptId,
        departmentName: deptId ? (deptMap.get(deptId)?.name ?? null) : null,
        workLocationId: punch.work_location_id,
        workLocationName: locName,
        workDate,
        status: punch.review_status,
        hours: null,
        canAct:
          !isSelf &&
          !timesheetLocked &&
          !payrollLocked &&
          (scope.isAdmin ||
            (punch.work_location_id !== null &&
              scope.managedLocationIds.has(punch.work_location_id) &&
              (punch.pin_verified || kioskHomeLocByEmp.get(punch.employee_id) === punch.work_location_id))),
        isSelf,
        batchEligible: false,
        capRisk: false,
        capNearRisk: false,
        capRiskDetail: null,
        anomalyKind: 'kiosk_offline_pending',
        correctionKind: null,
        dayType: null,
        isNight: null,
        creditToCompOff: null,
        cleanMatch: null,
        missingCheckoutCount: null,
        checkedInAt: punch.punch_kind === 'check_in' ? isoTs(punch.device_recorded_at) : null,
        checkedOutAt: punch.punch_kind === 'check_out' ? isoTs(punch.device_recorded_at) : null,
        createdAt: isoTs(punch.created_at),
      });
    }

    // 3. Pending attendance corrections
    for (const row of correctionRows) {
      const deptId = resolveEmpDeptId(row.employee_id, row.department_id);
      if (!matchesDeptBucketFilter(deptId)) continue;
      const erased = row.employee_name === null;
      const isSelf = scope.callerEmployeeId !== null && row.employee_id === scope.callerEmployeeId;
      const isL1Status = row.status === 'pending' || row.status === 'pending_l1';
      const hasDeptAuthority = deptId !== null && scope.actionableDeptIds.has(deptId);
      const canAct =
        !erased &&
        !isSelf &&
        !timesheetLocked &&
        !payrollLocked &&
        (scope.isAdmin || (isL1Status && hasDeptAuthority));

      let validFinalPair = true;
      if (canAct && scope.isAdmin && row.status === 'pending_final') {
        const workDate = iso(row.attendance_date);
        const existingLog = corrLogByEmpDate.get(`${row.employee_id}:${workDate}`);
        const nextCheckIn = row.requested_check_in ?? existingLog?.checked_in_at ?? null;
        const nextCheckOut = row.requested_check_out ?? existingLog?.checked_out_at ?? null;
        validFinalPair = isValidCheckPair(nextCheckIn, nextCheckOut);
      }

      allItems.push({
        id: `attendance_correction:${row.id}`,
        bucket: 'attendance_correction',
        sourceId: row.id,
        employeeId: row.employee_id,
        employeeName: row.employee_name ?? HR_ERASED_NAME,
        departmentId: deptId,
        departmentName: deptId ? (deptMap.get(deptId)?.name ?? null) : null,
        workLocationId: null,
        workLocationName: null,
        workDate: iso(row.attendance_date),
        status: row.status,
        hours: null,
        canAct,
        isSelf,
        batchEligible: canAct && validFinalPair,
        capRisk: false,
        capNearRisk: false,
        capRiskDetail: null,
        anomalyKind: null,
        correctionKind: row.kind,
        dayType: null,
        isNight: null,
        creditToCompOff: null,
        cleanMatch: null,
        missingCheckoutCount: null,
        checkedInAt: isoTsNullable(row.requested_check_in),
        checkedOutAt: isoTsNullable(row.requested_check_out),
        createdAt: isoTs(row.created_at),
      });
    }

    // 4. Pending overtime requests (with VN Art. 107 evaluation; suppressed on Global orgs)
    for (const row of overtimeRows) {
      const deptId = resolveEmpDeptId(row.employee_id, row.department_id);
      if (!matchesDeptBucketFilter(deptId)) continue;
      const erased = row.employee_name === null;
      const isSelf = scope.callerEmployeeId !== null && row.employee_id === scope.callerEmployeeId;
      const workDate = iso(row.work_date);
      const hoursDec = money(row.hours);
      const hasDeptAuthority = deptId !== null && scope.actionableDeptIds.has(deptId);

      let capRisk = false;
      let capNearRisk = false;
      let capRiskDetail: HrAttendanceExceptionWorkbenchCapRiskDetail | null = null;

      if (!locale.isGlobal) {
        const capEval = evaluateLaborCodeArt107Caps({
          normalShiftHoursToday: shiftHoursMap.get(`${row.employee_id}:${workDate}`) ?? ZERO,
          existingDailyOtHours: approvedOtBaseline.dayHours.get(`${row.employee_id}:${workDate}`) ?? ZERO,
          existingMonthlyOtHours: approvedOtBaseline.monthHours.get(`${row.employee_id}:${row.month}`) ?? ZERO,
          existingAnnualOtHours: approvedOtBaseline.yearHours.get(`${row.employee_id}:${year}`) ?? ZERO,
          additionalOtHours: hoursDec,
          annualCapHours: otSettings.annualCapHours,
        });
        capRisk = capEval.hasCritical;
        capNearRisk = !capEval.hasCritical && (capEval.nearMonthlyCap || capEval.nearAnnualCap);
        capRiskDetail = toCapRiskDetail(capEval);
      }

      const canActAsAdmin =
        scope.isAdmin &&
        (row.status === 'pending_final' || !otSettings.requireL1 || hasDeptAuthority);
      const canActAsL1 = !scope.isAdmin && row.status === 'pending_l1' && hasDeptAuthority;
      const canAct = !erased && !isSelf && !timesheetLocked && !payrollLocked && (canActAsAdmin || canActAsL1);
      const batchEligible = canAct && !capRisk;

      allItems.push({
        id: `pending_overtime:${row.id}`,
        bucket: 'pending_overtime',
        sourceId: row.id,
        employeeId: row.employee_id,
        employeeName: row.employee_name ?? HR_ERASED_NAME,
        departmentId: deptId,
        departmentName: deptId ? (deptMap.get(deptId)?.name ?? null) : null,
        workLocationId: null,
        workLocationName: null,
        workDate,
        status: row.status,
        hours: formatHoursDecimal(hoursDec),
        canAct,
        isSelf,
        batchEligible,
        capRisk,
        capNearRisk,
        capRiskDetail,
        anomalyKind: null,
        correctionKind: null,
        dayType: row.day_type,
        isNight: row.is_night,
        creditToCompOff: row.credit_to_comp_off,
        cleanMatch: null,
        missingCheckoutCount: null,
        checkedInAt: null,
        checkedOutAt: null,
        createdAt: isoTs(row.created_at),
      });
    }

    // 5. Timesheet disputes + unconfirmed counts + active stale-snapshot missing checkouts
    let entityDisputedCount = 0;
    let entityUnconfirmedCount = 0;
    let entityActiveSnapshotMissingCheckoutCount = 0;
    let scopedUnconfirmedCount = 0;
    let scopedExtraSnapshotMissingCheckoutCount = 0;
    let disputedEmitted = 0;
    for (const tc of confirmationRows) {
      const empInfo = empMeta.get(tc.employee_id);
      const isErased = tc.emp_erased_at !== null || empInfo?.erased === true;
      // Match hr.timesheet_period.lock: count all disputed/pending confirmations regardless of erasure,
      // while excluding erased employees from active missing-checkout blockers and rendered items.
      if (tc.status === 'disputed') entityDisputedCount += 1;
      if (tc.status === 'pending') entityUnconfirmedCount += 1;
      if (isErased) continue;
      const isActiveEmp = scope.isAdmin ? tc.emp_status === 'active' : visibleEmpIds.has(tc.employee_id);
      if (isActiveEmp && tc.missing_checkout_count > 0) {
        entityActiveSnapshotMissingCheckoutCount += 1;
      }

      const deptId = resolveEmpDeptId(tc.employee_id, tc.department_id);
      if (!matchesDeptBucketFilter(deptId)) continue;
      if (tc.status === 'pending') scopedUnconfirmedCount += 1;
      if (
        scope.isAdmin &&
        isActiveEmp &&
        tc.missing_checkout_count > 0 &&
        !missingCheckoutEmpIdsFromLogs.has(tc.employee_id)
      ) {
        scopedExtraSnapshotMissingCheckoutCount += 1;
      }
      if (tc.status !== 'disputed') continue;
      if (disputedEmitted >= MAX_BUCKET_ROWS) continue;
      disputedEmitted += 1;

      const isSelf = scope.callerEmployeeId !== null && tc.employee_id === scope.callerEmployeeId;
      const hasDeptAuthority = deptId !== null && scope.actionableDeptIds.has(deptId);
      const canAct =
        timesheetStatus === 'published' &&
        !payrollLocked &&
        !isSelf &&
        (scope.isAdmin || (hasDeptAuthority && visibleEmpIds.has(tc.employee_id)));

      allItems.push({
        id: `timesheet_dispute:${tc.id}`,
        bucket: 'timesheet_dispute',
        sourceId: tc.id,
        employeeId: tc.employee_id,
        employeeName: resolveEmpName(tc.employee_id),
        departmentId: deptId,
        departmentName: deptId ? (deptMap.get(deptId)?.name ?? null) : null,
        workLocationId: null,
        workLocationName: null,
        workDate: end,
        status: tc.status,
        hours: null,
        canAct,
        isSelf,
        batchEligible: false,
        capRisk: false,
        capNearRisk: false,
        capRiskDetail: null,
        anomalyKind: null,
        correctionKind: null,
        dayType: null,
        isNight: null,
        creditToCompOff: null,
        cleanMatch: null,
        missingCheckoutCount: tc.missing_checkout_count,
        checkedInAt: null,
        checkedOutAt: null,
        createdAt: isoTs(tc.disputed_at ?? tc.created_at),
      });
    }

    // Deterministic sort: newest workDate first, then bucket order, then id.
    allItems.sort((a, b) => {
      const dateCmp = (b.workDate ?? '').localeCompare(a.workDate ?? '');
      if (dateCmp !== 0) return dateCmp;
      if (a.bucket !== b.bucket) return a.bucket.localeCompare(b.bucket);
      return a.id.localeCompare(b.id);
    });

    const counts = {
      missing_checkout: 0,
      geofence_kiosk_anomaly: 0,
      attendance_correction: 0,
      pending_overtime: 0,
      timesheet_dispute: 0,
      total: allItems.length,
      cleanApprovableCount: 0,
    };
    for (const item of allItems) {
      counts[item.bucket] += 1;
      if (item.batchEligible) counts.cleanApprovableCount += 1;
    }

    const filteredItems = parsed.bucket
      ? allItems.filter((item) => item.bucket === parsed.bucket)
      : allItems;

    // Exact readiness counts: for unfiltered admin views, use uncapped SQL aggregates so
    // `blockerCount` and `canLockTimesheet` stay 100% consistent even above MAX_BUCKET_ROWS.
    const readinessMissingCheckout =
      scope.isAdmin && !explicitDeptId && entityAggregateCounts
        ? Number(entityAggregateCounts[0].missing_checkout) + scopedExtraSnapshotMissingCheckoutCount
        : counts.missing_checkout + scopedExtraSnapshotMissingCheckoutCount;
    const readinessGeofenceKiosk =
      scope.isAdmin && !explicitDeptId && entityAggregateCounts
        ? Number(entityAggregateCounts[0].geofence_anomaly) + entityMonthKioskPendingCount
        : counts.geofence_kiosk_anomaly;
    const readinessPendingCorrection =
      scope.isAdmin && !explicitDeptId && entityAggregateCounts
        ? Number(entityAggregateCounts[1].n)
        : counts.attendance_correction;
    const readinessPendingOvertime =
      scope.isAdmin && !explicitDeptId && entityAggregateCounts
        ? Number(entityAggregateCounts[2].n)
        : counts.pending_overtime;
    const readinessDisputed =
      scope.isAdmin && !explicitDeptId ? entityDisputedCount : counts.timesheet_dispute;

    const scopedBlockerCount =
      readinessMissingCheckout +
      readinessGeofenceKiosk +
      readinessPendingCorrection +
      readinessPendingOvertime +
      readinessDisputed +
      scopedUnconfirmedCount;

    const entityBlockerCount = entityAggregateCounts
      ? Number(entityAggregateCounts[0].missing_checkout) +
        Number(entityAggregateCounts[0].geofence_anomaly) +
        entityMonthKioskPendingCount +
        Number(entityAggregateCounts[1].n) +
        Number(entityAggregateCounts[2].n) +
        entityActiveSnapshotMissingCheckoutCount +
        entityDisputedCount +
        entityUnconfirmedCount
      : scopedBlockerCount;

    const canLockTimesheet =
      scope.isAdmin &&
      periodRow !== undefined &&
      timesheetStatus === 'published' &&
      !payrollLocked &&
      entityBlockerCount === 0;

    const result = zHrAttendanceExceptionWorkbenchReadResult.parse({
      legalEntityId: scope.legalEntityId,
      month,
      orgTimezone: locale.orgTimezone,
      localizationPack: locale.localizationPack,
      isGlobalPack: locale.isGlobal,
      viewerCapability: scope.viewerCapability,
      counts,
      items: filteredItems,
      prePayrollReadiness: {
        blockerCount: scopedBlockerCount,
        missingCheckoutCount: readinessMissingCheckout,
        geofenceKioskAnomalyCount: readinessGeofenceKiosk,
        pendingCorrectionCount: readinessPendingCorrection,
        pendingOvertimeCount: readinessPendingOvertime,
        disputedTimesheetCount: readinessDisputed,
        unconfirmedTimesheetCount: scopedUnconfirmedCount,
        timesheetPeriodId: periodRow?.id ?? null,
        timesheetStatus,
        timesheetLockedAt: isoTsNullable(periodRow?.locked_at),
        payrollRunId: payrollRunRow?.id ?? null,
        payrollRunStatus,
        canLockTimesheet,
      },
    });

    return { result, allItems, scope, locale, todayInOrgTz };
}

export const attendanceExceptionWorkbenchRead = defineQuery({
  name: 'hr.attendance.exception_workbench.read',
  input: zHrAttendanceExceptionWorkbenchReadInput,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (
    ctx,
    input: HrAttendanceExceptionWorkbenchReadInput,
  ): Promise<HrAttendanceExceptionWorkbenchReadResult> => {
    const parsed = zHrAttendanceExceptionWorkbenchReadInput.parse(input);
    const computed = await computeAttendanceExceptionWorkbenchData(ctx, parsed, new Date());
    return computed.result;
  },
});

export const attendanceExceptionWorkbenchBatchApproveClean = defineCommand({
  name: 'hr.attendance.exception_workbench.batch_approve_clean',
  input: zHrAttendanceExceptionWorkbenchBatchApproveCleanInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  // Intentionally omits `writes`: every state mutation runs through `ctx.run(...)` on canonical HR commands.
  handler: async (
    ctx,
    input: HrAttendanceExceptionWorkbenchBatchApproveCleanInput,
  ): Promise<HrAttendanceExceptionWorkbenchBatchApproveCleanResult> => {
    const parsed = zHrAttendanceExceptionWorkbenchBatchApproveCleanInput.parse(input);
    const locale = await loadTenantLocaleInfo(ctx.trx, ctx.orgId);
    const year = parsed.month.slice(0, 4);

    const scope = await resolveWorkbenchScope(ctx, {
      requestedEntityId: parsed.legalEntityId,
      allowBranchManagerOnly: false,
    });

    const uniqueCorrectionIds = [...new Set(parsed.correctionIds)];
    const uniqueOvertimeIds = [...new Set(parsed.overtimeIds)];

    // Acquire month-level OT run locks in deterministic sorted legal-entity order BEFORE reading
    // OT baselines or acquiring employee erasure locks so concurrent batches (including admin
    // correction-only pending_final batches with empty overtimeIds) and single approve_final
    // commands share the exact same lock hierarchy (`lockOvertimeRun` -> `lockOvertimeEmployeeMonth`
    // -> `lockEmployeeErasure`).
    const runLockEntityIds = new Set<string>();
    if (uniqueOvertimeIds.length > 0) {
      runLockEntityIds.add(scope.legalEntityId);
    }
    if (scope.isAdmin && uniqueCorrectionIds.length > 0) {
      const preCorrections = await ctx.trx
        .selectFrom('ludy_hr.attendance_correction_request')
        .select(['legal_entity_id', 'employee_id', 'attendance_date', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', uniqueCorrectionIds)
        .execute();
      const inScopeCorrs = preCorrections.filter(
        (c) =>
          c.legal_entity_id === scope.legalEntityId &&
          iso(c.attendance_date).slice(0, 7) === parsed.month &&
          (c.status === 'pending' || c.status === 'pending_l1' || c.status === 'pending_final'),
      );
      if (inScopeCorrs.length > 0) {
        runLockEntityIds.add(scope.legalEntityId);
        const preCorrEmpIds = [...new Set(inScopeCorrs.map((c) => c.employee_id))];
        const preCorrDates = [...new Set(inScopeCorrs.map((c) => iso(c.attendance_date)))];
        const [preCorrEmps, preCorrLogs] = await Promise.all([
          ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['legal_entity_id'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', preCorrEmpIds)
            .execute(),
          ctx.trx
            .selectFrom('ludy_hr.attendance_log')
            .select(['legal_entity_id'])
            .where('org_id', '=', ctx.orgId)
            .where('employee_id', 'in', preCorrEmpIds)
            .where('work_date', 'in', preCorrDates)
            .execute(),
        ]);
        for (const e of preCorrEmps) runLockEntityIds.add(e.legal_entity_id);
        for (const l of preCorrLogs) runLockEntityIds.add(l.legal_entity_id);
      }
    }
    for (const entityId of [...runLockEntityIds].sort()) {
      await lockOvertimeRun(ctx.trx, ctx.orgId, entityId, parsed.month);
    }

    const [otSettings, periodRow, payrollLocked, correctionRows, overtimeRows] = await Promise.all([
      readOvertimeSettings(ctx.trx, ctx.orgId),
      ctx.trx
        .selectFrom('ludy_hr.timesheet_period')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', scope.legalEntityId)
        .where('month', '=', parsed.month)
        .executeTakeFirst(),
      isEntityPayrollLocked(ctx.trx, ctx.orgId, scope, parsed.month),
      uniqueCorrectionIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.attendance_correction_request as c')
            .select([
              'c.id',
              'c.legal_entity_id',
              'c.employee_id',
              'c.department_id',
              'c.attendance_date',
              'c.requested_check_in',
              'c.requested_check_out',
              'c.status',
              sql<string | null>`ludy_hr.attendance_correction_employee_name(c.org_id, c.id)`.as(
                'employee_name',
              ),
            ])
            .where('c.org_id', '=', ctx.orgId)
            .where('c.id', 'in', uniqueCorrectionIds)
            .execute()
        : Promise.resolve([]),
      uniqueOvertimeIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.overtime_request as ot')
            .select([
              'ot.id',
              'ot.legal_entity_id',
              'ot.employee_id',
              'ot.department_id',
              'ot.month',
              'ot.work_date',
              'ot.hours',
              'ot.status',
              sql<string | null>`ludy_hr.overtime_request_employee_name(ot.org_id, ot.id)`.as(
                'employee_name',
              ),
            ])
            .where('ot.org_id', '=', ctx.orgId)
            .where('ot.id', 'in', uniqueOvertimeIds)
            .execute()
        : Promise.resolve([]),
    ]);

    // Serialize employee-month, annual OT, and employee erasure locks in deterministic sorted employee
    // order BEFORE the approval loops so concurrent batches (including correction-only batches in
    // reverse caller order) and hr.self.overtime.submit cannot deadlock.
    const otEmpIds = [...new Set(overtimeRows.map((o) => o.employee_id))].sort();
    for (const empId of otEmpIds) {
      await lockOvertimeEmployeeMonth(ctx.trx, ctx.orgId, empId, parsed.month);
      if (!locale.isGlobal) {
        await lockOvertimeEmployeeYear(ctx.trx, ctx.orgId, empId, year);
      }
    }
    const allTouchedEmpIds = [
      ...new Set([...correctionRows.map((c) => c.employee_id), ...otEmpIds]),
    ].sort();
    for (const empId of allTouchedEmpIds) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, empId);
    }

    const periodOrPayrollLocked = periodRow?.status === 'locked' || payrollLocked;

    // Batch-load existing attendance logs + employee current legal entities for final-approval validation (admin).
    const finalCorrectionEmpIds = scope.isAdmin
      ? [...new Set(correctionRows.filter((c) => c.status === 'pending_final').map((c) => c.employee_id))]
      : [];
    const finalCorrectionDates = scope.isAdmin
      ? [...new Set(correctionRows.filter((c) => c.status === 'pending_final').map((c) => iso(c.attendance_date)))]
      : [];
    const otWorkDates = [...new Set(overtimeRows.map((o) => iso(o.work_date)))];

    const [existingCorrectionLogs, finalCorrectionEmps, approvedOtBaseline, shiftHoursMap] = await Promise.all([
      finalCorrectionEmpIds.length > 0 && finalCorrectionDates.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.attendance_log')
            .select(['employee_id', 'legal_entity_id', 'work_date', 'checked_in_at', 'checked_out_at'])
            .where('org_id', '=', ctx.orgId)
            .where('employee_id', 'in', finalCorrectionEmpIds)
            .where('work_date', 'in', finalCorrectionDates)
            .execute()
        : Promise.resolve([]),
      finalCorrectionEmpIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['id', 'legal_entity_id'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', finalCorrectionEmpIds)
            .execute()
        : Promise.resolve([]),
      otEmpIds.length > 0
        ? loadApprovedOvertimeBaseline(ctx.trx, ctx.orgId, otEmpIds, year)
        : Promise.resolve<ApprovedOtBaseline>({
            dayHours: new Map(),
            monthHours: new Map(),
            yearHours: new Map(),
          }),
      !locale.isGlobal && otEmpIds.length > 0 && otWorkDates.length > 0
        ? loadShiftNormalHoursForEmployeeDates(ctx.trx, ctx.orgId, otEmpIds, otWorkDates)
        : Promise.resolve(new Map<string, DecimalValue>()),
    ]);

    // Check finalized payroll runs across any transferred employee/log legal entities for final corrections.
    const extraEntityIds = new Set<string>();
    for (const e of finalCorrectionEmps) {
      if (e.legal_entity_id !== scope.legalEntityId) extraEntityIds.add(e.legal_entity_id);
    }
    for (const l of existingCorrectionLogs) {
      if (l.legal_entity_id !== scope.legalEntityId) extraEntityIds.add(l.legal_entity_id);
    }
    const lockedExtraEntities = new Set<string>();
    if (extraEntityIds.size > 0) {
      const extraRuns = await ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', 'in', [...extraEntityIds])
        .where('month', '=', parsed.month)
        .where('status', 'in', [...FINALIZED_PAYROLL_STATUSES])
        .execute();
      for (const r of extraRuns) lockedExtraEntities.add(r.legal_entity_id);
    }

    const empCurrentEntityMap = new Map(finalCorrectionEmps.map((e) => [e.id, e.legal_entity_id]));
    const logByEmpDate = new Map(
      existingCorrectionLogs.map((l) => [`${l.employee_id}:${iso(l.work_date)}`, l]),
    );
    const correctionById = new Map(correctionRows.map((c) => [c.id, c]));
    const overtimeById = new Map(overtimeRows.map((o) => [o.id, o]));

    const approvedCorrectionIds: string[] = [];
    const approvedOvertimeIds: string[] = [];
    const skipped: HrAttendanceExceptionWorkbenchSkippedItem[] = [];
    const noteArg = parsed.note !== undefined ? { note: parsed.note } : {};

    // Process attendance corrections deterministically through Runtime.execute() (`ctx.run`).
    const seenCorrections = new Set<string>();
    for (const id of parsed.correctionIds) {
      if (seenCorrections.has(id)) {
        skipped.push({ kind: 'attendance_correction', id, reason: 'duplicate' });
        continue;
      }
      seenCorrections.add(id);

      const row = correctionById.get(id);
      if (!row) {
        skipped.push({ kind: 'attendance_correction', id, reason: 'not_found' });
        continue;
      }
      if (row.legal_entity_id !== scope.legalEntityId) {
        skipped.push({ kind: 'attendance_correction', id, reason: 'out_of_scope' });
        continue;
      }
      const rowWorkDate = iso(row.attendance_date);
      if (rowWorkDate.slice(0, 7) !== parsed.month) {
        skipped.push({ kind: 'attendance_correction', id, reason: 'wrong_month' });
        continue;
      }
      if (row.employee_name === null) {
        skipped.push({ kind: 'attendance_correction', id, reason: 'employee_erased' });
        continue;
      }
      if (scope.callerEmployeeId !== null && row.employee_id === scope.callerEmployeeId) {
        skipped.push({ kind: 'attendance_correction', id, reason: 'self_approval' });
        continue;
      }
      const isL1Status = row.status === 'pending' || row.status === 'pending_l1';
      const isFinalStatus = row.status === 'pending_final';
      if (!isL1Status && !isFinalStatus) {
        skipped.push({ kind: 'attendance_correction', id, reason: 'not_pending' });
        continue;
      }
      const hasDeptAuthority = row.department_id !== null && scope.actionableDeptIds.has(row.department_id);
      if (!scope.isAdmin && (!isL1Status || !hasDeptAuthority)) {
        skipped.push({ kind: 'attendance_correction', id, reason: 'out_of_scope' });
        continue;
      }
      if (periodOrPayrollLocked) {
        skipped.push({ kind: 'attendance_correction', id, reason: 'period_or_payroll_locked' });
        continue;
      }

      if (isL1Status) {
        await ctx.run('hr.attendance.corrections.approve_l1', { requestId: row.id, ...noteArg });
        approvedCorrectionIds.push(row.id);
      } else {
        const existingLog = logByEmpDate.get(`${row.employee_id}:${rowWorkDate}`);
        const empEntityId = empCurrentEntityMap.get(row.employee_id);
        if (
          (empEntityId && lockedExtraEntities.has(empEntityId)) ||
          (existingLog && lockedExtraEntities.has(existingLog.legal_entity_id))
        ) {
          skipped.push({ kind: 'attendance_correction', id, reason: 'period_or_payroll_locked' });
          continue;
        }
        const nextCheckIn = row.requested_check_in ?? existingLog?.checked_in_at ?? null;
        const nextCheckOut = row.requested_check_out ?? existingLog?.checked_out_at ?? null;
        if (!isValidCheckPair(nextCheckIn, nextCheckOut)) {
          skipped.push({ kind: 'attendance_correction', id, reason: 'invalid_time_range' });
          continue;
        }
        await ctx.run('hr.attendance.corrections.approve_final', { requestId: row.id, ...noteArg });
        approvedCorrectionIds.push(row.id);
      }
    }

    // Process overtime requests deterministically through Runtime.execute() (`ctx.run`),
    // cumulatively tracking approved OT hours per employee across the batch.
    const seenOvertimes = new Set<string>();
    for (const id of parsed.overtimeIds) {
      if (seenOvertimes.has(id)) {
        skipped.push({ kind: 'pending_overtime', id, reason: 'duplicate' });
        continue;
      }
      seenOvertimes.add(id);

      const row = overtimeById.get(id);
      if (!row) {
        skipped.push({ kind: 'pending_overtime', id, reason: 'not_found' });
        continue;
      }
      if (row.legal_entity_id !== scope.legalEntityId) {
        skipped.push({ kind: 'pending_overtime', id, reason: 'out_of_scope' });
        continue;
      }
      if (row.month !== parsed.month) {
        skipped.push({ kind: 'pending_overtime', id, reason: 'wrong_month' });
        continue;
      }
      if (row.employee_name === null) {
        skipped.push({ kind: 'pending_overtime', id, reason: 'employee_erased' });
        continue;
      }
      if (scope.callerEmployeeId !== null && row.employee_id === scope.callerEmployeeId) {
        skipped.push({ kind: 'pending_overtime', id, reason: 'self_approval' });
        continue;
      }
      if (row.status !== 'pending_l1' && row.status !== 'pending_final') {
        skipped.push({ kind: 'pending_overtime', id, reason: 'not_pending' });
        continue;
      }
      const hasDeptAuthority = row.department_id !== null && scope.actionableDeptIds.has(row.department_id);
      if (!scope.isAdmin && (row.status !== 'pending_l1' || !hasDeptAuthority)) {
        skipped.push({ kind: 'pending_overtime', id, reason: 'out_of_scope' });
        continue;
      }
      if (scope.isAdmin && row.status === 'pending_l1' && otSettings.requireL1 && !hasDeptAuthority) {
        skipped.push({ kind: 'pending_overtime', id, reason: 'l1_required' });
        continue;
      }
      if (periodOrPayrollLocked) {
        skipped.push({ kind: 'pending_overtime', id, reason: 'period_or_payroll_locked' });
        continue;
      }

      const workDate = iso(row.work_date);
      const hoursDec = money(row.hours);
      const dayKey = `${row.employee_id}:${workDate}`;
      const monthKey = `${row.employee_id}:${row.month}`;
      const yearKey = `${row.employee_id}:${year}`;
      const prevDay = approvedOtBaseline.dayHours.get(dayKey) ?? ZERO;
      const prevMonth = approvedOtBaseline.monthHours.get(monthKey) ?? ZERO;
      const prevYear = approvedOtBaseline.yearHours.get(yearKey) ?? ZERO;

      // Guard physical 744h/month ceiling on every org pack.
      if (prevMonth.plus(hoursDec).gt(HR_OVERTIME_PHYSICAL_MONTH_MAX_HOURS)) {
        skipped.push({ kind: 'pending_overtime', id, reason: 'ot_cap_breach' });
        continue;
      }

      // Evaluate VN Labor Code Art. 107 caps strictly on VN orgs; suppress on Global orgs.
      if (!locale.isGlobal) {
        const capEval = evaluateLaborCodeArt107Caps({
          normalShiftHoursToday: shiftHoursMap.get(dayKey) ?? ZERO,
          existingDailyOtHours: prevDay,
          existingMonthlyOtHours: prevMonth,
          existingAnnualOtHours: prevYear,
          additionalOtHours: hoursDec,
          annualCapHours: otSettings.annualCapHours,
        });
        if (capEval.hasCritical) {
          skipped.push({ kind: 'pending_overtime', id, reason: 'ot_cap_breach' });
          continue;
        }
      }

      if (!scope.isAdmin || (row.status === 'pending_l1' && otSettings.requireL1 && hasDeptAuthority)) {
        await ctx.run('hr.overtime.approve_l1', { requestId: row.id, ...noteArg });
      } else {
        await ctx.run('hr.overtime.approve_final', { requestId: row.id, ...noteArg });
      }

      approvedOtBaseline.dayHours.set(dayKey, prevDay.plus(hoursDec));
      approvedOtBaseline.monthHours.set(monthKey, prevMonth.plus(hoursDec));
      approvedOtBaseline.yearHours.set(yearKey, prevYear.plus(hoursDec));
      approvedOvertimeIds.push(row.id);
    }

    ctx.audit({
      legalEntityId: scope.legalEntityId,
      month: parsed.month,
      viewerCapability: scope.viewerCapability,
      isGlobalPack: locale.isGlobal,
      approvedCorrectionCount: approvedCorrectionIds.length,
      approvedOvertimeCount: approvedOvertimeIds.length,
      skippedCount: skipped.length,
    });

    return zHrAttendanceExceptionWorkbenchBatchApproveCleanResult.parse({
      legalEntityId: scope.legalEntityId,
      month: parsed.month,
      approvedCorrectionIds,
      approvedOvertimeIds,
      skipped,
    });
  },
});

// ============================================================================
// Stage 45 S45-2 (#12890): AI Ly Brief Read, AI Status, Zero-PII Audit & Vy Watches
// ============================================================================

const WORKBENCH_BRIEF_MAX_ROWS = 60;

export interface HrAttendanceWorkbenchBriefSourceData {
  legalEntityId: string;
  month: string;
  orgTimezone: string;
  viewerCapability: HrAttendanceWorkbenchViewerCapability;
  scopeDepartmentIds: string[];
  scopeLegalEntityIds: string[];
  scopeWorkLocationIds: string[];
  lang: 'vi' | 'en';
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  source: {
    localizationPack: LocalizationPack;
    isGlobalPack: boolean;
    month: string;
    asOfDate: string;
    timesheetStatus: HrAttendanceWorkbenchTimesheetStatus;
    payrollRunStatus: HrAttendanceWorkbenchPayrollStatus;
    canLockTimesheet: boolean;
    cleanApprovableCount: number;
    missingCheckouts: Array<{
      employeeAlias: string;
      departmentAlias: string | null;
      workDate: string;
      missingCount: number;
    }>;
    anomalies: Array<{
      employeeAlias: string;
      departmentAlias: string | null;
      workDate: string;
      anomalyKind: HrAttendanceWorkbenchAnomalyKind;
    }>;
    pendingOvertimes: Array<{
      employeeAlias: string;
      departmentAlias: string | null;
      workDate: string;
      status: 'pending_l1' | 'pending_final';
      hours: string;
      capRisk: boolean;
      capNearRisk: boolean;
      exceedsDailyCombined12h: boolean;
      exceedsMonthly40h: boolean;
      exceedsAnnualCap: boolean;
      annualCapHours: number | null;
    }>;
    disputes: Array<{
      employeeAlias: string;
      departmentAlias: string | null;
      missingCheckoutCount: number;
    }>;
    totalCounts: {
      missingCheckout: number;
      geofenceKioskAnomaly: number;
      attendanceCorrection: number;
      pendingOvertime: number;
      overtimeCapBreach: number;
      overtimeCapNear: number;
      timesheetDispute: number;
      unconfirmedTimesheet: number;
      blockerCount: number;
    };
  };
  forbiddenTerms: string[];
}

function addForbiddenTerm(set: Set<string>, raw: string | null | undefined): void {
  if (!raw) return;
  const trimmed = raw.trim();
  if (trimmed.length >= 2) set.add(trimmed);
}

async function assertWorkbenchScopeRetained(
  ctx: QueryContext,
  scope: WorkbenchCallerScope,
  req: {
    expectedCapability?: HrAttendanceWorkbenchViewerCapability | undefined;
    requiredLegalEntityIds?: readonly string[] | undefined;
    requiredDepartmentIds?: readonly string[] | undefined;
    requiredWorkLocationIds?: readonly string[] | undefined;
  },
): Promise<void> {
  if (req.expectedCapability !== undefined && scope.viewerCapability !== req.expectedCapability) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Quyền truy cập bảng xử lý công đã thay đổi trong quá trình xử lý',
    );
  }
  if (req.requiredLegalEntityIds !== undefined) {
    for (const leId of req.requiredLegalEntityIds) {
      if (!isEntityInScope(scope.leScope, leId)) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Phạm vi pháp nhân của bạn đã thay đổi trong quá trình xử lý',
        );
      }
    }
  }
  if (req.requiredDepartmentIds !== undefined && req.requiredDepartmentIds.length > 0) {
    if (scope.isAdmin) {
      const deptRows = await ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', [...req.requiredDepartmentIds])
        .execute();
      const validIds = new Set(
        deptRows.filter((d) => isEntityInScope(scope.leScope, d.legal_entity_id)).map((d) => d.id),
      );
      for (const deptId of req.requiredDepartmentIds) {
        if (!validIds.has(deptId)) {
          throw new DomainError(
            'FORBIDDEN',
            403,
            'Phạm vi phòng ban của bạn đã thay đổi trong quá trình xử lý',
          );
        }
      }
    } else {
      for (const deptId of req.requiredDepartmentIds) {
        if (!scope.actionableDeptIds.has(deptId)) {
          throw new DomainError(
            'FORBIDDEN',
            403,
            'Quyền quản lý hoặc ủy quyền phòng ban của bạn đã bị thu hồi trong quá trình xử lý',
          );
        }
      }
    }
  }
  if (
    !scope.isAdmin &&
    req.requiredWorkLocationIds !== undefined &&
    req.requiredWorkLocationIds.length > 0
  ) {
    for (const locId of req.requiredWorkLocationIds) {
      if (!scope.managedLocationIds.has(locId)) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Phạm vi chi nhánh của bạn đã thay đổi trong quá trình xử lý',
        );
      }
    }
  }
}

export const attendanceExceptionWorkbenchAiStatus = defineQuery({
  name: 'hr.attendance.exception_workbench.ai_status',
  input: zHrAttendanceExceptionWorkbenchAiStatusInput,
  access: STAFF_ROLES,
  handler: async (
    ctx,
    input: HrAttendanceExceptionWorkbenchAiStatusInput,
  ): Promise<HrAttendanceExceptionWorkbenchAiStatusResult> => {
    const parsed = zHrAttendanceExceptionWorkbenchAiStatusInput.parse(input);
    const scope = await resolveWorkbenchScope(
      { ...ctx, now: new Date() },
      {
        requestedEntityId: parsed.legalEntityId,
        requestedDepartmentId: parsed.departmentId,
        allowBranchManagerOnly: true,
      },
    );
    await assertWorkbenchScopeRetained(ctx, scope, {
      expectedCapability: parsed.expectedCapability,
      requiredLegalEntityIds: parsed.requiredLegalEntityIds,
      requiredDepartmentIds: parsed.requiredDepartmentIds,
      requiredWorkLocationIds: parsed.requiredWorkLocationIds,
    });
    const meta = await readHrSelfAiMeta(ctx, false);
    return {
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
    };
  },
});

export const attendanceExceptionWorkbenchBriefRead = defineQuery({
  name: 'hr.attendance.exception_workbench.brief_read',
  input: zHrAttendanceExceptionWorkbenchBriefInput,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (
    ctx,
    input: HrAttendanceExceptionWorkbenchBriefInput,
  ): Promise<HrAttendanceWorkbenchBriefSourceData> => {
    const parsed = zHrAttendanceExceptionWorkbenchBriefInput.parse(input);
    const now = new Date();
    const computed = await computeAttendanceExceptionWorkbenchData(
      ctx,
      {
        ...(parsed.month !== undefined ? { month: parsed.month } : {}),
        ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
        ...(parsed.departmentId !== undefined ? { departmentId: parsed.departmentId } : {}),
      },
      now,
    );
    const aiMeta = await readHrSelfAiMeta(ctx, false);

    const { result, allItems, scope, locale, todayInOrgTz } = computed;
    const end = monthEnd(result.month);

    const forbidden = new Set<string>();
    forbidden.add(ctx.orgId);
    forbidden.add(result.legalEntityId);
    if (parsed.departmentId !== undefined) forbidden.add(parsed.departmentId);

    const empIds = new Set<string>();
    const deptIds = new Set<string>();
    for (const item of allItems) {
      empIds.add(item.employeeId);
      if (item.departmentId) deptIds.add(item.departmentId);
      forbidden.add(item.sourceId);
      forbidden.add(item.employeeId);
      if (item.departmentId) forbidden.add(item.departmentId);
      if (item.workLocationId) forbidden.add(item.workLocationId);
      addForbiddenTerm(forbidden, item.employeeName);
      addForbiddenTerm(forbidden, item.departmentName);
      addForbiddenTerm(forbidden, item.workLocationName);
    }

    const sortedEmpIds = [...empIds].sort((a, b) => a.localeCompare(b));
    const sortedDeptIds = [...deptIds].sort((a, b) => a.localeCompare(b));
    const empAliasById = new Map<string, string>();
    const deptAliasById = new Map<string, string>();
    sortedEmpIds.forEach((id, idx) => empAliasById.set(id, `E${idx + 1}`));
    sortedDeptIds.forEach((id, idx) => deptAliasById.set(id, `D${idx + 1}`));

    const missingCheckoutItems = allItems.filter((i) => i.bucket === 'missing_checkout');
    const anomalyItems = allItems.filter((i) => i.bucket === 'geofence_kiosk_anomaly');
    const overtimeItems = allItems.filter((i) => i.bucket === 'pending_overtime');
    const disputeItems = allItems.filter((i) => i.bucket === 'timesheet_dispute');

    const sortedOvertimeItems = [...overtimeItems].sort((a, b) => {
      const aPri = !locale.isGlobal && a.capRisk ? 0 : !locale.isGlobal && a.capNearRisk ? 1 : 2;
      const bPri = !locale.isGlobal && b.capRisk ? 0 : !locale.isGlobal && b.capNearRisk ? 1 : 2;
      return aPri - bPri || (b.workDate ?? '').localeCompare(a.workDate ?? '') || a.id.localeCompare(b.id);
    });

    const missingCheckouts = missingCheckoutItems.slice(0, WORKBENCH_BRIEF_MAX_ROWS).map((item) => ({
      employeeAlias: empAliasById.get(item.employeeId)!,
      departmentAlias: item.departmentId ? (deptAliasById.get(item.departmentId) ?? null) : null,
      workDate: item.workDate ?? end,
      missingCount: Math.max(1, Math.min(100, item.missingCheckoutCount ?? 1)),
    }));

    const anomalies = anomalyItems.slice(0, WORKBENCH_BRIEF_MAX_ROWS).map((item) => ({
      employeeAlias: empAliasById.get(item.employeeId)!,
      departmentAlias: item.departmentId ? (deptAliasById.get(item.departmentId) ?? null) : null,
      workDate: item.workDate ?? end,
      anomalyKind: item.anomalyKind ?? 'attendance_exception_pending',
    }));

    const pendingOvertimes = sortedOvertimeItems.slice(0, WORKBENCH_BRIEF_MAX_ROWS).map((item) => ({
      employeeAlias: empAliasById.get(item.employeeId)!,
      departmentAlias: item.departmentId ? (deptAliasById.get(item.departmentId) ?? null) : null,
      workDate: item.workDate ?? end,
      status: (item.status === 'pending_l1' ? 'pending_l1' : 'pending_final') as
        | 'pending_l1'
        | 'pending_final',
      hours: item.hours ?? '0',
      capRisk: locale.isGlobal ? false : item.capRisk,
      capNearRisk: locale.isGlobal ? false : item.capNearRisk,
      exceedsDailyCombined12h: locale.isGlobal
        ? false
        : (item.capRiskDetail?.exceedsDailyCombined12h ?? false),
      exceedsMonthly40h: locale.isGlobal ? false : (item.capRiskDetail?.exceedsMonthly40h ?? false),
      exceedsAnnualCap: locale.isGlobal ? false : (item.capRiskDetail?.exceedsAnnualCap ?? false),
      annualCapHours: locale.isGlobal ? null : (item.capRiskDetail?.annualCapHours ?? null),
    }));

    const disputes = disputeItems.slice(0, WORKBENCH_BRIEF_MAX_ROWS).map((item) => ({
      employeeAlias: empAliasById.get(item.employeeId)!,
      departmentAlias: item.departmentId ? (deptAliasById.get(item.departmentId) ?? null) : null,
      missingCheckoutCount: Math.max(0, Math.min(100, item.missingCheckoutCount ?? 0)),
    }));

    const overtimeCapBreach = locale.isGlobal
      ? 0
      : overtimeItems.filter((item) => item.capRisk).length;
    const overtimeCapNear = locale.isGlobal
      ? 0
      : overtimeItems.filter((item) => !item.capRisk && item.capNearRisk).length;

    const readiness = result.prePayrollReadiness;

    return {
      legalEntityId: result.legalEntityId,
      month: result.month,
      orgTimezone: result.orgTimezone,
      viewerCapability: result.viewerCapability,
      scopeDepartmentIds: scope.isAdmin
        ? parsed.departmentId !== undefined
          ? [parsed.departmentId]
          : []
        : [...scope.actionableDeptIds].sort(),
      scopeLegalEntityIds: [result.legalEntityId],
      scopeWorkLocationIds: scope.isAdmin ? [] : [...scope.managedLocationIds].sort(),
      lang: parsed.lang,
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
      source: {
        localizationPack: result.localizationPack,
        isGlobalPack: result.isGlobalPack,
        month: result.month,
        asOfDate: todayInOrgTz,
        timesheetStatus: readiness.timesheetStatus,
        payrollRunStatus: readiness.payrollRunStatus,
        canLockTimesheet: readiness.canLockTimesheet,
        cleanApprovableCount: result.counts.cleanApprovableCount,
        missingCheckouts,
        anomalies,
        pendingOvertimes,
        disputes,
        totalCounts: {
          missingCheckout: readiness.missingCheckoutCount,
          geofenceKioskAnomaly: readiness.geofenceKioskAnomalyCount,
          attendanceCorrection: readiness.pendingCorrectionCount,
          pendingOvertime: readiness.pendingOvertimeCount,
          overtimeCapBreach,
          overtimeCapNear,
          timesheetDispute: readiness.disputedTimesheetCount,
          unconfirmedTimesheet: readiness.unconfirmedTimesheetCount,
          blockerCount: readiness.blockerCount,
        },
      },
      forbiddenTerms: [...forbidden],
    };
  },
});

export const attendanceExceptionWorkbenchBriefAudit = defineCommand({
  name: 'hr.attendance.exception_workbench.brief_audit',
  input: zHrAttendanceExceptionWorkbenchBriefAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: STAFF_ROLES,
  writes: [],
  handler: async (
    ctx,
    input: HrAttendanceExceptionWorkbenchBriefAuditInput,
  ): Promise<{ ok: true }> => {
    const parsed = zHrAttendanceExceptionWorkbenchBriefAuditInput.parse(input);
    const scope = await resolveWorkbenchScope(
      { ...ctx, now: new Date() },
      {
        requestedEntityId: parsed.legalEntityId,
        requestedDepartmentId: parsed.departmentId,
        allowBranchManagerOnly: true,
      },
    );
    await assertWorkbenchScopeRetained(ctx, scope, {
      expectedCapability: parsed.expectedCapability,
      requiredLegalEntityIds: parsed.requiredLegalEntityIds,
      requiredDepartmentIds: parsed.requiredDepartmentIds,
      requiredWorkLocationIds: parsed.requiredWorkLocationIds,
    });
    // Zero-PII audit event: entity ID, month, language, AI mode, and aggregate check counts only.
    ctx.audit({
      legalEntityId: parsed.legalEntityId,
      month: parsed.month,
      lang: parsed.lang,
      aiOk: parsed.aiOk,
      aiMode: parsed.aiMode,
      checkCount: parsed.checkCount,
      flaggedCheckCount: parsed.flaggedCheckCount,
      blockingCheckCount: parsed.blockingCheckCount,
    });
    return { ok: true };
  },
});

export interface AttendanceWorkbenchTodayWatchSignals {
  currentMonth: string;
  month: string;
  exceptionsMonth: string;
  prePayrollMonth: string;
  exceptionsPendingCount: number;
  prePayrollUnfrozenCount: number;
  prePayrollHasBlockers: boolean;
}

function previousMonthYm(ym: string): string {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  if (m <= 1) return `${String(y - 1).padStart(4, '0')}-12`;
  return `${String(y).padStart(4, '0')}-${String(m - 1).padStart(2, '0')}`;
}

/**
 * Stage 45 S45-2 (#12890) content-free Vy Today watch signals for pending attendance/OT exceptions
 * and unfrozen pre-payroll timesheets. Evaluates both the prior month (while its period is unlocked
 * or its payroll run is open) and the current month, returning integer counts and oldest blocking
 * month strings ONLY (zero names, zero reasons, zero vault unseals, zero N+1 loops). Respects
 * `le_scope` for HR admins and managed plus active `hr_operational` delegated departments for L1
 * managers.
 */
export async function loadAttendanceWorkbenchTodayWatchSignals(
  ctx: QueryContext,
  todayVn: string,
  now: Date,
  mode: 'hr_admin' | 'l1_manager',
): Promise<AttendanceWorkbenchTodayWatchSignals> {
  const locale = await loadTenantLocaleInfo(ctx.trx, ctx.orgId);
  const todayInOrgTz = localDateInTimeZone(now, locale.orgTimezone);
  const currentMonth = localMonthInTimeZone(now, locale.orgTimezone);
  const priorMonth = previousMonthYm(currentMonth);
  const targetMonths = [priorMonth, currentMonth] as const;
  const rangeStart = monthStart(priorMonth);
  const rangeEnd = monthEnd(currentMonth);
  const empty: AttendanceWorkbenchTodayWatchSignals = {
    currentMonth,
    month: currentMonth,
    exceptionsMonth: currentMonth,
    prePayrollMonth: currentMonth,
    exceptionsPendingCount: 0,
    prePayrollUnfrozenCount: 0,
    prePayrollHasBlockers: false,
  };

  if (mode === 'hr_admin') {
    const kioskStartUtc = shiftDateDays(rangeStart, -1);
    const kioskEndUtc = shiftDateDays(rangeEnd, 2);
    const attMonthExpr = sql<string>`pg_catalog.to_char(al.work_date, 'YYYY-MM')`;
    const kioskMonthExpr = sql<string>`pg_catalog.to_char(kop.device_recorded_at AT TIME ZONE ${locale.orgTimezone}, 'YYYY-MM')`;
    const corrMonthExpr = sql<string>`pg_catalog.to_char(c.attendance_date, 'YYYY-MM')`;

    const [
      attLogRows,
      kioskRows,
      corrRows,
      otRows,
      periodRows,
      confirmationRows,
      payrollRows,
    ] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.attendance_log as al')
        .innerJoin('ludy_hr.payroll_employee as e', (join) =>
          join.onRef('e.org_id', '=', 'al.org_id').onRef('e.id', '=', 'al.employee_id'),
        )
        .select([
          attMonthExpr.as('month'),
          'al.legal_entity_id',
          sql<number>`pg_catalog.count(*) FILTER (WHERE al.work_date < ${todayInOrgTz}::date AND (al.status = 'missing_checkout' OR (al.checked_in_at IS NOT NULL AND al.checked_out_at IS NULL)))::int`.as(
            'missing_checkout',
          ),
          sql<number>`pg_catalog.count(*) FILTER (WHERE al.exception_status = 'pending' OR ((al.geofence_status IN ('out_of_zone', 'unverified') OR al.checkout_geofence_status IN ('out_of_zone', 'unverified')) AND (al.exception_status IS NULL OR al.exception_status = 'pending')))::int`.as(
            'geofence_anomaly',
          ),
        ])
        .where('al.org_id', '=', ctx.orgId)
        .where('al.work_date', '>=', rangeStart)
        .where('al.work_date', '<=', rangeEnd)
        .where('e.erased_at', 'is', null)
        .where(legalEntityScopeSql('al.legal_entity_id'))
        .groupBy([attMonthExpr, 'al.legal_entity_id'])
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.kiosk_offline_punch as kop')
        .innerJoin('ludy_hr.payroll_employee as e', (join) =>
          join.onRef('e.org_id', '=', 'kop.org_id').onRef('e.id', '=', 'kop.employee_id'),
        )
        .select([
          kioskMonthExpr.as('month'),
          'kop.legal_entity_id',
          sql<number>`pg_catalog.count(*)::int`.as('pending_kiosk'),
        ])
        .where('kop.org_id', '=', ctx.orgId)
        .where('kop.review_status', '=', 'pending')
        .where('kop.device_recorded_at', '>=', kioskStartUtc)
        .where('kop.device_recorded_at', '<=', kioskEndUtc)
        .where(
          sql<boolean>`pg_catalog.to_char(kop.device_recorded_at AT TIME ZONE ${locale.orgTimezone}, 'YYYY-MM') IN (${priorMonth}, ${currentMonth})`,
        )
        .where('e.erased_at', 'is', null)
        .where(legalEntityScopeSql('kop.legal_entity_id'))
        .groupBy([sql`1`, 'kop.legal_entity_id'])
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.attendance_correction_request as c')
        .innerJoin('ludy_hr.payroll_employee as e', (join) =>
          join.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
        )
        .select([
          corrMonthExpr.as('month'),
          'c.legal_entity_id',
          sql<number>`pg_catalog.count(*)::int`.as('pending_corrections'),
        ])
        .where('c.org_id', '=', ctx.orgId)
        .where('c.attendance_date', '>=', rangeStart)
        .where('c.attendance_date', '<=', rangeEnd)
        .where('c.status', 'in', [...PENDING_CORRECTION_STATUSES])
        .where('e.erased_at', 'is', null)
        .where(legalEntityScopeSql('c.legal_entity_id'))
        .groupBy([corrMonthExpr, 'c.legal_entity_id'])
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.overtime_request as ot')
        .innerJoin('ludy_hr.payroll_employee as e', (join) =>
          join.onRef('e.org_id', '=', 'ot.org_id').onRef('e.id', '=', 'ot.employee_id'),
        )
        .select([
          'ot.month',
          'ot.legal_entity_id',
          sql<number>`pg_catalog.count(*)::int`.as('pending_ot'),
        ])
        .where('ot.org_id', '=', ctx.orgId)
        .where('ot.month', 'in', [...targetMonths])
        .where('ot.status', 'in', [...PENDING_OT_STATUSES])
        .where('e.erased_at', 'is', null)
        .where(legalEntityScopeSql('ot.legal_entity_id'))
        .groupBy(['ot.month', 'ot.legal_entity_id'])
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.timesheet_period')
        .select(['month', 'legal_entity_id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('month', 'in', [...targetMonths])
        .where(legalEntityScopeSql('legal_entity_id'))
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.timesheet_confirmation as tc')
        .innerJoin('ludy_hr.timesheet_period as tp', (join) =>
          join.onRef('tp.org_id', '=', 'tc.org_id').onRef('tp.id', '=', 'tc.period_id'),
        )
        .innerJoin('ludy_hr.payroll_employee as e', (join) =>
          join.onRef('e.org_id', '=', 'tc.org_id').onRef('e.id', '=', 'tc.employee_id'),
        )
        .select([
          'tp.month',
          'tp.legal_entity_id',
          sql<number>`pg_catalog.count(*) FILTER (WHERE e.erased_at IS NULL AND tc.status = 'disputed')::int`.as('disputed'),
          sql<number>`pg_catalog.count(*) FILTER (WHERE e.erased_at IS NULL AND tc.status = 'pending')::int`.as('unconfirmed'),
          sql<number>`pg_catalog.count(*) FILTER (WHERE e.erased_at IS NULL AND e.status = 'active' AND tc.missing_checkout_count > 0)::int`.as(
            'active_missing_checkout',
          ),
        ])
        .where('tc.org_id', '=', ctx.orgId)
        .where('tp.month', 'in', [...targetMonths])
        .where(legalEntityScopeSql('tp.legal_entity_id'))
        .groupBy(['tp.month', 'tp.legal_entity_id'])
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['month', 'legal_entity_id', 'status'])
        .distinct()
        .where('org_id', '=', ctx.orgId)
        .where('month', 'in', [...targetMonths])
        .where('status', 'in', ['draft', ...FINALIZED_PAYROLL_STATUSES])
        .where(legalEntityScopeSql('legal_entity_id'))
        .execute(),
    ]);

    const keyOf = (m: string, leId: string): string => `${m}:${leId}`;
    const missingByKey = new Map<string, number>();
    const geofenceByKey = new Map<string, number>();
    for (const r of attLogRows) {
      const k = keyOf(r.month, r.legal_entity_id);
      missingByKey.set(k, Number(r.missing_checkout ?? 0));
      geofenceByKey.set(k, Number(r.geofence_anomaly ?? 0));
    }
    const kioskByKey = new Map<string, number>();
    for (const r of kioskRows) {
      kioskByKey.set(keyOf(r.month, r.legal_entity_id), Number(r.pending_kiosk ?? 0));
    }
    const corrByKey = new Map<string, number>();
    for (const r of corrRows) {
      corrByKey.set(keyOf(r.month, r.legal_entity_id), Number(r.pending_corrections ?? 0));
    }
    const otByKey = new Map<string, number>();
    for (const r of otRows) {
      otByKey.set(keyOf(r.month, r.legal_entity_id), Number(r.pending_ot ?? 0));
    }
    const periodStatusByKey = new Map<string, string>();
    for (const r of periodRows) {
      periodStatusByKey.set(keyOf(r.month, r.legal_entity_id), r.status);
    }
    const disputedByKey = new Map<string, number>();
    const unconfirmedByKey = new Map<string, number>();
    const snapshotMissingByKey = new Map<string, number>();
    for (const r of confirmationRows) {
      const k = keyOf(r.month, r.legal_entity_id);
      disputedByKey.set(k, Number(r.disputed ?? 0));
      unconfirmedByKey.set(k, Number(r.unconfirmed ?? 0));
      snapshotMissingByKey.set(k, Number(r.active_missing_checkout ?? 0));
    }
    const openPayrollKeys = new Set<string>();
    const finalizedPayrollKeys = new Set<string>();
    for (const r of payrollRows) {
      const k = keyOf(r.month, r.legal_entity_id);
      if (r.status === 'draft') {
        openPayrollKeys.add(k);
      } else {
        finalizedPayrollKeys.add(k);
      }
    }

    const entitiesByMonth = new Map<string, Set<string>>([
      [priorMonth, new Set<string>()],
      [currentMonth, new Set<string>()],
    ]);
    const addKeys = (keys: Iterable<string>): void => {
      for (const k of keys) {
        const sep = k.indexOf(':');
        if (sep <= 0) continue;
        const m = k.slice(0, sep);
        const leId = k.slice(sep + 1);
        entitiesByMonth.get(m)?.add(leId);
      }
    };
    addKeys(missingByKey.keys());
    addKeys(geofenceByKey.keys());
    addKeys(kioskByKey.keys());
    addKeys(corrByKey.keys());
    addKeys(otByKey.keys());
    addKeys(periodStatusByKey.keys());
    addKeys(disputedByKey.keys());
    addKeys(unconfirmedByKey.keys());
    addKeys(snapshotMissingByKey.keys());
    addKeys(openPayrollKeys);

    let exceptionsPendingCount = 0;
    let prePayrollUnfrozenCount = 0;
    let prePayrollHasBlockers = false;
    let exceptionsMonth: string | null = null;
    let prePayrollMonth: string | null = null;

    for (const m of targetMonths) {
      const isPrior = m === priorMonth;
      let monthExceptions = 0;
      let monthPrePayroll = 0;
      let monthPrePayrollHasBlockers = false;

      for (const leId of entitiesByMonth.get(m) ?? []) {
        const k = keyOf(m, leId);
        const periodStatus = periodStatusByKey.get(k) ?? 'not_published';
        const hasOpenPayroll = openPayrollKeys.has(k);
        const hasFinalizedPayroll = finalizedPayrollKeys.has(k) && !hasOpenPayroll;
        const hasUnfrozenPeriod = periodStatus === 'draft' || periodStatus === 'published';

        // Prior month stays active while its timesheet period is unlocked (draft/published) or its
        // payroll run is still open (draft/calculated); once locked or finalized, it stops counting.
        if (isPrior && (periodStatus === 'locked' || hasFinalizedPayroll || (!hasUnfrozenPeriod && !hasOpenPayroll))) {
          continue;
        }

        const missing = missingByKey.get(k) ?? 0;
        const geofence = geofenceByKey.get(k) ?? 0;
        const kiosk = kioskByKey.get(k) ?? 0;
        const corr = corrByKey.get(k) ?? 0;
        const ot = otByKey.get(k) ?? 0;
        const disputed = disputedByKey.get(k) ?? 0;
        const unconfirmed = unconfirmedByKey.get(k) ?? 0;
        const snapshotMissing = snapshotMissingByKey.get(k) ?? 0;

        monthExceptions += missing + geofence + kiosk + corr + ot + disputed;

        if (periodStatus === 'locked' || hasFinalizedPayroll) continue;
        if (!hasUnfrozenPeriod && !hasOpenPayroll && disputed === 0) continue;

        const entityBlockers =
          Math.max(missing, snapshotMissing) + geofence + kiosk + corr + ot + disputed + unconfirmed;
        if (entityBlockers > 0) {
          monthPrePayroll += entityBlockers;
          monthPrePayrollHasBlockers = true;
        } else {
          monthPrePayroll += 1;
        }
      }

      if (monthExceptions > 0 && exceptionsMonth === null) exceptionsMonth = m;
      exceptionsPendingCount += monthExceptions;
      // Keep prePayrollUnfrozenCount aligned 1:1 with the oldest blocking prePayrollMonth shown in the watch title.
      if (monthPrePayroll > 0 && prePayrollMonth === null) {
        prePayrollMonth = m;
        prePayrollUnfrozenCount = monthPrePayroll;
        prePayrollHasBlockers = monthPrePayrollHasBlockers;
      }
    }

    const resolvedExceptionsMonth = exceptionsMonth ?? currentMonth;
    const resolvedPrePayrollMonth = prePayrollMonth ?? currentMonth;
    const oldestBlockingMonth =
      prePayrollMonth === priorMonth || exceptionsMonth === priorMonth ? priorMonth : currentMonth;

    return {
      currentMonth,
      month: oldestBlockingMonth,
      exceptionsMonth: resolvedExceptionsMonth,
      prePayrollMonth: resolvedPrePayrollMonth,
      exceptionsPendingCount,
      prePayrollUnfrozenCount,
      prePayrollHasBlockers,
    };
  }

  // L1 manager and active hr_operational delegate mode: scoped exceptions count ONLY
  // (pre-payroll freeze watch is strictly HR admin / payroll ops).
  const callerUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (callerUserId === null) return empty;

  const [leScope, directDepts, activeDelegations] = await Promise.all([
    readCtxLeScope(ctx.trx),
    ctx.trx
      .selectFrom('ludy_hr.department')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('manager_user_id', '=', callerUserId)
      .where('archived_at', 'is', null)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.approval_delegation')
      .select(['legal_entity_id', 'delegator_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('delegate_user_id', '=', callerUserId)
      .where('status', '=', 'active')
      .where('scope', '=', 'hr_operational')
      .where('starts_on', '<=', todayVn)
      .where('ends_on', '>=', todayVn)
      .execute(),
  ]);

  const actionableDeptIds = new Set<string>();
  for (const d of directDepts) {
    if (isEntityInScope(leScope, d.legal_entity_id)) actionableDeptIds.add(d.id);
  }

  if (activeDelegations.length > 0) {
    const delegatorIds = [...new Set(activeDelegations.map((d) => d.delegator_user_id))];
    const delegationKeys = new Set(
      activeDelegations.map((d) => `${d.delegator_user_id}:${d.legal_entity_id}`),
    );
    const delegatedDepts = await ctx.trx
      .selectFrom('ludy_hr.department as d')
      .innerJoin('ludy_kernel.tenant_member as mgr', (join) =>
        join.onRef('mgr.org_id', '=', 'd.org_id').onRef('mgr.user_id', '=', 'd.manager_user_id'),
      )
      .select(['d.id', 'd.legal_entity_id', 'd.manager_user_id'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.archived_at', 'is', null)
      .where('d.manager_user_id', 'in', delegatorIds)
      .where('mgr.role', 'in', ['owner', 'admin', 'member'])
      .execute();
    for (const d of delegatedDepts) {
      if (
        d.manager_user_id !== null &&
        delegationKeys.has(`${d.manager_user_id}:${d.legal_entity_id}`) &&
        isEntityInScope(leScope, d.legal_entity_id)
      ) {
        actionableDeptIds.add(d.id);
      }
    }
  }

  const deptIdList = [...actionableDeptIds];
  if (deptIdList.length === 0) return empty;

  const corrMonthExpr = sql<string>`pg_catalog.to_char(c.attendance_date, 'YYYY-MM')`;
  const [corrRows, otRows, disputeRows, priorOpenPeriods] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.attendance_correction_request as c')
      .select([
        corrMonthExpr.as('month'),
        'c.legal_entity_id',
        sql<number>`pg_catalog.count(*)::int`.as('total'),
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.department_id', 'in', deptIdList)
      .where('c.attendance_date', '>=', rangeStart)
      .where('c.attendance_date', '<=', rangeEnd)
      .where('c.status', 'in', ['pending', 'pending_l1'])
      .where(sql<boolean>`NOT ludy_hr.is_self_employee(c.org_id, c.employee_id)`)
      .where(sql<boolean>`ludy_hr.attendance_correction_employee_name(c.org_id, c.id) IS NOT NULL`)
      .where(legalEntityScopeSql('c.legal_entity_id'))
      .groupBy([corrMonthExpr, 'c.legal_entity_id'])
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.overtime_request as ot')
      .select([
        'ot.month',
        'ot.legal_entity_id',
        sql<number>`pg_catalog.count(*)::int`.as('total'),
      ])
      .where('ot.org_id', '=', ctx.orgId)
      .where('ot.department_id', 'in', deptIdList)
      .where('ot.month', 'in', [...targetMonths])
      .where('ot.status', '=', 'pending_l1')
      .where(sql<boolean>`NOT ludy_hr.is_self_employee(ot.org_id, ot.employee_id)`)
      .where(sql<boolean>`ludy_hr.overtime_request_employee_name(ot.org_id, ot.id) IS NOT NULL`)
      .where(legalEntityScopeSql('ot.legal_entity_id'))
      .groupBy(['ot.month', 'ot.legal_entity_id'])
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.timesheet_confirmation as tc')
      .innerJoin('ludy_hr.timesheet_period as tp', (join) =>
        join.onRef('tp.org_id', '=', 'tc.org_id').onRef('tp.id', '=', 'tc.period_id'),
      )
      .select([
        'tp.month',
        'tp.legal_entity_id',
        sql<number>`pg_catalog.count(*)::int`.as('total'),
      ])
      .where('tc.org_id', '=', ctx.orgId)
      .where('tp.month', 'in', [...targetMonths])
      .where('tp.status', '=', 'published')
      .where('tc.department_id', 'in', deptIdList)
      .where('tc.status', '=', 'disputed')
      .where('tc.dispute_reason', 'is not', null)
      .where(sql<boolean>`NOT ludy_hr.is_self_employee(tc.org_id, tc.employee_id)`)
      .where(legalEntityScopeSql('tp.legal_entity_id'))
      .groupBy(['tp.month', 'tp.legal_entity_id'])
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.timesheet_period')
      .select(['legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('month', '=', priorMonth)
      .where('status', 'in', ['draft', 'published'])
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute(),
  ]);

  const priorOpenLes = new Set(priorOpenPeriods.map((r) => r.legal_entity_id));
  let priorCount = 0;
  let currentCount = 0;
  for (const r of [...corrRows, ...otRows, ...disputeRows]) {
    const n = Number(r.total ?? 0);
    if (r.month === priorMonth) {
      if (priorOpenLes.has(r.legal_entity_id)) priorCount += n;
    } else if (r.month === currentMonth) {
      currentCount += n;
    }
  }

  const exceptionsPendingCount = priorCount + currentCount;
  const resolvedMonth = priorCount > 0 ? priorMonth : currentMonth;

  return {
    currentMonth,
    month: resolvedMonth,
    exceptionsMonth: resolvedMonth,
    prePayrollMonth: currentMonth,
    exceptionsPendingCount,
    prePayrollUnfrozenCount: 0,
    prePayrollHasBlockers: false,
  };
}

// oxlint-disable-next-line typescript/no-explicit-any -- matches hrCommands/hrQueries array typing.
export const hrAttendanceWorkbenchCommands: CommandDef<any, any>[] = [
  attendanceExceptionWorkbenchBatchApproveClean,
  attendanceExceptionWorkbenchBriefAudit,
];

// oxlint-disable-next-line typescript/no-explicit-any -- matches hrCommands/hrQueries array typing.
export const hrAttendanceWorkbenchQueries: QueryDef<any, any>[] = [
  attendanceExceptionWorkbenchRead,
  attendanceExceptionWorkbenchAiStatus,
  attendanceExceptionWorkbenchBriefRead,
];
