// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 45 (S45-1, #12889, docs/plan/payroll.md Section 47):
// Exception-First Time, OT & Pre-Payroll Freeze Workbench aggregator and safe batch approval.
// Zero SQL migrations; reuses existing ludy_hr tables and canonical Runtime.execute() commands.
import { sql } from 'kysely';
import {
  HR_ERASED_NAME,
  isGlobalPack,
  localDateInTimeZone,
  localMonthInTimeZone,
  resolveOrgTimezone,
  vietnamToday,
  zHrAttendanceExceptionWorkbenchBatchApproveCleanInput,
  zHrAttendanceExceptionWorkbenchBatchApproveCleanResult,
  zHrAttendanceExceptionWorkbenchReadInput,
  zHrAttendanceExceptionWorkbenchReadResult,
  type HrAttendanceExceptionWorkbenchBatchApproveCleanInput,
  type HrAttendanceExceptionWorkbenchBatchApproveCleanResult,
  type HrAttendanceExceptionWorkbenchCapRiskDetail,
  type HrAttendanceExceptionWorkbenchItem,
  type HrAttendanceExceptionWorkbenchPayrollStatus,
  type HrAttendanceExceptionWorkbenchReadInput,
  type HrAttendanceExceptionWorkbenchReadResult,
  type HrAttendanceExceptionWorkbenchSkippedItem,
  type HrAttendanceExceptionWorkbenchTimesheetStatus,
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
import { assertLegalEntityAllowed, resolveEntity, userOf } from './employees.ts';
import { readOvertimeSettings } from './overtime.ts';
import {
  evaluateLaborCodeArt107Caps,
  loadShiftNormalHoursForEmployeeDates,
} from './overtime-caps.ts';
import { isoDate as iso, monthEnd, monthStart } from './payroll-dates.ts';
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

function isValidCheckPair(checkIn: Date | null, checkOut: Date | null): boolean {
  if (!checkIn || !checkOut) return true;
  const diffMs = checkOut.getTime() - checkIn.getTime();
  return diffMs > 0 && diffMs <= 24 * 60 * 60 * 1000;
}

interface TenantLocaleInfo {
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

interface WorkbenchCallerScope {
  callerUserId: string;
  isAdmin: boolean;
  viewerCapability: HrAttendanceWorkbenchViewerCapability;
  callerEmployeeId: string | null;
  legalEntityId: string;
  managedDeptIds: Set<string>;
  delegatedDeptIds: Set<string>;
  actionableDeptIds: Set<string>;
  managedLocationIds: Set<string>;
}

async function resolveWorkbenchScope(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role' | 'now'>,
  options: {
    requestedEntityId?: string | undefined;
    requestedDepartmentId?: string | undefined;
    todayDate: string;
    allowBranchManagerOnly: boolean;
  },
): Promise<WorkbenchCallerScope> {
  const callerUserId = userOf(ctx.actor);
  const role = ctx.role;
  if (role !== 'owner' && role !== 'admin' && role !== 'member') {
    throw options.allowBranchManagerOnly ? forbiddenWorkbenchError() : forbiddenBatchError();
  }
  const isAdmin = role === 'owner' || role === 'admin';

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
    viewerCapability,
    callerEmployeeId: selfEmp?.id ?? null,
    legalEntityId,
    managedDeptIds,
    delegatedDeptIds,
    actionableDeptIds,
    managedLocationIds,
  };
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

function normalizePayrollStatus(raw: string | undefined): HrAttendanceExceptionWorkbenchPayrollStatus {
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

function normalizeTimesheetStatus(raw: string | undefined): HrAttendanceExceptionWorkbenchTimesheetStatus {
  if (raw === 'draft' || raw === 'published' || raw === 'locked') {
    return raw;
  }
  return 'not_published';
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
    const locale = await loadTenantLocaleInfo(ctx.trx, ctx.orgId);
    const todayInOrgTz = localDateInTimeZone(ctx.now, locale.orgTimezone);
    const month = parsed.month ?? localMonthInTimeZone(ctx.now, locale.orgTimezone);
    const start = monthStart(month);
    const end = monthEnd(month);
    const year = month.slice(0, 4);

    const scope = await resolveWorkbenchScope(ctx, {
      requestedEntityId: parsed.legalEntityId,
      requestedDepartmentId: parsed.departmentId,
      todayDate: todayInOrgTz,
      allowBranchManagerOnly: true,
    });

    const deptFilterIds: string[] | null = parsed.departmentId
      ? [parsed.departmentId]
      : scope.isAdmin
        ? null
        : [...scope.actionableDeptIds];

    const canReadDeptItems = scope.isAdmin || scope.actionableDeptIds.size > 0;
    const canReadAttendanceLogs = scope.isAdmin || scope.managedLocationIds.size > 0;
    const kioskStartUtc = shiftDateDays(start, -1);
    const kioskEndUtc = shiftDateDays(end, 2);

    const [
      otSettings,
      periodRow,
      payrollRunRow,
      adminAttendanceLogs,
      branchAttendanceLogs,
      kioskOfflineRows,
      correctionRows,
      overtimeRows,
      visibleEmps,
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
      scope.isAdmin
        ? ctx.trx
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
                eb('al.status', '=', 'missing_checkout'),
                eb.and([
                  eb('al.checked_in_at', 'is not', null),
                  eb('al.checked_out_at', 'is', null),
                  eb('al.work_date', '<', todayInOrgTz),
                ]),
                eb('al.exception_status', '=', 'pending'),
                eb.and([
                  eb.or([
                    eb('al.geofence_status', '=', 'outside'),
                    eb('al.checkout_geofence_status', '=', 'outside'),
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
                eb('al.status', '=', 'missing_checkout'),
                eb.and([
                  eb('al.checked_in_at', 'is not', null),
                  eb('al.checked_out_at', 'is', null),
                  eb('al.work_date', '<', todayInOrgTz),
                ]),
                eb('al.exception_status', '=', 'pending'),
                eb.and([
                  eb.or([
                    eb('al.geofence_status', '=', 'outside'),
                    eb('al.checkout_geofence_status', '=', 'outside'),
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
            let q = ctx.trx
              .selectFrom('ludy_hr.kiosk_offline_punch as kop')
              .innerJoin('ludy_hr.kiosk_device as kd', (join) =>
                join.onRef('kd.org_id', '=', 'kop.org_id').onRef('kd.id', '=', 'kop.kiosk_device_id'),
              )
              .select([
                'kop.id',
                'kop.employee_id',
                'kop.punch_kind',
                'kop.device_recorded_at',
                'kop.review_status',
                'kop.created_at',
                'kd.work_location_id',
              ])
              .where('kop.org_id', '=', ctx.orgId)
              .where('kop.legal_entity_id', '=', scope.legalEntityId)
              .where('kop.review_status', '=', 'pending')
              .where('kop.device_recorded_at', '>=', kioskStartUtc)
              .where('kop.device_recorded_at', '<=', kioskEndUtc);
            if (!scope.isAdmin) {
              q = q.where('kd.work_location_id', 'in', [...scope.managedLocationIds]);
            }
            return q.orderBy('kop.device_recorded_at', 'desc').orderBy('kop.id', 'asc').limit(MAX_BUCKET_ROWS).execute();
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
            if (!scope.isAdmin) {
              q = q.where('c.department_id', 'in', [...scope.actionableDeptIds]);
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
            if (!scope.isAdmin) {
              q = q.where('ot.department_id', 'in', [...scope.actionableDeptIds]);
            }
            return q.orderBy('ot.work_date', 'desc').orderBy('ot.id', 'asc').limit(MAX_BUCKET_ROWS).execute();
          })()
        : Promise.resolve([]),
      scope.isAdmin ? Promise.resolve([]) : loadVisibleEmployees(ctx.trx, ctx.orgId, scope.legalEntityId),
    ]);

    const confirmationRows = periodRow && canReadDeptItems
      ? await (async () => {
          let q = ctx.trx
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
            .where('tc.period_id', '=', periodRow.id);
          if (!scope.isAdmin) {
            q = q.where('tc.department_id', 'in', [...scope.actionableDeptIds]);
          }
          return q.orderBy('tc.created_at', 'desc').orderBy('tc.id', 'asc').limit(MAX_BUCKET_ROWS * 2).execute();
        })()
      : [];

    // Filter kiosk offline punches to the requested month in orgTimezone.
    const monthKioskPunches = kioskOfflineRows.filter(
      (r) => localDateInTimeZone(new Date(r.device_recorded_at), locale.orgTimezone).slice(0, 7) === month,
    );

    // Build non-PII employee directory (display_name + department_id only; never unseals vault or reads salary/bank).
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

    // Batch-resolve any remaining employee metadata for admin (kiosk punches + timesheet confirmations).
    const missingEmpIds = new Set<string>();
    if (scope.isAdmin) {
      for (const r of monthKioskPunches) {
        if (!empMeta.has(r.employee_id)) missingEmpIds.add(r.employee_id);
      }
      for (const r of confirmationRows) {
        if (!empMeta.has(r.employee_id)) missingEmpIds.add(r.employee_id);
      }
    }

    const otEmpIds = [...new Set(overtimeRows.map((r) => r.employee_id))];
    const otWorkDates = [...new Set(overtimeRows.map((r) => iso(r.work_date)))];

    const [extraAdminEmps, approvedOtBaseline, shiftHoursMap] = await Promise.all([
      scope.isAdmin && missingEmpIds.size > 0
        ? ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['id', 'display_name', 'department_id', 'erased_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', [...missingEmpIds])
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

    for (const e of extraAdminEmps) {
      empMeta.set(e.id, {
        displayName: e.erased_at !== null ? HR_ERASED_NAME : e.display_name,
        departmentId: e.department_id,
        erased: e.erased_at !== null,
      });
    }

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

    const [deptMap, locationMap] = await Promise.all([
      loadDepartmentNameMap(ctx.trx, ctx.orgId, [...allDeptIds]),
      loadWorkLocationLabels(ctx.trx, ctx.orgId, [...allLocationIds]),
    ]);

    const resolveEmpName = (employeeId: string, fallbackName?: string | null): string => {
      if (fallbackName) return fallbackName;
      return empMeta.get(employeeId)?.displayName ?? `Employee #${employeeId.slice(0, 8)}`;
    };

    const resolveEmpDeptId = (employeeId: string, explicitDeptId?: string | null): string | null =>
      explicitDeptId ?? empMeta.get(employeeId)?.departmentId ?? null;

    const timesheetStatus = normalizeTimesheetStatus(periodRow?.status);
    const payrollRunStatus = normalizePayrollStatus(payrollRunRow?.status);
    const timesheetLocked = timesheetStatus === 'locked';
    const payrollLocked = (FINALIZED_PAYROLL_STATUSES as readonly string[]).includes(payrollRunStatus);

    const allItems: HrAttendanceExceptionWorkbenchItem[] = [];
    const entityMissingCheckoutIds = new Set<string>();
    const entityAnomalyIds = new Set<string>();

    const matchesDepartmentFilter = (deptId: string | null): boolean => {
      if (!deptFilterIds) return true;
      return deptId !== null && deptFilterIds.includes(deptId);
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
        row.status === 'missing_checkout' ||
        (row.checked_in_at !== null && row.checked_out_at === null && workDate < todayInOrgTz);
      const isGeofenceOutside =
        (row.geofence_status === 'outside' || row.checkout_geofence_status === 'outside') &&
        row.exception_status !== 'approved' &&
        row.exception_status !== 'rejected';
      const isExceptionPending = row.exception_status === 'pending';

      const isSelf = scope.callerEmployeeId !== null && row.employee_id === scope.callerEmployeeId;
      const locName = row.work_location_id ? (locationMap.get(row.work_location_id)?.name ?? null) : null;
      const deptName = row.resolvedDeptId ? (deptMap.get(row.resolvedDeptId)?.name ?? null) : null;

      if (isMissingCheckout) {
        entityMissingCheckoutIds.add(row.id);
        missingCheckoutEmpIdsFromLogs.add(row.employee_id);
        if (matchesDepartmentFilter(row.resolvedDeptId)) {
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
      }

      if (isGeofenceOutside || isExceptionPending) {
        entityAnomalyIds.add(`log:${row.id}`);
        if (matchesDepartmentFilter(row.resolvedDeptId)) {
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
            status: row.exception_status ?? row.geofence_status,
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
    }

    // 1b. Non-admin L1 dept manager / delegate fallback for missing checkouts via timesheet_confirmation snapshot
    if (!scope.isAdmin && scope.actionableDeptIds.size > 0) {
      for (const tc of confirmationRows) {
        if (tc.missing_checkout_count <= 0) continue;
        if (missingCheckoutEmpIdsFromLogs.has(tc.employee_id)) continue;
        const deptId = resolveEmpDeptId(tc.employee_id, tc.department_id);
        if (!matchesDepartmentFilter(deptId)) continue;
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

    // 2b. Pending kiosk offline punches
    for (const punch of monthKioskPunches) {
      const empInfo = empMeta.get(punch.employee_id);
      if (empInfo?.erased) continue;
      entityAnomalyIds.add(`kiosk:${punch.id}`);
      const deptId = resolveEmpDeptId(punch.employee_id);
      if (!matchesDepartmentFilter(deptId)) continue;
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
            (punch.work_location_id !== null && scope.managedLocationIds.has(punch.work_location_id))),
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
    let entityPendingCorrectionCount = 0;
    for (const row of correctionRows) {
      entityPendingCorrectionCount += 1;
      const deptId = resolveEmpDeptId(row.employee_id, row.department_id);
      if (!matchesDepartmentFilter(deptId)) continue;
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
        batchEligible: canAct,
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
    let entityPendingOvertimeCount = 0;
    for (const row of overtimeRows) {
      entityPendingOvertimeCount += 1;
      const deptId = resolveEmpDeptId(row.employee_id, row.department_id);
      if (!matchesDepartmentFilter(deptId)) continue;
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

    // 5. Timesheet disputes + unconfirmed counts
    let entityDisputedCount = 0;
    let entityUnconfirmedCount = 0;
    let entitySnapshotMissingCheckoutCount = 0;
    let scopedUnconfirmedCount = 0;
    for (const tc of confirmationRows) {
      const empInfo = empMeta.get(tc.employee_id);
      if (empInfo?.erased) continue;
      if (tc.status === 'disputed') entityDisputedCount += 1;
      if (tc.status === 'pending') entityUnconfirmedCount += 1;
      if (tc.missing_checkout_count > 0) entitySnapshotMissingCheckoutCount += 1;

      const deptId = resolveEmpDeptId(tc.employee_id, tc.department_id);
      if (!matchesDepartmentFilter(deptId)) continue;
      if (tc.status === 'pending') scopedUnconfirmedCount += 1;
      if (tc.status !== 'disputed') continue;

      const isSelf = scope.callerEmployeeId !== null && tc.employee_id === scope.callerEmployeeId;
      const hasDeptAuthority = deptId !== null && scope.actionableDeptIds.has(deptId);
      const canAct = timesheetStatus === 'published' && !isSelf && (scope.isAdmin || hasDeptAuthority);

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

    const scopedBlockerCount = counts.total + scopedUnconfirmedCount;
    const entityBlockerCount =
      entityMissingCheckoutIds.size +
      entitySnapshotMissingCheckoutCount +
      entityAnomalyIds.size +
      entityPendingCorrectionCount +
      entityPendingOvertimeCount +
      entityDisputedCount +
      entityUnconfirmedCount;

    const canLockTimesheet =
      scope.isAdmin &&
      periodRow !== undefined &&
      timesheetStatus === 'published' &&
      !payrollLocked &&
      entityBlockerCount === 0;

    return zHrAttendanceExceptionWorkbenchReadResult.parse({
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
        missingCheckoutCount: counts.missing_checkout,
        geofenceKioskAnomalyCount: counts.geofence_kiosk_anomaly,
        pendingCorrectionCount: counts.attendance_correction,
        pendingOvertimeCount: counts.pending_overtime,
        disputedTimesheetCount: counts.timesheet_dispute,
        unconfirmedTimesheetCount: scopedUnconfirmedCount,
        timesheetPeriodId: periodRow?.id ?? null,
        timesheetStatus,
        timesheetLockedAt: isoTsNullable(periodRow?.locked_at),
        payrollRunId: payrollRunRow?.id ?? null,
        payrollRunStatus,
        canLockTimesheet,
      },
    });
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
    const todayInOrgTz = localDateInTimeZone(ctx.now, locale.orgTimezone);
    const year = parsed.month.slice(0, 4);

    const scope = await resolveWorkbenchScope(ctx, {
      requestedEntityId: parsed.legalEntityId,
      todayDate: todayInOrgTz,
      allowBranchManagerOnly: false,
    });

    const uniqueCorrectionIds = [...new Set(parsed.correctionIds)];
    const uniqueOvertimeIds = [...new Set(parsed.overtimeIds)];

    const [otSettings, periodRow, lockedPayrollRun, correctionRows, overtimeRows] = await Promise.all([
      readOvertimeSettings(ctx.trx, ctx.orgId),
      ctx.trx
        .selectFrom('ludy_hr.timesheet_period')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', scope.legalEntityId)
        .where('month', '=', parsed.month)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', scope.legalEntityId)
        .where('month', '=', parsed.month)
        .where('status', 'in', [...FINALIZED_PAYROLL_STATUSES])
        .limit(1)
        .executeTakeFirst(),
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

    const periodOrPayrollLocked = periodRow?.status === 'locked' || lockedPayrollRun !== undefined;

    // Batch-load existing attendance logs for final-approval check-in/out validation (admin only).
    const finalCorrectionEmpIds = scope.isAdmin
      ? [...new Set(correctionRows.filter((c) => c.status === 'pending_final').map((c) => c.employee_id))]
      : [];
    const finalCorrectionDates = scope.isAdmin
      ? [...new Set(correctionRows.filter((c) => c.status === 'pending_final').map((c) => iso(c.attendance_date)))]
      : [];

    const otEmpIds = [...new Set(overtimeRows.map((o) => o.employee_id))];
    const otWorkDates = [...new Set(overtimeRows.map((o) => iso(o.work_date)))];

    const [existingCorrectionLogs, approvedOtBaseline, shiftHoursMap] = await Promise.all([
      finalCorrectionEmpIds.length > 0 && finalCorrectionDates.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.attendance_log')
            .select(['employee_id', 'work_date', 'checked_in_at', 'checked_out_at'])
            .where('org_id', '=', ctx.orgId)
            .where('employee_id', 'in', finalCorrectionEmpIds)
            .where('work_date', 'in', finalCorrectionDates)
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

// oxlint-disable-next-line typescript/no-explicit-any -- matches hrCommands/hrQueries array typing.
export const hrAttendanceWorkbenchCommands: CommandDef<any, any>[] = [
  attendanceExceptionWorkbenchBatchApproveClean,
];

// oxlint-disable-next-line typescript/no-explicit-any -- matches hrCommands/hrQueries array typing.
export const hrAttendanceWorkbenchQueries: QueryDef<any, any>[] = [
  attendanceExceptionWorkbenchRead,
];
