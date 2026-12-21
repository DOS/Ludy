// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39D S39D-1 (#11135, docs/plan/payroll.md section 41):
// Payroll budget plans (annual/monthly caps across org, department, and work_location scopes),
// 1-click baseline seeding (from latest locked payroll run or target revenue % for 1-person OPCs),
// approved headcount budget lines, and strictly salary-isolated manager headcount slot queries.
import { sql } from 'kysely';
import {
  tableWrite,
  vietnamToday,
  zHrBudgetPlanList,
  zHrBudgetPlanRef,
  zHrBudgetPlanSeedBaseline,
  zHrBudgetPlanUpsert,
  zHrHeadcountLineList,
  zHrHeadcountLineRef,
  zHrHeadcountLineUpsert,
  zHrHeadcountSlotList,
  type HrBudgetBaselineSourceValue,
  type HrBudgetPlanActionResult,
  type HrBudgetPlanListResult,
  type HrBudgetPlanSeedBaselineResult,
  type HrBudgetPlanView,
  type HrBudgetScopeTypeValue,
  type HrBudgetStatusValue,
  type HrHeadcountLineActionResult,
  type HrHeadcountLineListResult,
  type HrHeadcountLineView,
  type HrHeadcountSlotListResult,
  type HrHeadcountSlotView,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  resolveEntity,
  userOf,
} from './employees.ts';
import { STAFF_ROLES } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import {
  isoTimestamp,
  loadDepartmentNameMap,
  requireStage6bRole,
} from './stage6b-shared.ts';

type Trx = QueryContext['trx'];

const ZERO = money('0');
const PERCENT_SCALE = money('100');
const MONTHS_PER_YEAR = money('12');
const MAX_NUMERIC_18_2 = money('9999999999999999.99');

const LOCKED_RUN_STATUSES = ['approved', 'paid', 'closed'] as const;

const scopeInvalid = (detail: string) =>
  new DomainError('HR_BUDGET_SCOPE_INVALID', 422, detail);

const periodMismatch = (detail: string) =>
  new DomainError('HR_BUDGET_PERIOD_MISMATCH', 422, detail);

const departmentInvalid = () =>
  new DomainError(
    'HR_BUDGET_DEPARTMENT_INVALID',
    422,
    'Phòng ban không tồn tại, đã lưu trữ hoặc không thuộc pháp nhân này',
  );

const workLocationInvalid = () =>
  new DomainError(
    'HR_BUDGET_WORK_LOCATION_INVALID',
    422,
    'Chi nhánh / địa điểm làm việc không tồn tại, đã lưu trữ hoặc không thuộc pháp nhân này',
  );

const planNotFound = () =>
  new DomainError('HR_BUDGET_PLAN_NOT_FOUND', 404, 'Không tìm thấy kế hoạch quỹ lương này');

const planDuplicate = () =>
  new DomainError(
    'HR_BUDGET_PLAN_DUPLICATE',
    409,
    'Đã có kế hoạch quỹ lương đang hoạt động cho phạm vi và kỳ này',
  );

const headcountLineNotFound = () =>
  new DomainError('HR_HEADCOUNT_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng định biên nhân sự này');

const headcountLineDuplicate = () =>
  new DomainError(
    'HR_HEADCOUNT_LINE_DUPLICATE',
    409,
    'Đã có dòng định biên đang hoạt động cho chức danh, phạm vi và tháng bắt đầu này',
  );

const baselineSourceRequired = () =>
  new DomainError(
    'HR_BUDGET_BASELINE_SOURCE_REQUIRED',
    422,
    'Chưa có kỳ lương đã duyệt để lấy định mức gốc; hãy nhập doanh thu mục tiêu và tỷ lệ quỹ lương (%) hoặc hạn mức tháng dự kiến',
  );

const slotsForbidden = () =>
  new DomainError(
    'HR_BUDGET_SLOTS_FORBIDDEN',
    403,
    'Chỉ quản trị viên hoặc quản lý phòng ban / chi nhánh đang hoạt động mới xem được định biên nhân sự',
  );

const amountOverflow = () =>
  new DomainError(
    'HR_BUDGET_AMOUNT_OVERFLOW',
    422,
    'Số tiền hạn mức quỹ lương hoặc doanh thu mục tiêu sau khi nhân hệ số vượt giới hạn cho phép',
  );

function assertFitsNumeric18_2(value: ReturnType<typeof money>): void {
  if (value.greaterThan(MAX_NUMERIC_18_2)) {
    throw amountOverflow();
  }
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === '23505'
  );
}

function currentVietnamYear(): number {
  return Number(vietnamToday().slice(0, 4));
}

function normalizeMoney2(value: string): string {
  return money(value).toDecimalPlaces(2).toFixed(2);
}

function normalizePct2(value: string): string {
  return money(value).toDecimalPlaces(2).toFixed(2);
}

function normalizeNote(note: string | null | undefined): string | null {
  if (note === undefined || note === null) return null;
  const trimmed = note.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function assertScopeInputs(
  scopeType: HrBudgetScopeTypeValue,
  departmentId: string | null,
  workLocationId: string | null,
): void {
  if (scopeType === 'org') {
    if (departmentId !== null || workLocationId !== null) {
      throw scopeInvalid('Kế hoạch cấp toàn công ty không gắn phòng ban hoặc chi nhánh');
    }
    return;
  }
  if (scopeType === 'department') {
    if (departmentId === null || workLocationId !== null) {
      throw scopeInvalid('Kế hoạch cấp phòng ban phải chọn đúng một phòng ban và không chọn chi nhánh');
    }
    return;
  }
  if (workLocationId === null || departmentId !== null) {
    throw scopeInvalid('Kế hoạch cấp chi nhánh phải chọn đúng một chi nhánh và không chọn phòng ban');
  }
}

function assertMonthInFiscalYear(fiscalYear: number, month: string | null, label: string): void {
  if (month === null) return;
  if (Number(month.slice(0, 4)) !== fiscalYear) {
    throw periodMismatch(`${label} (${month}) phải nằm trong năm tài chính ${fiscalYear}`);
  }
}

async function assertActiveDepartment(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  departmentId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('ludy_hr.department')
    .select(['id', 'legal_entity_id', 'archived_at'])
    .where('org_id', '=', orgId)
    .where('id', '=', departmentId)
    .executeTakeFirst();
  if (!row || row.legal_entity_id !== legalEntityId || row.archived_at !== null) {
    throw departmentInvalid();
  }
}

async function assertActiveWorkLocation(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  workLocationId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('ludy_hr.work_location')
    .select(['id', 'legal_entity_id', 'archived_at'])
    .where('org_id', '=', orgId)
    .where('id', '=', workLocationId)
    .executeTakeFirst();
  if (!row || row.legal_entity_id !== legalEntityId || row.archived_at !== null) {
    throw workLocationInvalid();
  }
}

async function loadWorkLocationNameMap(
  trx: Trx,
  orgId: string,
  locationIds: readonly string[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (locationIds.length === 0) return map;
  const rows = await trx
    .selectFrom('ludy_hr.work_location')
    .select(['id', 'name'])
    .where('org_id', '=', orgId)
    .where('id', 'in', [...locationIds])
    .execute();
  for (const r of rows) {
    map.set(r.id, r.name);
  }
  return map;
}

interface RawBudgetPlanRow {
  id: string;
  legal_entity_id: string;
  fiscal_year: number;
  period_month: string | null;
  scope_type: HrBudgetScopeTypeValue;
  department_id: string | null;
  work_location_id: string | null;
  payroll_cap_vnd: string;
  target_revenue_vnd: string | null;
  target_payroll_pct_of_revenue: string | null;
  employer_burden_included: boolean;
  status: HrBudgetStatusValue;
  note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawHeadcountLineRow {
  id: string;
  legal_entity_id: string;
  fiscal_year: number;
  scope_type: HrBudgetScopeTypeValue;
  department_id: string | null;
  work_location_id: string | null;
  role_title: string;
  approved_headcount: number;
  planned_monthly_gross_vnd: string | null;
  planned_start_month: string | null;
  status: HrBudgetStatusValue;
  note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawManagerSlotRow {
  id: string;
  legal_entity_id: string;
  fiscal_year: number;
  scope_type: HrBudgetScopeTypeValue;
  department_id: string | null;
  work_location_id: string | null;
  role_title: string;
  approved_headcount: number;
  planned_start_month: string | null;
  status: HrBudgetStatusValue;
  active_headcount: number;
  open_job_opening_count: number;
}

function toBudgetPlanView(
  row: RawBudgetPlanRow,
  deptNames: Map<string, { name: string }>,
  locNames: Map<string, string>,
): HrBudgetPlanView {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    fiscalYear: row.fiscal_year,
    periodMonth: row.period_month,
    scopeType: row.scope_type,
    departmentId: row.department_id,
    departmentName: row.department_id ? (deptNames.get(row.department_id)?.name ?? null) : null,
    workLocationId: row.work_location_id,
    workLocationName: row.work_location_id ? (locNames.get(row.work_location_id) ?? null) : null,
    payrollCapVnd: row.payroll_cap_vnd,
    targetRevenueVnd: row.target_revenue_vnd,
    targetPayrollPctOfRevenue: row.target_payroll_pct_of_revenue,
    employerBurdenIncluded: row.employer_burden_included,
    status: row.status,
    note: row.note,
    createdBy: row.created_by,
    createdAt: isoTimestamp(row.created_at)!,
    updatedAt: isoTimestamp(row.updated_at)!,
  };
}

function toHeadcountLineView(
  row: RawHeadcountLineRow,
  deptNames: Map<string, { name: string }>,
  locNames: Map<string, string>,
): HrHeadcountLineView {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    fiscalYear: row.fiscal_year,
    scopeType: row.scope_type,
    departmentId: row.department_id,
    departmentName: row.department_id ? (deptNames.get(row.department_id)?.name ?? null) : null,
    workLocationId: row.work_location_id,
    workLocationName: row.work_location_id ? (locNames.get(row.work_location_id) ?? null) : null,
    roleTitle: row.role_title,
    approvedHeadcount: row.approved_headcount,
    plannedMonthlyGrossVnd: row.planned_monthly_gross_vnd,
    plannedStartMonth: row.planned_start_month,
    status: row.status,
    note: row.note,
    createdBy: row.created_by,
    createdAt: isoTimestamp(row.created_at)!,
    updatedAt: isoTimestamp(row.updated_at)!,
  };
}

async function hydrateBudgetPlans(
  trx: Trx,
  orgId: string,
  rows: readonly RawBudgetPlanRow[],
): Promise<HrBudgetPlanView[]> {
  const deptIds = [
    ...new Set(rows.map((r) => r.department_id).filter((id): id is string => id !== null)),
  ];
  const locIds = [
    ...new Set(rows.map((r) => r.work_location_id).filter((id): id is string => id !== null)),
  ];
  const [deptNames, locNames] = await Promise.all([
    loadDepartmentNameMap(trx, orgId, deptIds),
    loadWorkLocationNameMap(trx, orgId, locIds),
  ]);
  return rows.map((r) => toBudgetPlanView(r, deptNames, locNames));
}

async function hydrateHeadcountLines(
  trx: Trx,
  orgId: string,
  rows: readonly RawHeadcountLineRow[],
): Promise<HrHeadcountLineView[]> {
  const deptIds = [
    ...new Set(rows.map((r) => r.department_id).filter((id): id is string => id !== null)),
  ];
  const locIds = [
    ...new Set(rows.map((r) => r.work_location_id).filter((id): id is string => id !== null)),
  ];
  const [deptNames, locNames] = await Promise.all([
    loadDepartmentNameMap(trx, orgId, deptIds),
    loadWorkLocationNameMap(trx, orgId, locIds),
  ]);
  return rows.map((r) => toHeadcountLineView(r, deptNames, locNames));
}

// ============================================================================
// Payroll budget plan queries & commands (owner / admin, hr.payroll.run)
// ============================================================================
export const budgetPlanList = defineQuery({
  name: 'hr.budget.plan.list',
  input: zHrBudgetPlanList,
  access: MANAGERS,
  permission: 'hr.payroll.run',
  handler: async (ctx, input): Promise<HrBudgetPlanListResult> => {
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);
    const fiscalYear = input.fiscalYear ?? currentVietnamYear();

    let query = ctx.trx
      .selectFrom('ludy_hr.payroll_budget_plan')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('fiscal_year', '=', fiscalYear);

    if (!input.includeArchived) {
      query = query.where('status', '=', 'active');
    }
    if (input.scopeType) {
      query = query.where('scope_type', '=', input.scopeType);
    }
    if (input.departmentId) {
      query = query.where('department_id', '=', input.departmentId);
    }
    if (input.workLocationId) {
      query = query.where('work_location_id', '=', input.workLocationId);
    }

    const rows = await query
      .orderBy('status', 'asc')
      .orderBy('scope_type', 'asc')
      .orderBy(sql`period_month ASC NULLS FIRST`)
      .orderBy('id', 'asc')
      .limit(500)
      .execute();

    const plans = await hydrateBudgetPlans(ctx.trx, ctx.orgId, rows as RawBudgetPlanRow[]);
    return { legalEntityId, fiscalYear, plans };
  },
});

export const budgetPlanUpsert = defineCommand({
  name: 'hr.budget.plan.upsert',
  input: zHrBudgetPlanUpsert,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_budget_plan', [
      'id',
      'legal_entity_id',
      'fiscal_year',
      'period_month',
      'scope_type',
      'department_id',
      'work_location_id',
      'payroll_cap_vnd',
      'target_revenue_vnd',
      'target_payroll_pct_of_revenue',
      'employer_burden_included',
      'status',
      'note',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrBudgetPlanActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const periodMonth = input.periodMonth ?? null;
    const departmentId = input.departmentId ?? null;
    const workLocationId = input.workLocationId ?? null;
    const note = normalizeNote(input.note);

    assertScopeInputs(input.scopeType, departmentId, workLocationId);
    assertMonthInFiscalYear(input.fiscalYear, periodMonth, 'Tháng ngân sách');

    let existingById: RawBudgetPlanRow | undefined;
    let legalEntityId: string;
    if (input.id) {
      existingById = (await ctx.trx
        .selectFrom('ludy_hr.payroll_budget_plan')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .forUpdate()
        .executeTakeFirst()) as RawBudgetPlanRow | undefined;
      if (!existingById) throw planNotFound();
      legalEntityId = existingById.legal_entity_id;
      if (input.legalEntityId && input.legalEntityId !== legalEntityId) {
        throw scopeInvalid('Không thể đổi pháp nhân của kế hoạch quỹ lương đã tạo');
      }
      await assertLegalEntityAllowed(ctx, legalEntityId);
    } else {
      legalEntityId = await resolveEntity(ctx, input.legalEntityId);
      await assertLegalEntityAllowed(ctx, legalEntityId);
    }

    if (departmentId !== null) {
      await assertActiveDepartment(ctx.trx, ctx.orgId, legalEntityId, departmentId);
    }
    if (workLocationId !== null) {
      await assertActiveWorkLocation(ctx.trx, ctx.orgId, legalEntityId, workLocationId);
    }

    const capVnd = normalizeMoney2(input.payrollCapVnd);
    const targetRevVnd =
      input.targetRevenueVnd !== undefined && input.targetRevenueVnd !== null
        ? normalizeMoney2(input.targetRevenueVnd)
        : null;
    const targetPct =
      input.targetPayrollPctOfRevenue !== undefined && input.targetPayrollPctOfRevenue !== null
        ? normalizePct2(input.targetPayrollPctOfRevenue)
        : null;
    const employerBurdenIncluded = input.employerBurdenIncluded ?? true;

    try {
      let saved: RawBudgetPlanRow;
      let action: 'created' | 'updated';

      if (existingById) {
        saved = (await ctx.trx
          .updateTable('ludy_hr.payroll_budget_plan')
          .set({
            fiscal_year: input.fiscalYear,
            period_month: periodMonth,
            scope_type: input.scopeType,
            department_id: departmentId,
            work_location_id: workLocationId,
            payroll_cap_vnd: capVnd,
            target_revenue_vnd: targetRevVnd,
            target_payroll_pct_of_revenue: targetPct,
            employer_burden_included: employerBurdenIncluded,
            status: 'active',
            note,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existingById.id)
          .returningAll()
          .executeTakeFirstOrThrow()) as RawBudgetPlanRow;
        action = 'updated';
      } else {
        // Check for existing active plan on the exact scope + period to support idempotent upsert.
        let matchQuery = ctx.trx
          .selectFrom('ludy_hr.payroll_budget_plan')
          .selectAll()
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('fiscal_year', '=', input.fiscalYear)
          .where('scope_type', '=', input.scopeType)
          .where('status', '=', 'active');
        matchQuery =
          periodMonth === null
            ? matchQuery.where('period_month', 'is', null)
            : matchQuery.where('period_month', '=', periodMonth);
        matchQuery =
          departmentId === null
            ? matchQuery.where('department_id', 'is', null)
            : matchQuery.where('department_id', '=', departmentId);
        matchQuery =
          workLocationId === null
            ? matchQuery.where('work_location_id', 'is', null)
            : matchQuery.where('work_location_id', '=', workLocationId);

        const existingScope = (await matchQuery.forUpdate().executeTakeFirst()) as
          | RawBudgetPlanRow
          | undefined;

        if (existingScope) {
          saved = (await ctx.trx
            .updateTable('ludy_hr.payroll_budget_plan')
            .set({
              payroll_cap_vnd: capVnd,
              target_revenue_vnd: targetRevVnd,
              target_payroll_pct_of_revenue: targetPct,
              employer_burden_included: employerBurdenIncluded,
              note,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existingScope.id)
            .returningAll()
            .executeTakeFirstOrThrow()) as RawBudgetPlanRow;
          action = 'updated';
        } else {
          saved = (await ctx.trx
            .insertInto('ludy_hr.payroll_budget_plan')
            .values({
              org_id: ctx.orgId,
              legal_entity_id: legalEntityId,
              fiscal_year: input.fiscalYear,
              period_month: periodMonth,
              scope_type: input.scopeType,
              department_id: departmentId,
              work_location_id: workLocationId,
              payroll_cap_vnd: capVnd,
              target_revenue_vnd: targetRevVnd,
              target_payroll_pct_of_revenue: targetPct,
              employer_burden_included: employerBurdenIncluded,
              status: 'active',
              note,
              created_by: callerUserId,
            })
            .returningAll()
            .executeTakeFirstOrThrow()) as RawBudgetPlanRow;
          action = 'created';
        }
      }

      // Never log raw VND amounts in WORM audit_event.
      ctx.audit({
        action,
        planId: saved.id,
        legalEntityId: saved.legal_entity_id,
        fiscalYear: saved.fiscal_year,
        periodMonth: saved.period_month,
        scopeType: saved.scope_type,
        hasDepartmentScope: saved.department_id !== null,
        hasWorkLocationScope: saved.work_location_id !== null,
        employerBurdenIncluded: saved.employer_burden_included,
      });

      const [plan] = await hydrateBudgetPlans(ctx.trx, ctx.orgId, [saved]);
      return { plan: plan! };
    } catch (err) {
      if (isPgUniqueViolation(err)) throw planDuplicate();
      throw err;
    }
  },
});

export const budgetPlanArchive = defineCommand({
  name: 'hr.budget.plan.archive',
  input: zHrBudgetPlanRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_budget_plan', ['status', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrBudgetPlanActionResult> => {
    const existing = (await ctx.trx
      .selectFrom('ludy_hr.payroll_budget_plan')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as RawBudgetPlanRow | undefined;
    if (!existing) throw planNotFound();
    await assertLegalEntityAllowed(ctx, existing.legal_entity_id);

    const updated =
      existing.status === 'archived'
        ? existing
        : ((await ctx.trx
            .updateTable('ludy_hr.payroll_budget_plan')
            .set({ status: 'archived', updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.id)
            .returningAll()
            .executeTakeFirstOrThrow()) as RawBudgetPlanRow);

    ctx.audit({
      action: 'archived',
      planId: updated.id,
      legalEntityId: updated.legal_entity_id,
      fiscalYear: updated.fiscal_year,
      periodMonth: updated.period_month,
      scopeType: updated.scope_type,
    });

    const [plan] = await hydrateBudgetPlans(ctx.trx, ctx.orgId, [updated]);
    return { plan: plan! };
  },
});

export const budgetPlanSeedBaseline = defineCommand({
  name: 'hr.budget.plan.seed_baseline',
  input: zHrBudgetPlanSeedBaseline,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_budget_plan', [
      'id',
      'legal_entity_id',
      'fiscal_year',
      'period_month',
      'scope_type',
      'department_id',
      'work_location_id',
      'payroll_cap_vnd',
      'target_revenue_vnd',
      'target_payroll_pct_of_revenue',
      'employer_burden_included',
      'status',
      'note',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrBudgetPlanSeedBaselineResult> => {
    const callerUserId = userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);
    const employerBurdenIncluded = input.employerBurdenIncluded ?? true;
    const overwriteExisting = input.overwriteExisting ?? false;
    const growthBufferPct = input.growthBufferPct ? money(input.growthBufferPct) : ZERO;
    const note = normalizeNote(input.note);

    // 1. Check latest locked payroll run (approved / paid / closed) for this legal entity.
    let sourceKind: HrBudgetBaselineSourceValue | null = null;
    let sourcePayrollRunMonth: string | null = null;
    let baseMonthlyCap = ZERO;

    const latestRun = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'month'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('status', 'in', [...LOCKED_RUN_STATUSES])
      .orderBy('month', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();

    if (latestRun) {
      const latestMonthRuns = await ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('status', 'in', [...LOCKED_RUN_STATUSES])
        .where('month', '=', latestRun.month)
        .execute();
      const latestMonthRunIds = latestMonthRuns.map((r) => r.id);

      const lines = await ctx.trx
        .selectFrom('ludy_hr.payroll_line')
        .select(['gross', 'employer_cost', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('run_id', 'in', latestMonthRunIds)
        .where('status', '!=', 'refused')
        .execute();

      let runTotal = ZERO;
      for (const line of lines) {
        const lineAmt = employerBurdenIncluded
          ? line.employer_cost ?? line.gross
          : line.gross;
        if (lineAmt !== null) {
          runTotal = runTotal.plus(money(lineAmt));
        }
      }
      if (runTotal.greaterThan(0)) {
        sourceKind = 'locked_payroll_run';
        sourcePayrollRunMonth = latestRun.month;
        baseMonthlyCap = runTotal;
      }
    }

    // 2. Fallback for 1-person OPC or brand-new org: targetRevenueVnd * targetPayrollPctOfRevenue / 100.
    if (
      sourceKind === null &&
      input.targetRevenueVnd !== undefined &&
      input.targetRevenueVnd !== null &&
      input.targetPayrollPctOfRevenue !== undefined &&
      input.targetPayrollPctOfRevenue !== null
    ) {
      const targetRev = money(input.targetRevenueVnd);
      const targetPct = money(input.targetPayrollPctOfRevenue);
      sourceKind = 'target_revenue_pct';
      baseMonthlyCap = targetRev.times(targetPct).div(PERCENT_SCALE);
    }

    // 3. Secondary fallback: explicit monthly cap.
    if (
      sourceKind === null &&
      input.fallbackMonthlyCapVnd !== undefined &&
      input.fallbackMonthlyCapVnd !== null
    ) {
      sourceKind = 'manual_cap';
      baseMonthlyCap = money(input.fallbackMonthlyCapVnd);
    }

    if (sourceKind === null) {
      throw baselineSourceRequired();
    }

    const bufferedMonthlyCap = baseMonthlyCap
      .times(PERCENT_SCALE.plus(growthBufferPct))
      .div(PERCENT_SCALE)
      .toDecimalPlaces(0);
    assertFitsNumeric18_2(bufferedMonthlyCap);
    const baselineMonthlyCapVnd = bufferedMonthlyCap.toFixed(2);
    const targetRevNorm =
      input.targetRevenueVnd !== undefined && input.targetRevenueVnd !== null
        ? normalizeMoney2(input.targetRevenueVnd)
        : null;
    const targetPctNorm =
      input.targetPayrollPctOfRevenue !== undefined && input.targetPayrollPctOfRevenue !== null
        ? normalizePct2(input.targetPayrollPctOfRevenue)
        : null;

    let annualCapVnd = baselineMonthlyCapVnd;
    let annualTargetRevVnd: string | null = targetRevNorm;
    if (input.mode === 'annual_org') {
      const annualCap = bufferedMonthlyCap.times(MONTHS_PER_YEAR).toDecimalPlaces(0);
      assertFitsNumeric18_2(annualCap);
      annualCapVnd = annualCap.toFixed(2);
      if (targetRevNorm !== null) {
        const annualRev = money(targetRevNorm).times(MONTHS_PER_YEAR).toDecimalPlaces(2);
        assertFitsNumeric18_2(annualRev);
        annualTargetRevVnd = annualRev.toFixed(2);
      }
    }

    const targetPeriods: Array<{ periodMonth: string | null; capVnd: string; targetRevVnd: string | null }> =
      input.mode === 'annual_org'
        ? [
            {
              periodMonth: null,
              capVnd: annualCapVnd,
              targetRevVnd: annualTargetRevVnd,
            },
          ]
        : Array.from({ length: 12 }, (_, idx) => ({
            periodMonth: `${input.fiscalYear}-${String(idx + 1).padStart(2, '0')}`,
            capVnd: baselineMonthlyCapVnd,
            targetRevVnd: targetRevNorm,
          }));

    const existingRows = (await ctx.trx
      .selectFrom('ludy_hr.payroll_budget_plan')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('fiscal_year', '=', input.fiscalYear)
      .where('scope_type', '=', 'org')
      .where('status', '=', 'active')
      .forUpdate()
      .execute()) as RawBudgetPlanRow[];

    const existingByPeriod = new Map<string, RawBudgetPlanRow>();
    for (const row of existingRows) {
      existingByPeriod.set(row.period_month ?? '__annual__', row);
    }

    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const resultRows: RawBudgetPlanRow[] = [];

    try {
      for (const slot of targetPeriods) {
        const key = slot.periodMonth ?? '__annual__';
        const existing = existingByPeriod.get(key);
        if (existing) {
          if (!overwriteExisting) {
            skippedCount += 1;
            resultRows.push(existing);
            continue;
          }
          const updated = (await ctx.trx
            .updateTable('ludy_hr.payroll_budget_plan')
            .set({
              payroll_cap_vnd: slot.capVnd,
              target_revenue_vnd: slot.targetRevVnd,
              target_payroll_pct_of_revenue: targetPctNorm,
              employer_burden_included: employerBurdenIncluded,
              note,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.id)
            .returningAll()
            .executeTakeFirstOrThrow()) as RawBudgetPlanRow;
          updatedCount += 1;
          resultRows.push(updated);
        } else {
          const inserted = (await ctx.trx
            .insertInto('ludy_hr.payroll_budget_plan')
            .values({
              org_id: ctx.orgId,
              legal_entity_id: legalEntityId,
              fiscal_year: input.fiscalYear,
              period_month: slot.periodMonth,
              scope_type: 'org',
              department_id: null,
              work_location_id: null,
              payroll_cap_vnd: slot.capVnd,
              target_revenue_vnd: slot.targetRevVnd,
              target_payroll_pct_of_revenue: targetPctNorm,
              employer_burden_included: employerBurdenIncluded,
              status: 'active',
              note,
              created_by: callerUserId,
            })
            .returningAll()
            .executeTakeFirstOrThrow()) as RawBudgetPlanRow;
          createdCount += 1;
          resultRows.push(inserted);
        }
      }
    } catch (err) {
      if (isPgUniqueViolation(err)) throw planDuplicate();
      throw err;
    }

    // Never log raw VND amounts in WORM audit_event.
    ctx.audit({
      action: 'seed_baseline',
      legalEntityId,
      fiscalYear: input.fiscalYear,
      mode: input.mode,
      sourceKind,
      sourcePayrollRunMonth,
      employerBurdenIncluded,
      createdCount,
      updatedCount,
      skippedCount,
    });

    const plans = await hydrateBudgetPlans(ctx.trx, ctx.orgId, resultRows);
    return {
      legalEntityId,
      fiscalYear: input.fiscalYear,
      sourceKind,
      sourcePayrollRunMonth,
      baselineMonthlyCapVnd,
      createdCount,
      updatedCount,
      skippedCount,
      plans,
    };
  },
});

// ============================================================================
// Headcount budget line queries & commands (owner / admin, hr.payroll.run)
// ============================================================================
export const headcountLineList = defineQuery({
  name: 'hr.budget.headcount.list',
  input: zHrHeadcountLineList,
  access: MANAGERS,
  permission: 'hr.payroll.run',
  handler: async (ctx, input): Promise<HrHeadcountLineListResult> => {
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);
    const fiscalYear = input.fiscalYear ?? currentVietnamYear();

    let query = ctx.trx
      .selectFrom('ludy_hr.headcount_budget_line')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('fiscal_year', '=', fiscalYear);

    if (!input.includeArchived) {
      query = query.where('status', '=', 'active');
    }
    if (input.scopeType) {
      query = query.where('scope_type', '=', input.scopeType);
    }
    if (input.departmentId) {
      query = query.where('department_id', '=', input.departmentId);
    }
    if (input.workLocationId) {
      query = query.where('work_location_id', '=', input.workLocationId);
    }

    const rows = (await query
      .orderBy('status', 'asc')
      .orderBy('scope_type', 'asc')
      .orderBy(sql`planned_start_month ASC NULLS FIRST`)
      .orderBy('role_title', 'asc')
      .orderBy('id', 'asc')
      .limit(500)
      .execute()) as RawHeadcountLineRow[];

    const lines = await hydrateHeadcountLines(ctx.trx, ctx.orgId, rows);
    const totalApprovedHeadcount = rows
      .filter((r) => r.status === 'active')
      .reduce((acc, r) => acc + r.approved_headcount, 0);

    return { legalEntityId, fiscalYear, lines, totalApprovedHeadcount };
  },
});

export const headcountLineUpsert = defineCommand({
  name: 'hr.budget.headcount.upsert',
  input: zHrHeadcountLineUpsert,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'headcount_budget_line', [
      'id',
      'legal_entity_id',
      'fiscal_year',
      'scope_type',
      'department_id',
      'work_location_id',
      'role_title',
      'approved_headcount',
      'planned_monthly_gross_vnd',
      'planned_start_month',
      'status',
      'note',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrHeadcountLineActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const departmentId = input.departmentId ?? null;
    const workLocationId = input.workLocationId ?? null;
    const plannedStartMonth = input.plannedStartMonth ?? null;
    const roleTitle = input.roleTitle.trim();
    const note = normalizeNote(input.note);

    assertScopeInputs(input.scopeType, departmentId, workLocationId);
    assertMonthInFiscalYear(input.fiscalYear, plannedStartMonth, 'Tháng dự kiến tuyển');

    let existingById: RawHeadcountLineRow | undefined;
    let legalEntityId: string;
    if (input.id) {
      existingById = (await ctx.trx
        .selectFrom('ludy_hr.headcount_budget_line')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .forUpdate()
        .executeTakeFirst()) as RawHeadcountLineRow | undefined;
      if (!existingById) throw headcountLineNotFound();
      legalEntityId = existingById.legal_entity_id;
      if (input.legalEntityId && input.legalEntityId !== legalEntityId) {
        throw scopeInvalid('Không thể đổi pháp nhân của dòng định biên nhân sự đã tạo');
      }
      await assertLegalEntityAllowed(ctx, legalEntityId);
    } else {
      legalEntityId = await resolveEntity(ctx, input.legalEntityId);
      await assertLegalEntityAllowed(ctx, legalEntityId);
    }

    if (departmentId !== null) {
      await assertActiveDepartment(ctx.trx, ctx.orgId, legalEntityId, departmentId);
    }
    if (workLocationId !== null) {
      await assertActiveWorkLocation(ctx.trx, ctx.orgId, legalEntityId, workLocationId);
    }

    const plannedGrossVnd =
      input.plannedMonthlyGrossVnd !== undefined && input.plannedMonthlyGrossVnd !== null
        ? normalizeMoney2(input.plannedMonthlyGrossVnd)
        : null;

    try {
      let saved: RawHeadcountLineRow;
      let action: 'created' | 'updated';

      if (existingById) {
        saved = (await ctx.trx
          .updateTable('ludy_hr.headcount_budget_line')
          .set({
            fiscal_year: input.fiscalYear,
            scope_type: input.scopeType,
            department_id: departmentId,
            work_location_id: workLocationId,
            role_title: roleTitle,
            approved_headcount: input.approvedHeadcount,
            planned_monthly_gross_vnd: plannedGrossVnd,
            planned_start_month: plannedStartMonth,
            status: 'active',
            note,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existingById.id)
          .returningAll()
          .executeTakeFirstOrThrow()) as RawHeadcountLineRow;
        action = 'updated';
      } else {
        let matchQuery = ctx.trx
          .selectFrom('ludy_hr.headcount_budget_line')
          .selectAll()
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('fiscal_year', '=', input.fiscalYear)
          .where('scope_type', '=', input.scopeType)
          .where('status', '=', 'active')
          .where(sql<boolean>`pg_catalog.lower(pg_catalog.btrim(role_title)) = pg_catalog.lower(${roleTitle})`);
        matchQuery =
          departmentId === null
            ? matchQuery.where('department_id', 'is', null)
            : matchQuery.where('department_id', '=', departmentId);
        matchQuery =
          workLocationId === null
            ? matchQuery.where('work_location_id', 'is', null)
            : matchQuery.where('work_location_id', '=', workLocationId);
        matchQuery =
          plannedStartMonth === null
            ? matchQuery.where('planned_start_month', 'is', null)
            : matchQuery.where('planned_start_month', '=', plannedStartMonth);

        const existingScope = (await matchQuery.forUpdate().executeTakeFirst()) as
          | RawHeadcountLineRow
          | undefined;

        if (existingScope) {
          saved = (await ctx.trx
            .updateTable('ludy_hr.headcount_budget_line')
            .set({
              role_title: roleTitle,
              approved_headcount: input.approvedHeadcount,
              planned_monthly_gross_vnd: plannedGrossVnd,
              note,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existingScope.id)
            .returningAll()
            .executeTakeFirstOrThrow()) as RawHeadcountLineRow;
          action = 'updated';
        } else {
          saved = (await ctx.trx
            .insertInto('ludy_hr.headcount_budget_line')
            .values({
              org_id: ctx.orgId,
              legal_entity_id: legalEntityId,
              fiscal_year: input.fiscalYear,
              scope_type: input.scopeType,
              department_id: departmentId,
              work_location_id: workLocationId,
              role_title: roleTitle,
              approved_headcount: input.approvedHeadcount,
              planned_monthly_gross_vnd: plannedGrossVnd,
              planned_start_month: plannedStartMonth,
              status: 'active',
              note,
              created_by: callerUserId,
            })
            .returningAll()
            .executeTakeFirstOrThrow()) as RawHeadcountLineRow;
          action = 'created';
        }
      }

      // Never log raw VND amounts in WORM audit_event.
      ctx.audit({
        action,
        lineId: saved.id,
        legalEntityId: saved.legal_entity_id,
        fiscalYear: saved.fiscal_year,
        scopeType: saved.scope_type,
        approvedHeadcount: saved.approved_headcount,
        plannedStartMonth: saved.planned_start_month,
        hasDepartmentScope: saved.department_id !== null,
        hasWorkLocationScope: saved.work_location_id !== null,
        hasPlannedGross: saved.planned_monthly_gross_vnd !== null,
      });

      const [line] = await hydrateHeadcountLines(ctx.trx, ctx.orgId, [saved]);
      return { line: line! };
    } catch (err) {
      if (isPgUniqueViolation(err)) throw headcountLineDuplicate();
      throw err;
    }
  },
});

export const headcountLineArchive = defineCommand({
  name: 'hr.budget.headcount.archive',
  input: zHrHeadcountLineRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'headcount_budget_line', ['status', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrHeadcountLineActionResult> => {
    const existing = (await ctx.trx
      .selectFrom('ludy_hr.headcount_budget_line')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as RawHeadcountLineRow | undefined;
    if (!existing) throw headcountLineNotFound();
    await assertLegalEntityAllowed(ctx, existing.legal_entity_id);

    const updated =
      existing.status === 'archived'
        ? existing
        : ((await ctx.trx
            .updateTable('ludy_hr.headcount_budget_line')
            .set({ status: 'archived', updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.id)
            .returningAll()
            .executeTakeFirstOrThrow()) as RawHeadcountLineRow);

    ctx.audit({
      action: 'archived',
      lineId: updated.id,
      legalEntityId: updated.legal_entity_id,
      fiscalYear: updated.fiscal_year,
      scopeType: updated.scope_type,
    });

    const [line] = await hydrateHeadcountLines(ctx.trx, ctx.orgId, [updated]);
    return { line: line! };
  },
});

// ============================================================================
// Strictly salary-isolated manager headcount slot query
// Uses ludy_hr.manager_headcount_budget_slots(uuid, integer) SECURITY DEFINER RPC.
// ZERO VND / salary columns are ever selected or returned.
// ============================================================================
export const headcountManagerSlots = defineQuery({
  name: 'hr.budget.headcount.slots',
  input: zHrHeadcountSlotList,
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<HrHeadcountSlotListResult> => {
    const role = requireStage6bRole(ctx.role);
    const callerUserId = userOf(ctx.actor);
    const fiscalYear = input.fiscalYear ?? currentVietnamYear();
    const isAdmin = role === 'owner' || role === 'admin';

    let legalEntityId: string;
    if (isAdmin) {
      legalEntityId = await resolveEntity(ctx, input.legalEntityId);
      await assertLegalEntityAllowed(ctx, legalEntityId);
    } else {
      const [managedDepts, managedLocs] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.department')
          .select(['id', 'legal_entity_id'])
          .where('org_id', '=', ctx.orgId)
          .where('manager_user_id', '=', callerUserId)
          .where('archived_at', 'is', null)
          .orderBy('legal_entity_id', 'asc')
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.work_location')
          .select(['id', 'legal_entity_id'])
          .where('org_id', '=', ctx.orgId)
          .where('manager_user_id', '=', callerUserId)
          .where('archived_at', 'is', null)
          .orderBy('legal_entity_id', 'asc')
          .execute(),
      ]);

      const managedEntityIds = new Set<string>([
        ...managedDepts.map((d) => d.legal_entity_id),
        ...managedLocs.map((l) => l.legal_entity_id),
      ]);

      if (managedEntityIds.size === 0) {
        throw slotsForbidden();
      }

      if (input.legalEntityId) {
        await assertLegalEntityAllowed(ctx, input.legalEntityId);
        if (!managedEntityIds.has(input.legalEntityId)) {
          throw slotsForbidden();
        }
        legalEntityId = input.legalEntityId;
      } else {
        legalEntityId = [...managedEntityIds].sort()[0]!;
        await assertLegalEntityAllowed(ctx, legalEntityId);
      }
    }

    const res = await sql<RawManagerSlotRow>`
      SELECT
        id,
        legal_entity_id,
        fiscal_year,
        scope_type,
        department_id,
        work_location_id,
        role_title,
        approved_headcount,
        planned_start_month,
        status,
        active_headcount,
        open_job_opening_count
      FROM ludy_hr.manager_headcount_budget_slots(${legalEntityId}::uuid, ${fiscalYear}::integer)
    `.execute(ctx.trx);

    const rows = res.rows;
    const deptIds = [
      ...new Set(rows.map((r) => r.department_id).filter((id): id is string => id !== null)),
    ];
    const locIds = [
      ...new Set(rows.map((r) => r.work_location_id).filter((id): id is string => id !== null)),
    ];
    const [deptNames, locNames] = await Promise.all([
      loadDepartmentNameMap(ctx.trx, ctx.orgId, deptIds),
      loadWorkLocationNameMap(ctx.trx, ctx.orgId, locIds),
    ]);

    const scopeApprovedTotals = new Map<string, number>();
    for (const r of rows) {
      const scopeKey = `${r.scope_type}:${r.department_id ?? ''}:${r.work_location_id ?? ''}`;
      scopeApprovedTotals.set(
        scopeKey,
        (scopeApprovedTotals.get(scopeKey) ?? 0) + Number(r.approved_headcount),
      );
    }

    const slots: HrHeadcountSlotView[] = rows.map((r) => {
      const approved = Number(r.approved_headcount);
      const active = Number(r.active_headcount);
      const openJobs = Number(r.open_job_opening_count);
      const scopeKey = `${r.scope_type}:${r.department_id ?? ''}:${r.work_location_id ?? ''}`;
      const scopeApproved = scopeApprovedTotals.get(scopeKey) ?? approved;
      return {
        id: r.id,
        legalEntityId: r.legal_entity_id,
        fiscalYear: Number(r.fiscal_year),
        scopeType: r.scope_type,
        departmentId: r.department_id,
        departmentName: r.department_id ? (deptNames.get(r.department_id)?.name ?? null) : null,
        workLocationId: r.work_location_id,
        workLocationName: r.work_location_id ? (locNames.get(r.work_location_id) ?? null) : null,
        roleTitle: r.role_title,
        approvedHeadcount: approved,
        activeHeadcount: active,
        openJobOpeningCount: openJobs,
        remainingSlots: scopeApproved - active - openJobs,
        plannedStartMonth: r.planned_start_month,
        status: r.status,
      };
    });

    const totalApprovedHeadcount = slots.reduce((acc, s) => acc + s.approvedHeadcount, 0);

    return {
      legalEntityId,
      fiscalYear,
      scopeRole: isAdmin ? 'admin' : 'manager',
      slots,
      totalApprovedHeadcount,
    };
  },
});

export const hrPayrollBudgetCommands = [
  budgetPlanUpsert,
  budgetPlanArchive,
  budgetPlanSeedBaseline,
  headcountLineUpsert,
  headcountLineArchive,
];

export const hrPayrollBudgetQueries = [
  budgetPlanList,
  headcountLineList,
  headcountManagerSlots,
];
