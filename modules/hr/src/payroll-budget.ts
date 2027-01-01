// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39D S39D-1 (#11135, docs/plan/payroll.md section 41):
// Payroll budget plans (annual/monthly caps across org, department, and work_location scopes),
// 1-click baseline seeding (from latest locked payroll run or target revenue % for 1-person OPCs),
// approved headcount budget lines, and strictly salary-isolated manager headcount slot queries.
import { sql } from 'kysely';
import {
  HR_DEFAULT_WORKING_DAYS,
  HR_ERASED_NAME,
  tableWrite,
  vietnamToday,
  zHrBudgetAdvisoryCheck,
  zHrBudgetAiStatusAsk,
  zHrBudgetBriefAsk,
  zHrBudgetBriefAuditInput,
  zHrBudgetForecastGet,
  zHrBudgetPlanList,
  zHrBudgetPlanRef,
  zHrBudgetPlanSeedBaseline,
  zHrBudgetPlanUpsert,
  zHrBudgetSimulateHire,
  zHrHeadcountLineList,
  zHrHeadcountLineRef,
  zHrHeadcountLineUpsert,
  zHrHeadcountSlotList,
  type FinanceOverview,
  type HrBudgetAdvisoryCheckResult,
  type HrBudgetAdvisoryReasonValue,
  type HrBudgetAdvisoryStatusValue,
  type HrBudgetAiStatusResult,
  type HrBudgetBaselineSourceValue,
  type HrBudgetCashCliffMarker,
  type HrBudgetCashReserveSourceValue,
  type HrBudgetCliffReasonValue,
  type HrBudgetDeterministicCheck,
  type HrBudgetForecastMonth,
  type HrBudgetForecastResult,
  type HrBudgetPipelineItem,
  type HrBudgetPlanActionResult,
  type HrBudgetPlanListResult,
  type HrBudgetPlanSeedBaselineResult,
  type HrBudgetPlanView,
  type HrBudgetRevenueBridge,
  type HrBudgetRevenueSourceValue,
  type HrBudgetScopeTypeValue,
  type HrBudgetScopeVariance,
  type HrBudgetSimulateHireResult,
  type HrBudgetStatusValue,
  type HrBudgetVarianceStatusValue,
  type HrHeadcountLineActionResult,
  type HrHeadcountLineListResult,
  type HrHeadcountLineView,
  type HrHeadcountSlotListResult,
  type HrHeadcountSlotView,
} from '@ludy/kernel-contract';
import {
  PayrollRefusedError,
  calculateBudgetVariance,
  calculateEmployerStatutoryBurden,
  calculatePayrollRevenueRatio,
  formatPayrollAmount,
  money,
  payrollCurrencyMinorUnits,
  projectPayrollCashOutflow,
  roundPayrollAmount,
  simulateHireImpact,
  vietnamPublicHolidays,
  type BudgetForecastActiveEmployee,
  type BudgetForecastCommittedOffer,
  type BudgetForecastPlannedHire,
  type Region,
  type ScheduledRaiseEvent,
} from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  resolveEntity,
  userOf,
} from './employees.ts';
import { STAFF_ROLES } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isProbationReviewStillActive } from './contract-renewal.ts';
import { isoDate } from './payroll-dates.ts';
import { computeSuggestedProbationEndOn } from './recruiting-handover.ts';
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

const budgetRuleUnavailable = () =>
  new DomainError(
    'HR_BUDGET_RULE_UNAVAILABLE',
    422,
    'Chưa có bộ quy tắc lương và bảo hiểm áp dụng cho kỳ đã chọn (hỗ trợ từ tháng 2026-01)',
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
    const tenantLocale = await readBudgetTenantLocale(ctx.trx, ctx.orgId);
    return {
      legalEntityId,
      fiscalYear,
      currency: tenantLocale.baseCurrency,
      localizationPack: tenantLocale.localizationPack,
      plans,
    };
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

      // Stage 39D S39D-2 (#11136): emit strictly content-free Stage 37 alert when saved active plan is already over cap.
      await maybeEmitPayrollBudgetOverrunAlert(ctx, saved);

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
    const tenantLocale = await readBudgetTenantLocale(ctx.trx, ctx.orgId);
    const isGlobal = tenantLocale.localizationPack === 'global';
    const minorUnits = payrollCurrencyMinorUnits(tenantLocale.baseCurrency);
    const employerBurdenIncluded = input.employerBurdenIncluded ?? !isGlobal;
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
      .where('currency', '=', tenantLocale.baseCurrency)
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
        .where('currency', '=', tenantLocale.baseCurrency)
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

    const bufferedMonthlyCap = roundPayrollAmount(
      baseMonthlyCap.times(PERCENT_SCALE.plus(growthBufferPct)).div(PERCENT_SCALE),
      minorUnits,
    );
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
      const annualCap = roundPayrollAmount(bufferedMonthlyCap.times(MONTHS_PER_YEAR), minorUnits);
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
      currency: tenantLocale.baseCurrency,
      localizationPack: tenantLocale.localizationPack,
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

      // Stage 39D S39D-2 (#11136): emit strictly content-free Stage 37 alert when headcount slots are exceeded.
      await maybeEmitHiringBudgetAlert(ctx, saved);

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

// ============================================================================
// Stage 39D S39D-2 (#11136): 3/6/12M Payroll Cash-Outflow Engine, Read-Only
// Finance Revenue Bridge, "+1 Hire" Simulator, Non-Blocking Advisory Checks,
// Ly Brief Source / AI Status / Audit, Stage 37 Notifications & Vy Watches.
// Strictly ZERO direct cross-module SQL reads; Finance data is queried via Runtime only.
// ============================================================================

const NEAR_CAP_THRESHOLD_PCT = money('90');
const RATIO_SPIKE_THRESHOLD_PP = money('5');
const CASH_CLIFF_SPIKE_PCT = money('10');
const CASH_CLIFF_MIN_ZERO_BASE_VND = money('5000000');
const DEFAULT_PER_DAY_WORKDAYS = money('22');
const SIGNAL_PARTIAL_VIEW_CODE = 'SIGNAL_PARTIAL_VIEW';
const VALID_REGIONS = new Set<string>(['I', 'II', 'III', 'IV']);

const BUDGET_BRIEF_SCHEMA_KEYWORDS = new Set<string>([
  'org',
  'department',
  'work_location',
  'summary',
  'within_budget',
  'near_cap',
  'over_budget',
  'no_budget',
  'finance_ledger',
  'manual_target',
  'unavailable',
  'tet_payout',
  'committed_offers',
  'scheduled_raises',
  'status',
  'month',
  'count',
  'reasons',
]);

function currentVietnamMonth(): string {
  return vietnamToday().slice(0, 7);
}

function addMonthsYm(ym: string, offset: number): string {
  const [yStr, mStr] = ym.split('-');
  const d = new Date(Date.UTC(Number(yStr), Number(mStr) - 1 + offset, 1));
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthStartDate(ym: string): string {
  return `${ym}-01`;
}

function monthEndDate(ym: string): string {
  const [yStr, mStr] = ym.split('-');
  const lastDay = new Date(Date.UTC(Number(yStr), Number(mStr), 0)).getUTCDate();
  return `${ym}-${String(lastDay).padStart(2, '0')}`;
}

function nextIsoDay(dateIso: string): string {
  const [yStr, mStr, dStr] = dateIso.split('-');
  const d = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + 1));
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function prevIsoDay(dateIso: string): string {
  const [yStr, mStr, dStr] = dateIso.split('-');
  const d = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) - 1));
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

const DEFAULT_SCHEDULED_HOURS_PER_DAY = money('8');

interface PayBasisTerms {
  pay_basis: string;
  base_wage: string;
  hourly_rate: string | null;
  piece_rate: string | null;
  scheduled_hours_per_day: string | null;
}

function monthlyWageFromTerms(
  terms: PayBasisTerms,
  overrideRate?: string | null,
  latestLockedPieceBasePay?: string | null,
  lockedPieceRate?: string | null,
  minorUnits = 0,
): ReturnType<typeof money> {
  if (terms.pay_basis === 'hourly') {
    const hourly = money(overrideRate ?? terms.hourly_rate ?? '0');
    const hoursPerDay = terms.scheduled_hours_per_day
      ? money(terms.scheduled_hours_per_day)
      : DEFAULT_SCHEDULED_HOURS_PER_DAY;
    return roundBudgetAmount(hourly.times(hoursPerDay).times(DEFAULT_PER_DAY_WORKDAYS), minorUnits);
  }
  if (terms.pay_basis === 'piece_rate') {
    const lockedBase =
      latestLockedPieceBasePay !== undefined && latestLockedPieceBasePay !== null
        ? roundBudgetAmount(money(latestLockedPieceBasePay), minorUnits)
        : ZERO;
    if (lockedBase.greaterThan(ZERO)) {
      const targetRate = overrideRate ?? terms.piece_rate;
      const denomRate = lockedPieceRate ?? terms.piece_rate;
      if (
        targetRate !== null &&
        denomRate !== null &&
        money(denomRate).greaterThan(ZERO)
      ) {
        return roundBudgetAmount(lockedBase.times(money(targetRate)).div(money(denomRate)), minorUnits);
      }
      return lockedBase;
    }
    return roundBudgetAmount(money(terms.base_wage), minorUnits);
  }
  return roundBudgetAmount(money(overrideRate ?? terms.base_wage), minorUnits);
}

function monthlyProbationWageFromTerms(
  terms: PayBasisTerms,
  probationWage: string,
  latestLockedPieceBasePay?: string | null,
  lockedPieceRate?: string | null,
  minorUnits = 0,
): ReturnType<typeof money> {
  if (terms.pay_basis === 'hourly') {
    return monthlyWageFromTerms(terms, probationWage, undefined, undefined, minorUnits);
  }
  if (terms.pay_basis === 'piece_rate') {
    return monthlyWageFromTerms(terms, probationWage, latestLockedPieceBasePay, lockedPieceRate, minorUnits);
  }
  return roundBudgetAmount(money(probationWage), minorUnits);
}

function extractLockedPieceBasePay(
  row: { gross: string | null; breakdown: unknown; inputs: unknown },
  pieceRate: string | null,
  minorUnits = 0,
): string | null {
  if (row.breakdown && typeof row.breakdown === 'object') {
    const pay = (row.breakdown as { pay?: unknown }).pay;
    if (pay && typeof pay === 'object') {
      const baseWage = (pay as { baseWage?: unknown }).baseWage;
      if (typeof baseWage === 'string' && /^\d+(\.\d+)?$/.test(baseWage.trim())) {
        return baseWage.trim();
      }
    }
  }
  if (row.inputs && typeof row.inputs === 'object' && pieceRate !== null) {
    const pieceCount = (row.inputs as { pieceCount?: unknown }).pieceCount;
    if (typeof pieceCount === 'string' && /^\d+(\.\d+)?$/.test(pieceCount.trim())) {
      return fmtBudgetAmount(money(pieceCount.trim()).times(money(pieceRate)), minorUnits);
    }
  }
  return row.gross;
}

const GENERIC_SCOPE_WORDS = new Set<string>([
  'nhân sự',
  'nhan su',
  'tài chính',
  'tai chinh',
  'kế toán',
  'ke toan',
  'kinh doanh',
  'bán hàng',
  'ban hang',
  'vận hành',
  'van hanh',
  'hành chính',
  'hanh chinh',
  'quỹ lương',
  'quy luong',
  'tuyển dụng',
  'tuyen dung',
  'công ty',
  'cong ty',
  'phòng ban',
  'phong ban',
  'chi nhánh',
  'chi nhanh',
  'hr',
  'finance',
  'payroll',
  'budget',
  'sales',
  'operations',
  'admin',
  'marketing',
  'engineering',
  'product',
  'support',
]);

function isSafeScopeForbiddenTerm(raw: string): boolean {
  if (!isSafeBudgetForbiddenTerm(raw)) return false;
  return !GENERIC_SCOPE_WORDS.has(raw.trim().toLowerCase());
}

function deriveDefaultTetPayoutMonths(
  horizonMonthKeys: readonly string[],
  touchedFiscalYears: readonly number[],
): string[] {
  const horizonSet = new Set(horizonMonthKeys);
  const maxFy = touchedFiscalYears.length > 0 ? Math.max(...touchedFiscalYears) : 0;
  const candidateYears =
    maxFy > 0 ? [...new Set([...touchedFiscalYears, maxFy + 1])] : [...touchedFiscalYears];
  const payoutMonths = new Set<string>();
  for (const fy of candidateYears) {
    const tetHoliday = vietnamPublicHolidays(fy).find((h) => h.name === 'Tết Nguyên đán');
    if (!tetHoliday) continue;
    const tetMonth = tetHoliday.date.slice(0, 7);
    const tetDay = Number(tetHoliday.date.slice(8, 10));
    const payoutMonth = tetDay < 10 ? addMonthsYm(tetMonth, -1) : tetMonth;
    if (horizonSet.has(payoutMonth)) {
      payoutMonths.add(payoutMonth);
    }
  }
  return [...payoutMonths].sort();
}

function normalizeRegion(raw: string | null | undefined): Region {
  if (raw && VALID_REGIONS.has(raw)) return raw as Region;
  return 'I';
}

function dongStr(val: ReturnType<typeof money>): string {
  return val.toDecimalPlaces(0).toFixed(0);
}

function fmtBudgetAmount(val: ReturnType<typeof money>, minorUnits: number): string {
  if (minorUnits === 0) return dongStr(val);
  return formatPayrollAmount(val, minorUnits);
}

function roundBudgetAmount(val: ReturnType<typeof money>, minorUnits: number): ReturnType<typeof money> {
  return minorUnits === 0 ? val.toDecimalPlaces(0) : roundPayrollAmount(val, minorUnits);
}

async function readBudgetTenantLocale(
  trx: Trx,
  orgId: string,
): Promise<{ baseCurrency: string; localizationPack: 'vn' | 'global' }> {
  const row = await trx
    .selectFrom('ludy_kernel.tenant')
    .select(['base_currency', 'localization_pack'])
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  return {
    baseCurrency: row?.base_currency ?? 'VND',
    localizationPack: row?.localization_pack === 'global' ? 'global' : 'vn',
  };
}

function isSafeBudgetForbiddenTerm(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed === HR_ERASED_NAME) return false;
  if (/^[DB]\d{1,4}$/iu.test(trimmed) || /^\d+$/u.test(trimmed)) return false;
  if (BUDGET_BRIEF_SCHEMA_KEYWORDS.has(trimmed.toLowerCase())) return false;
  return true;
}

const OFFER_STATUS_PRIORITY: Record<string, number> = {
  accepted: 3,
  approved: 2,
  sent: 1,
};

function selectNonOverlappingOrgHeadcountLines(
  lines: readonly RawHeadcountLineRow[],
  fiscalYear: number,
): RawHeadcountLineRow[] {
  const fyLines = lines.filter((hc) => hc.fiscal_year === fiscalYear);
  const orgLines = fyLines.filter((hc) => hc.scope_type === 'org');
  if (orgLines.length > 0) return orgLines;
  const deptLines = fyLines.filter((hc) => hc.scope_type === 'department');
  if (deptLines.length > 0) return deptLines;
  return fyLines.filter((hc) => hc.scope_type === 'work_location');
}

function selectNonOverlappingOrgCostHeadcountLines(
  lines: readonly RawHeadcountLineRow[],
  fiscalYear: number,
): RawHeadcountLineRow[] {
  const fyLines = lines.filter((hc) => hc.fiscal_year === fiscalYear);
  const orgLines = fyLines.filter((hc) => hc.scope_type === 'org');
  if (orgLines.some((hc) => hc.planned_monthly_gross_vnd !== null)) return orgLines;
  const deptLines = fyLines.filter((hc) => hc.scope_type === 'department');
  if (deptLines.some((hc) => hc.planned_monthly_gross_vnd !== null)) return deptLines;
  const locLines = fyLines.filter((hc) => hc.scope_type === 'work_location');
  if (locLines.some((hc) => hc.planned_monthly_gross_vnd !== null)) return locLines;
  return selectNonOverlappingOrgHeadcountLines(lines, fiscalYear);
}

async function countOpenJobOpeningsForWorkLocation(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  workLocationId: string,
): Promise<number> {
  const { rows } = await sql<{ total: number }>`
    SELECT pg_catalog.count(*)::integer AS total
    FROM ludy_hr.job_opening jo
    WHERE jo.org_id = ${orgId}::uuid
      AND jo.legal_entity_id = ${legalEntityId}::uuid
      AND jo.status = 'open'
      AND jo.work_location IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_hr.work_location wl
        WHERE wl.org_id = ${orgId}::uuid
          AND wl.legal_entity_id = ${legalEntityId}::uuid
          AND wl.id = ${workLocationId}::uuid
          AND (
            pg_catalog.lower(pg_catalog.btrim(jo.work_location)) = pg_catalog.lower(pg_catalog.btrim(wl.name))
            OR pg_catalog.lower(pg_catalog.btrim(jo.work_location)) = pg_catalog.lower(pg_catalog.btrim(wl.code))
          )
      )
  `.execute(trx);
  return Number(rows[0]?.total ?? 0);
}

async function safeFinanceCrossQuery<T>(
  ctx: Pick<QueryContext, 'query'>,
  name: string,
  input: Record<string, unknown>,
): Promise<{ ok: true; value: T } | { ok: false; reason: 'off' | 'denied' }> {
  try {
    const res = await ctx.query<T>(name, input);
    if (res.status === 'ok') {
      return { ok: true, value: res.value };
    }
    return { ok: false, reason: 'off' };
  } catch (error) {
    if (error instanceof DomainError) {
      if (
        error.code === 'MODULE_OFF' ||
        error.code === 'QUERY_NOT_FOUND' ||
        error.code === 'UNKNOWN_QUERY'
      ) {
        return { ok: false, reason: 'off' };
      }
      if (error.code === SIGNAL_PARTIAL_VIEW_CODE || error.code === 'FORBIDDEN') {
        return { ok: false, reason: 'denied' };
      }
    }
    throw error;
  }
}

interface ResolvedFinanceData {
  financeAppEnabled: boolean;
  cashBalanceVnd: string | null;
  monthlyRevenueByMonth: Map<string, string>;
  ytdLedgerRevenueVnd: string | null;
}

type ForecastSnapshotCtx = Pick<
  QueryContext,
  'trx' | 'orgId' | 'actor' | 'role' | 'query' | 'reviserOf' | 'agent'
>;

async function loadReadOnlyFinanceBridge(
  ctx: ForecastSnapshotCtx,
  legalEntityId: string,
  startMonth: string,
  fiscalYear: number,
): Promise<ResolvedFinanceData> {
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['status', 'apps_off', 'base_currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();

  if (
    !tenant ||
    tenant.status !== 'active' ||
    tenant.apps_off.includes('finance') ||
    (tenant.localization_pack !== 'global' && tenant.base_currency !== 'VND')
  ) {
    return {
      financeAppEnabled: false,
      cashBalanceVnd: null,
      monthlyRevenueByMonth: new Map(),
      ytdLedgerRevenueVnd: null,
    };
  }

  const minorUnits = payrollCurrencyMinorUnits(tenant.base_currency);
  const fmt = (val: ReturnType<typeof money>) => fmtBudgetAmount(val, minorUnits);

  const startMonthNum = Number(startMonth.slice(5, 7));
  const needsFirstHalfOverview = startMonthNum > 6;
  const [overviewRes, firstHalfOverviewRes] = await Promise.all([
    safeFinanceCrossQuery<FinanceOverview>(ctx, 'finance.overview', {
      range: 'this_month',
      asOf: monthEndDate(startMonth),
      legalEntityId,
    }),
    needsFirstHalfOverview
      ? safeFinanceCrossQuery<FinanceOverview>(ctx, 'finance.overview', {
          range: 'this_month',
          asOf: `${String(fiscalYear).padStart(4, '0')}-06-30`,
          legalEntityId,
        })
      : Promise.resolve<{ ok: false; reason: 'off' }>({ ok: false, reason: 'off' }),
  ]);

  if (!overviewRes.ok) {
    return {
      financeAppEnabled: false,
      cashBalanceVnd: null,
      monthlyRevenueByMonth: new Map(),
      ytdLedgerRevenueVnd: null,
    };
  }

  const overview = overviewRes.value;
  const monthlyRevenueByMonth = new Map<string, string>();
  const allOverviewMonths = [
    ...(firstHalfOverviewRes.ok ? firstHalfOverviewRes.value.months : []),
    ...overview.months,
  ];
  for (const m of allOverviewMonths) {
    const rev = roundBudgetAmount(money(m.revenue), minorUnits);
    // Keep negative net revenue months (sales returns/deductions) so ytdLedgerRevenueVnd sums accurately;
    // ratio calculations separately require a strictly positive revenue denominator.
    if (!rev.isZero()) {
      monthlyRevenueByMonth.set(m.month, fmt(rev));
    }
  }

  // True YTD B02 revenue: sum monthly B02 revenue strictly from ${fiscalYear}-01 through startMonth.
  // Preserve zero and negative YTD sums whenever at least one YTD ledger month has revenue/return activity
  // so callers do not silently fall back to current-month revenue; ratio calculations separately require > 0.
  const ytdStartYm = `${String(fiscalYear).padStart(4, '0')}-01`;
  let ytdSum = ZERO;
  let hasYtdLedgerEntry = false;
  for (const [ym, revStr] of monthlyRevenueByMonth) {
    if (ym >= ytdStartYm && ym <= startMonth) {
      ytdSum = ytdSum.plus(money(revStr));
      hasYtdLedgerEntry = true;
    }
  }
  const ytdLedgerRevenueVnd = hasYtdLedgerEntry
    ? fmt(ytdSum.isZero() ? ZERO : ytdSum)
    : null;

  const cashBalanceVnd = overview.empty ? null : fmt(money(overview.cash.amount));

  return {
    financeAppEnabled: true,
    cashBalanceVnd,
    monthlyRevenueByMonth,
    ytdLedgerRevenueVnd,
  };
}

interface ScopePlanResolution {
  monthlyCapVnd: string | null;
  monthlyTargetRevenueVnd: string | null;
  annualTargetRevenueVnd: string | null;
  targetPayrollPctOfRevenue: string | null;
  employerBurdenIncluded: boolean;
}

function resolveScopePlanForMonth(
  plans: readonly RawBudgetPlanRow[],
  scopeType: HrBudgetScopeTypeValue,
  scopeId: string | null,
  month: string,
  minorUnits = 0,
): ScopePlanResolution {
  const fy = Number(month.slice(0, 4));
  const matching = plans.filter((p) => {
    if (p.status !== 'active' || p.fiscal_year !== fy || p.scope_type !== scopeType) return false;
    if (scopeType === 'department') return p.department_id === scopeId;
    if (scopeType === 'work_location') return p.work_location_id === scopeId;
    return p.department_id === null && p.work_location_id === null;
  });

  const exactMonth = matching.find((p) => p.period_month === month);
  const annual = matching.find((p) => p.period_month === null);
  const chosen = exactMonth ?? annual;

  if (!chosen) {
    return {
      monthlyCapVnd: null,
      monthlyTargetRevenueVnd: null,
      annualTargetRevenueVnd: null,
      targetPayrollPctOfRevenue: null,
      employerBurdenIncluded: true,
    };
  }

  const fmt = (val: ReturnType<typeof money>) => fmtBudgetAmount(val, minorUnits);
  const monthlyCap =
    exactMonth !== undefined
      ? roundBudgetAmount(money(exactMonth.payroll_cap_vnd), minorUnits)
      : roundBudgetAmount(money(chosen.payroll_cap_vnd).div(MONTHS_PER_YEAR), minorUnits);

  let monthlyTargetRev: string | null = null;
  let annualTargetRev: string | null = null;
  if (exactMonth?.target_revenue_vnd !== null && exactMonth?.target_revenue_vnd !== undefined) {
    const mRev = roundBudgetAmount(money(exactMonth.target_revenue_vnd), minorUnits);
    if (mRev.greaterThan(ZERO)) {
      monthlyTargetRev = fmt(mRev);
      annualTargetRev = fmt(mRev.times(MONTHS_PER_YEAR));
    }
  } else if (annual?.target_revenue_vnd !== null && annual?.target_revenue_vnd !== undefined) {
    const aRev = roundBudgetAmount(money(annual.target_revenue_vnd), minorUnits);
    if (aRev.greaterThan(ZERO)) {
      annualTargetRev = fmt(aRev);
      monthlyTargetRev = fmt(roundBudgetAmount(aRev.div(MONTHS_PER_YEAR), minorUnits));
    }
  }

  const targetPct =
    exactMonth?.target_payroll_pct_of_revenue ?? annual?.target_payroll_pct_of_revenue ?? null;

  return {
    monthlyCapVnd: fmt(monthlyCap),
    monthlyTargetRevenueVnd: monthlyTargetRev,
    annualTargetRevenueVnd: annualTargetRev,
    targetPayrollPctOfRevenue: targetPct !== null ? money(targetPct).toDecimalPlaces(2).toFixed(2) : null,
    employerBurdenIncluded: chosen.employer_burden_included,
  };
}

function buildBudgetDeterministicChecksLocal(input: {
  orgStatus: HrBudgetVarianceStatusValue;
  overBudgetScopeCount: number;
  nearCapScopeCount: number;
  utilizationCommittedPct: string | null;
  revenueBridge: HrBudgetRevenueBridge;
  cashCliffs60d: readonly HrBudgetCashCliffMarker[];
}): HrBudgetDeterministicCheck[] {
  const overCount = Math.max(0, Math.trunc(input.overBudgetScopeCount));
  const nearCount = Math.max(0, Math.trunc(input.nearCapScopeCount));
  const orgWarn = input.orgStatus === 'over_budget' || input.orgStatus === 'near_cap';
  const budgetAlertCount = Math.max(overCount + nearCount, orgWarn ? 1 : 0);

  let overrunVi = 'Quỹ lương thực tế và cam kết đang nằm trong hạn mức ngân sách đã cấu hình.';
  let overrunEn = 'Actual and committed payroll is currently within the configured budget cap.';
  if (input.orgStatus === 'no_budget' && budgetAlertCount === 0) {
    overrunVi =
      'Chưa thiết lập hạn mức quỹ lương cho kỳ này; nên khởi tạo kế hoạch định mức để theo dõi chênh lệch.';
    overrunEn =
      'No payroll budget cap is configured for this period yet; seed a baseline plan to track variance.';
  } else if (overCount > 0 || input.orgStatus === 'over_budget') {
    const scopes = Math.max(overCount, input.orgStatus === 'over_budget' ? 1 : 0);
    const utilVi = input.utilizationCommittedPct !== null ? ` (${input.utilizationCommittedPct}% hạn mức)` : '';
    const utilEn = input.utilizationCommittedPct !== null ? ` (${input.utilizationCommittedPct}% of cap)` : '';
    overrunVi = `Cảnh báo vượt hạn mức quỹ lương ở ${scopes} phạm vi${utilVi}; cần rà soát trước khi chốt lương hoặc mở tuyển mới.`;
    overrunEn = `Payroll budget overrun detected across ${scopes} scope(s)${utilEn}; review before closing payroll or opening new roles.`;
  } else if (budgetAlertCount > 0) {
    const utilVi = input.utilizationCommittedPct !== null ? ` (${input.utilizationCommittedPct}% hạn mức)` : '';
    const utilEn = input.utilizationCommittedPct !== null ? ` (${input.utilizationCommittedPct}% of cap)` : '';
    overrunVi = `Quỹ lương đã tiệm cận ngưỡng cảnh báo từ 90% trở lên ở ${budgetAlertCount} phạm vi${utilVi}; cần cân đối tuyển dụng và tăng lương sắp tới.`;
    overrunEn = `Payroll utilization reached the 90% warning threshold across ${budgetAlertCount} scope(s)${utilEn}; review upcoming hires and raises.`;
  }

  const ratioSpikeFlag =
    input.revenueBridge.exceedsTargetRatio ||
    (input.revenueBridge.ratioSpikePp !== null &&
      money(input.revenueBridge.ratioSpikePp).gte(RATIO_SPIKE_THRESHOLD_PP));

  let ratioVi =
    'Tỷ lệ quỹ lương trên doanh thu nằm trong ngưỡng mục tiêu và ổn định so với bình quân 3 tháng.';
  let ratioEn =
    'Payroll percentage of revenue is within target and stable versus the 3-month baseline.';
  if (
    input.revenueBridge.revenueSource === 'unavailable' ||
    input.revenueBridge.payrollPctOfRevenue === null
  ) {
    ratioVi =
      'Chưa có doanh thu sổ kế toán hoặc doanh thu mục tiêu thủ công để tính tỷ lệ quỹ lương trên doanh thu.';
    ratioEn =
      'No posted Finance revenue or manual target revenue is available yet to compute Payroll % of Revenue.';
  } else if (ratioSpikeFlag) {
    const partsVi: string[] = [];
    const partsEn: string[] = [];
    if (
      input.revenueBridge.exceedsTargetRatio &&
      input.revenueBridge.targetPayrollPctOfRevenue !== null
    ) {
      partsVi.push(
        `đạt ${input.revenueBridge.payrollPctOfRevenue}% vượt mục tiêu ${input.revenueBridge.targetPayrollPctOfRevenue}%`,
      );
      partsEn.push(
        `reached ${input.revenueBridge.payrollPctOfRevenue}% vs ${input.revenueBridge.targetPayrollPctOfRevenue}% target`,
      );
    }
    if (
      input.revenueBridge.ratioSpikePp !== null &&
      money(input.revenueBridge.ratioSpikePp).gte(RATIO_SPIKE_THRESHOLD_PP)
    ) {
      partsVi.push(`tăng ${input.revenueBridge.ratioSpikePp} điểm % so với bình quân 3 tháng`);
      partsEn.push(`rose ${input.revenueBridge.ratioSpikePp} pp vs the 3-month baseline`);
    }
    const detailVi = partsVi.length > 0 ? partsVi.join(' và ') : `${input.revenueBridge.payrollPctOfRevenue}%`;
    const detailEn = partsEn.length > 0 ? partsEn.join(' and ') : `${input.revenueBridge.payrollPctOfRevenue}%`;
    ratioVi = `Cảnh báo tỷ lệ quỹ lương trên doanh thu tăng đột biến (${detailVi}); cần kiểm tra kế hoạch doanh thu và định biên.`;
    ratioEn = `Payroll % of Revenue spike alert (${detailEn}); review revenue outlook and headcount pacing.`;
  }

  const cliffCount = input.cashCliffs60d.length;
  const cliffMonths = input.cashCliffs60d.map((c) => c.month).join(', ');

  return [
    {
      code: 'budget_overrun',
      severity: budgetAlertCount > 0 ? 'warn' : 'info',
      count: budgetAlertCount,
      llmCost: 0,
      summaryVi: overrunVi,
      summaryEn: overrunEn,
    },
    {
      code: 'payroll_revenue_ratio_spike',
      severity: ratioSpikeFlag ? 'warn' : 'info',
      count: ratioSpikeFlag ? 1 : 0,
      llmCost: 0,
      summaryVi: ratioVi,
      summaryEn: ratioEn,
    },
    {
      code: 'cash_cliff_60d',
      severity: cliffCount > 0 ? 'warn' : 'info',
      count: cliffCount,
      llmCost: 0,
      summaryVi:
        cliffCount > 0
          ? `Phát hiện ${cliffCount} mốc tăng đột biến dòng tiền chi lương trong 60 ngày tới (${cliffMonths}) do thưởng Tết tháng 13, offer nhận việc hoặc lịch tăng lương; cần chuẩn bị nguồn tiền.`
          : 'Không phát hiện đỉnh chi tiền mặt đột biến cho quỹ lương trong 60 ngày tới.',
      summaryEn:
        cliffCount > 0
          ? `Detected ${cliffCount} upcoming 60-day payroll cash outflow cliff(s) (${cliffMonths}) driven by 13th-month Tet payout, starting offers, or scheduled raises; plan cash reserves.`
          : 'No 60-day payroll cash outflow cliff is projected.',
    },
  ];
}

export interface BudgetMonth0ContributorRef {
  id: string;
  departmentId: string | null;
  workLocationId: string | null;
}

export interface BudgetMonth0RunLineContributorRef {
  employeeId: string;
  departmentId: string | null;
  workLocationId: string | null;
  hasNonZeroGross: boolean;
  hasNonZeroCost: boolean;
}

export interface ComputedBudgetForecastInternal {
  result: HrBudgetForecastResult;
  legalEntityName: string;
  forbiddenTerms: string[];
  orgMonthlyCashBurnVnd: string;
  scopeEmployerBurdenByKey: Map<string, boolean>;
  resolveWorkLocationIdForLabel: (rawWorkLocation: string | null) => string | null;
  month0NonZeroEmployees: BudgetMonth0ContributorRef[];
  month0NonZeroOffers: BudgetMonth0ContributorRef[];
  month0RunLineContributors: BudgetMonth0RunLineContributorRef[];
  horizonCliffContributorsByMonthKind: Map<string, Set<string>>;
  horizonCliffContributorsByKind: Map<string, Set<string>>;
}

export interface ComputeBudgetForecastOptions {
  legalEntityId?: string | undefined;
  startMonth?: string | undefined;
  horizonMonths?: 3 | 6 | 12 | undefined;
  includeTetAccrual?: boolean | undefined;
  tetPayoutMonth?: string | null | undefined;
  tetBonusMonths?: string | undefined;
  includeUnionFee?: boolean | undefined;
  includePendingOffers?: boolean | undefined;
  includePlannedHeadcount?: boolean | undefined;
  skipFinanceBridge?: boolean | undefined;
}

export async function computeBudgetForecastSnapshot(
  ctx: ForecastSnapshotCtx,
  options: ComputeBudgetForecastOptions,
): Promise<ComputedBudgetForecastInternal> {
  try {
    return await computeBudgetForecastSnapshotInner(ctx, options);
  } catch (error) {
    if (error instanceof PayrollRefusedError && error.code === 'no_rule_in_force') {
      throw budgetRuleUnavailable();
    }
    throw error;
  }
}

async function computeBudgetForecastSnapshotInner(
  ctx: ForecastSnapshotCtx,
  options: ComputeBudgetForecastOptions,
): Promise<ComputedBudgetForecastInternal> {
  const legalEntityId = await resolveEntity(ctx, options.legalEntityId);
  await assertLegalEntityAllowed(ctx, legalEntityId);
  const tenantLocale = await readBudgetTenantLocale(ctx.trx, ctx.orgId);
  const currency = tenantLocale.baseCurrency;
  const localizationPack = tenantLocale.localizationPack;
  const isGlobal = localizationPack === 'global';
  const minorUnits = payrollCurrencyMinorUnits(currency);
  const fmt = (val: ReturnType<typeof money>) => fmtBudgetAmount(val, minorUnits);

  const startMonth = options.startMonth ?? currentVietnamMonth();
  const horizonMonths = options.horizonMonths ?? 6;
  const includeTetAccrual = isGlobal ? false : (options.includeTetAccrual ?? true);
  const tetBonusMonths = options.tetBonusMonths ?? '1';
  const includeUnionFee = isGlobal ? false : (options.includeUnionFee ?? true);
  const includePendingOffers = options.includePendingOffers ?? true;
  const includePlannedHeadcount = options.includePlannedHeadcount ?? true;

  const fiscalYear = Number(startMonth.slice(0, 4));
  const horizonMonthKeys = Array.from({ length: horizonMonths }, (_, idx) =>
    addMonthsYm(startMonth, idx),
  );
  const endMonth = horizonMonthKeys[horizonMonthKeys.length - 1]!;
  const startMonthFirstDay = monthStartDate(startMonth);
  const horizonEndLastDay = monthEndDate(endMonth);
  const prior3Months = [
    addMonthsYm(startMonth, -3),
    addMonthsYm(startMonth, -2),
    addMonthsYm(startMonth, -1),
  ];
  const allRelevantMonths = [...prior3Months, ...horizonMonthKeys];
  const touchedFiscalYears = [...new Set(horizonMonthKeys.map((ym) => Number(ym.slice(0, 4))))];
  const planFiscalYears = [...new Set(allRelevantMonths.map((ym) => Number(ym.slice(0, 4))))];
  const tetPayoutMonths = isGlobal
    ? []
    : options.tetPayoutMonth !== undefined
      ? options.tetPayoutMonth !== null
        ? [options.tetPayoutMonth]
        : []
      : includeTetAccrual
        ? deriveDefaultTetPayoutMonths(horizonMonthKeys, touchedFiscalYears)
        : [];

  const offerStatuses = includePendingOffers
    ? (['accepted', 'approved', 'sent'] as const)
    : (['accepted'] as const);

  const [
    entityRow,
    plansRaw,
    headcountLinesRaw,
    activeDepts,
    activeLocs,
    employees,
    offersQueryRaw,
    runsRaw,
    financeData,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_budget_plan')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('fiscal_year', 'in', planFiscalYears)
      .where('status', '=', 'active')
      .execute() as Promise<RawBudgetPlanRow[]>,
    ctx.trx
      .selectFrom('ludy_hr.headcount_budget_line')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('fiscal_year', 'in', touchedFiscalYears)
      .where('status', '=', 'active')
      .orderBy('fiscal_year', 'asc')
      .orderBy('planned_start_month', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute() as Promise<RawHeadcountLineRow[]>,
    ctx.trx
      .selectFrom('ludy_hr.department')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('archived_at', 'is', null)
      .orderBy('name', 'asc')
      .limit(200)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.work_location')
      .select(['id', 'name', 'code'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('archived_at', 'is', null)
      .orderBy('name', 'asc')
      .orderBy('id', 'asc')
      .limit(200)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select([
        'id',
        'display_name',
        'job_title',
        'department_id',
        'home_location_id',
        'is_foreign',
        'status',
        'ended_on',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('erased_at', 'is', null)
      .where((eb) =>
        eb.or([
          eb('status', '=', 'active'),
          eb.and([eb('ended_on', 'is not', null), eb('ended_on', '>=', startMonthFirstDay)]),
        ]),
      )
      .orderBy('id', 'asc')
      .limit(2000)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.job_offer as jo')
      .innerJoin('ludy_hr.candidate as c', (j) =>
        j.onRef('c.org_id', '=', 'jo.org_id').onRef('c.id', '=', 'jo.candidate_id'),
      )
      .leftJoin('ludy_hr.job_opening as op', (j) =>
        j.onRef('op.org_id', '=', 'jo.org_id').onRef('op.id', '=', 'jo.opening_id'),
      )
      .select([
        'jo.id',
        'jo.candidate_id',
        'jo.created_at',
        'jo.job_title',
        'jo.offered_base_wage',
        'jo.probation_wage',
        'jo.allowances_wage',
        'jo.probation_months',
        'jo.start_on',
        'jo.status',
        'jo.contract_type',
        'op.department_id as opening_department_id',
        'op.region as opening_region',
        'op.work_location as opening_work_location',
      ])
      .where('jo.org_id', '=', ctx.orgId)
      .where('jo.legal_entity_id', '=', legalEntityId)
      .where('jo.status', 'in', [...offerStatuses])
      .where((eb) =>
        eb.or([
          eb('jo.status', '=', 'accepted'),
          eb('jo.expires_on', 'is', null),
          eb('jo.expires_on', '>=', vietnamToday()),
        ]),
      )
      .where('jo.start_on', '<=', horizonEndLastDay)
      .where('c.hired_employee_id', 'is', null)
      .where('c.stage', 'not in', ['rejected', 'hired'])
      .where('c.erased_at', 'is', null)
      .orderBy('jo.created_at', 'desc')
      .orderBy('jo.id', 'desc')
      .limit(500)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'month', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', 'in', allRelevantMonths)
      .execute(),
    options.skipFinanceBridge
      ? Promise.resolve<ResolvedFinanceData>({
          financeAppEnabled: false,
          cashBalanceVnd: null,
          monthlyRevenueByMonth: new Map(),
          ytdLedgerRevenueVnd: null,
        })
      : loadReadOnlyFinanceBridge(ctx, legalEntityId, startMonth, fiscalYear),
  ]);

  // Keep only ONE live offer per candidate (preferring accepted > approved > sent, then latest created_at/id).
  const bestOfferByCandidate = new Map<string, (typeof offersQueryRaw)[number]>();
  for (const offer of offersQueryRaw) {
    const existing = bestOfferByCandidate.get(offer.candidate_id);
    if (!existing) {
      bestOfferByCandidate.set(offer.candidate_id, offer);
      continue;
    }
    const curPrio = OFFER_STATUS_PRIORITY[offer.status] ?? 0;
    const prevPrio = OFFER_STATUS_PRIORITY[existing.status] ?? 0;
    if (curPrio > prevPrio) {
      bestOfferByCandidate.set(offer.candidate_id, offer);
    }
  }
  const offersRaw = [...bestOfferByCandidate.values()].sort((a, b) => {
    const aStart = isoDate(a.start_on);
    const bStart = isoDate(b.start_on);
    return aStart !== bStart ? aStart.localeCompare(bStart) : a.id.localeCompare(b.id);
  });

  const employeeIds = employees.map((e) => e.id);
  const runIds = runsRaw.map((r) => r.id);
  const activeLocIdSet = new Set(activeLocs.map((l) => l.id));
  const extraHcLocIds = [
    ...new Set(
      headcountLinesRaw
        .map((hc) => hc.work_location_id)
        .filter((id): id is string => id !== null && !activeLocIdSet.has(id)),
    ),
  ];

  const [
    employmentsRaw,
    allowancesRaw,
    probationReviewsRaw,
    addendaRaw,
    payrollLinesRaw,
    extraHcLocs,
  ] = await Promise.all([
    employeeIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select([
            'id',
            'employee_id',
            'effective_from',
            'contract_type',
            'region',
            'pay_basis',
            'base_wage',
            'hourly_rate',
            'piece_rate',
            'scheduled_hours_per_day',
            'probation_end_on',
            'probation_wage',
            'created_at',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('employee_id', 'in', employeeIds)
          .orderBy('effective_from', 'asc')
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute()
      : Promise.resolve([]),
    employeeIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.recurring_allowance')
          .select([
            'employee_id',
            'amount',
            'named_in_contract',
            'calc_basis',
            'prorate_cap_days',
            'effective_from',
            'effective_to',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('employee_id', 'in', employeeIds)
          .where('active', '=', true)
          .execute()
      : Promise.resolve([]),
    employeeIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.probation_review')
          .select([
            'employee_id',
            'period_start',
            'probation_end_on',
            'period_end',
            'decision',
            'extended_until',
            'decided_at',
            'id',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('employee_id', 'in', employeeIds)
          .orderBy('decided_at', 'desc')
          .orderBy('id', 'desc')
          .execute()
      : Promise.resolve([]),
    employeeIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.contract_addendum')
          .select([
            'id',
            'employee_id',
            'addendum_number',
            'effective_on',
            'new_pay_rate',
            'new_title',
            'status',
            'synced_employment_id',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('employee_id', 'in', employeeIds)
          .where('status', '=', 'issued')
          .where('new_pay_rate', 'is not', null)
          .where('effective_on', '<=', horizonEndLastDay)
          .where('synced_employment_id', 'is', null)
          .orderBy('effective_on', 'asc')
          .orderBy('id', 'asc')
          .execute()
      : Promise.resolve([]),
    runIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.payroll_line as pl')
          .innerJoin('ludy_hr.payroll_employee as e', (j) =>
            j.onRef('e.org_id', '=', 'pl.org_id').onRef('e.id', '=', 'pl.employee_id'),
          )
          .select([
            'pl.run_id',
            'pl.employee_id',
            'pl.kind',
            'pl.gross',
            'pl.employer_cost',
            'pl.status',
            'e.department_id',
            'e.home_location_id',
          ])
          .where('pl.org_id', '=', ctx.orgId)
          .where('pl.legal_entity_id', '=', legalEntityId)
          .where('pl.run_id', 'in', runIds)
          .execute()
      : Promise.resolve([]),
    extraHcLocIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.work_location')
          .select(['id', 'name', 'code'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('id', 'in', extraHcLocIds)
          .orderBy('id', 'asc')
          .execute()
      : Promise.resolve([]),
  ]);

  const pieceRateEmployeeIds = [
    ...new Set(employmentsRaw.filter((e) => e.pay_basis === 'piece_rate').map((e) => e.employee_id)),
  ];
  const latestLockedPieceLinesRaw =
    pieceRateEmployeeIds.length > 0
      ? await ctx.trx
          .selectFrom('ludy_hr.payroll_line as pl')
          .innerJoin('ludy_hr.payroll_run as pr', (j) =>
            j.onRef('pr.org_id', '=', 'pl.org_id').onRef('pr.id', '=', 'pl.run_id'),
          )
          .distinctOn('pl.employee_id')
          .select([
            'pl.employee_id',
            'pl.employment_id',
            'pl.gross',
            'pl.breakdown',
            'pl.inputs',
            'pr.month as run_month',
          ])
          .where('pl.org_id', '=', ctx.orgId)
          .where('pl.legal_entity_id', '=', legalEntityId)
          .where('pl.employee_id', 'in', pieceRateEmployeeIds)
          .where('pl.kind', '=', 'pay')
          .where('pl.status', '!=', 'refused')
          .where('pr.status', 'in', ['approved', 'paid', 'closed'])
          .orderBy('pl.employee_id', 'asc')
          .orderBy('pr.month', 'desc')
          .orderBy('pl.id', 'desc')
          .execute()
      : [];

  const latestLockedLineByEmp = new Map<
    string,
    {
      employment_id: string | null;
      gross: string | null;
      breakdown: unknown;
      inputs: unknown;
      run_month: string;
    }
  >();
  for (const row of latestLockedPieceLinesRaw) {
    latestLockedLineByEmp.set(row.employee_id, {
      employment_id: row.employment_id,
      gross: row.gross,
      breakdown: row.breakdown,
      inputs: row.inputs,
      run_month: row.run_month,
    });
  }

  const deptNameMap = new Map<string, string>(activeDepts.map((d) => [d.id, d.name]));
  const allCandidateLocs = [...activeLocs, ...extraHcLocs];
  const locNameMap = new Map<string, string>(allCandidateLocs.map((l) => [l.id, l.name]));
  const locIdByCode = new Map<string, string>();
  const locIdByName = new Map<string, string>();
  for (const loc of allCandidateLocs) {
    const codeKey = loc.code.trim().toLowerCase();
    if (codeKey.length > 0 && !locIdByCode.has(codeKey)) {
      locIdByCode.set(codeKey, loc.id);
    }
    const nameKey = loc.name.trim().toLowerCase();
    if (nameKey.length > 0 && !locIdByName.has(nameKey)) {
      locIdByName.set(nameKey, loc.id);
    }
  }
  const resolveOfferWorkLocationId = (rawWorkLocation: string | null): string | null => {
    const normalized = rawWorkLocation?.trim().toLowerCase() ?? '';
    if (normalized.length === 0) return null;
    return locIdByCode.get(normalized) ?? locIdByName.get(normalized) ?? null;
  };

  // Group recurring allowances per employee so each month resolves exact effective_from / effective_to bounds
  // and separates contract-named (insurable) allowances from non-insurable allowances.
  const allowanceRowsByEmp = new Map<string, typeof allowancesRaw>();
  for (const a of allowancesRaw) {
    const list = allowanceRowsByEmp.get(a.employee_id) ?? [];
    list.push(a);
    allowanceRowsByEmp.set(a.employee_id, list);
  }
  const allowanceTotalOnDate = (
    employeeId: string,
    onDate: string,
    insurableOnly = false,
  ): ReturnType<typeof money> => {
    let total = ZERO;
    for (const a of allowanceRowsByEmp.get(employeeId) ?? []) {
      if (insurableOnly && !a.named_in_contract) continue;
      const effFrom = a.effective_from ? isoDate(a.effective_from) : null;
      const effTo = a.effective_to ? isoDate(a.effective_to) : null;
      if (effFrom !== null && effFrom > onDate) continue;
      if (effTo !== null && effTo < onDate) continue;
      const defaultWorkedDays = money(String(HR_DEFAULT_WORKING_DAYS));
      const capDays = a.prorate_cap_days !== null ? money(a.prorate_cap_days) : null;
      const effectiveDays =
        capDays !== null && capDays.lessThan(defaultWorkedDays) ? capDays : defaultWorkedDays;
      const monthlyAmt =
        a.calc_basis === 'per_worked_day'
          ? roundBudgetAmount(money(a.amount).times(effectiveDays), minorUnits)
          : roundBudgetAmount(money(a.amount), minorUnits);
      total = total.plus(monthlyAmt);
    }
    return total;
  };

  const employmentsByEmp = new Map<string, typeof employmentsRaw>();
  for (const row of employmentsRaw) {
    const list = employmentsByEmp.get(row.employee_id) ?? [];
    list.push(row);
    employmentsByEmp.set(row.employee_id, list);
  }

  const latestProbationByEmp = new Map<string, (typeof probationReviewsRaw)[number]>();
  for (const row of probationReviewsRaw) {
    if (!latestProbationByEmp.has(row.employee_id)) {
      latestProbationByEmp.set(row.employee_id, row);
    }
  }

  const addendaByEmp = new Map<string, typeof addendaRaw>();
  for (const row of addendaRaw) {
    const list = addendaByEmp.get(row.employee_id) ?? [];
    list.push(row);
    addendaByEmp.set(row.employee_id, list);
  }

  const committedPipeline: HrBudgetPipelineItem[] = [];
  const raiseMonths = new Set<string>();
  const offerStartMonths = new Set<string>();

  interface ScopedActiveEmployee {
    forecast: BudgetForecastActiveEmployee;
    departmentId: string | null;
    workLocationId: string | null;
    jobTitle: string | null;
  }

  const cliffHorizonMonthSet = new Set(horizonMonthKeys.slice(0, 3));
  const horizonCliffContributorsByMonthKind = new Map<string, Set<string>>();
  const horizonCliffContributorsByKind = new Map<string, Set<string>>();
  const addHorizonCliffContributor = (ym: string, kind: string, personId: string): void => {
    if (!cliffHorizonMonthSet.has(ym)) return;
    const mk = `${ym}::${kind}`;
    let mkSet = horizonCliffContributorsByMonthKind.get(mk);
    if (!mkSet) {
      mkSet = new Set<string>();
      horizonCliffContributorsByMonthKind.set(mk, mkSet);
    }
    mkSet.add(personId);
    let kSet = horizonCliffContributorsByKind.get(kind);
    if (!kSet) {
      kSet = new Set<string>();
      horizonCliffContributorsByKind.set(kind, kSet);
    }
    kSet.add(personId);
  };

  const scopedEmployees: ScopedActiveEmployee[] = [];
  for (const emp of employees) {
    const history = employmentsByEmp.get(emp.id) ?? [];
    if (history.length === 0) continue;

    // Pick latest employment effective on or before startMonthFirstDay (else earliest upcoming).
    const earliestEff = isoDate(history[0]!.effective_from);
    if (earliestEff > horizonEndLastDay) continue;
    const startOn = earliestEff > startMonthFirstDay ? earliestEff : null;
    const baseRefDate = startOn ?? startMonthFirstDay;

    let current = history[0]!;
    for (const h of history) {
      if (isoDate(h.effective_from) <= baseRefDate) {
        current = h;
      }
    }

    const termsOnDate = (onDate: string) => {
      let activeRow = history[0]!;
      for (const h of history) {
        if (isoDate(h.effective_from) <= onDate) {
          activeRow = h;
        }
      }
      return activeRow;
    };

    const lockedLine = latestLockedLineByEmp.get(emp.id);
    const lockedEmploymentRow = lockedLine
      ? (lockedLine.employment_id
          ? history.find((h) => h.id === lockedLine.employment_id)
          : undefined) ?? termsOnDate(monthEndDate(lockedLine.run_month))
      : null;
    const lockedPieceRate = lockedEmploymentRow?.piece_rate ?? current.piece_rate;
    const latestPieceBasePay = lockedLine
      ? extractLockedPieceBasePay(lockedLine, lockedPieceRate, minorUnits)
      : null;
    const empAddenda = addendaByEmp.get(emp.id) ?? [];
    const empAllowances = allowanceRowsByEmp.get(emp.id) ?? [];

    const termsAscForReview = history.map((h) => ({
      effectiveFrom: isoDate(h.effective_from),
      probationEndOn: h.probation_end_on ? isoDate(h.probation_end_on) : null,
      createdAt:
        h.created_at instanceof Date ? h.created_at.toISOString() : String(h.created_at),
    }));

    let endedOn = emp.ended_on ? isoDate(emp.ended_on) : null;
    const rawProbReview = latestProbationByEmp.get(emp.id);
    const probReview =
      rawProbReview && isProbationReviewStillActive(rawProbReview, termsAscForReview)
        ? rawProbReview
        : undefined;
    if (probReview?.decision === 'terminate' && endedOn === null) {
      const termDate = probReview.probation_end_on
        ? isoDate(probReview.probation_end_on)
        : isoDate(probReview.period_end);
      endedOn = termDate;
    }

    const latestProbationRowId = [...history]
      .reverse()
      .find((h) => h.probation_end_on !== null)?.id ?? current.id;

    // Resolve the effective probation end date for any employment row (accounting for an active
    // probation extension review and capping if a later non-probation row converts earlier).
    const probationEndForRow = (row: (typeof history)[number]): string | null => {
      let rowProbEnd = row.probation_end_on ? isoDate(row.probation_end_on) : null;
      if (
        (row.id === current.id || row.id === latestProbationRowId) &&
        probReview?.decision === 'extend' &&
        probReview.extended_until
      ) {
        const ext = isoDate(probReview.extended_until);
        if (rowProbEnd === null || ext > rowProbEnd) {
          rowProbEnd = ext;
        }
      }
      if (rowProbEnd !== null) {
        const rowEff = isoDate(row.effective_from);
        const earlyConversion = history.find((h) => {
          const hEff = isoDate(h.effective_from);
          return hEff > rowEff && h.probation_end_on === null && hEff <= rowProbEnd!;
        });
        if (earlyConversion) {
          const capped = prevIsoDay(isoDate(earlyConversion.effective_from));
          rowProbEnd = capped < rowEff ? null : capped;
        }
      }
      return rowProbEnd;
    };

    const insuredOnDate = (onDate: string): boolean => termsOnDate(onDate).contract_type !== 'none';
    const regionOnDate = (onDate: string): Region => normalizeRegion(termsOnDate(onDate).region);

    const baseWageOnDate = (onDate: string): ReturnType<typeof money> => {
      const activeRow = termsOnDate(onDate);
      const activeEff = isoDate(activeRow.effective_from);
      const activeProbEnd = probationEndForRow(activeRow);
      const inProbation =
        activeProbEnd !== null &&
        activeRow.probation_wage !== null &&
        onDate <= activeProbEnd;
      let wage = inProbation
        ? monthlyProbationWageFromTerms(
            activeRow,
            activeRow.probation_wage!,
            latestPieceBasePay,
            lockedPieceRate,
            minorUnits,
          )
        : monthlyWageFromTerms(activeRow, null, latestPieceBasePay, lockedPieceRate, minorUnits);
      for (const add of empAddenda) {
        if (add.new_pay_rate === null) continue;
        const addEff = isoDate(add.effective_on);
        if (addEff <= activeEff || addEff > onDate) continue;
        if (endedOn !== null && addEff > endedOn) continue;
        wage = monthlyWageFromTerms(activeRow, add.new_pay_rate, latestPieceBasePay, lockedPieceRate, minorUnits);
      }
      return wage;
    };

    const totalGrossOnDate = (onDate: string): ReturnType<typeof money> =>
      roundBudgetAmount(baseWageOnDate(onDate).plus(allowanceTotalOnDate(emp.id, onDate, false)), minorUnits);

    const insurableGrossOnDate = (onDate: string): ReturnType<typeof money> =>
      roundBudgetAmount(baseWageOnDate(onDate).plus(allowanceTotalOnDate(emp.id, onDate, true)), minorUnits);

    const baseGross = totalGrossOnDate(baseRefDate);
    const baseInsurableGross = insurableGrossOnDate(baseRefDate);
    const region = regionOnDate(baseRefDate);
    const insured = insuredOnDate(baseRefDate);

    // Collect every exact date inside (baseRefDate..horizonEndLastDay] where pay terms,
    // probation conversion, contract insurance eligibility, region, unsynced addenda,
    // or recurring allowance windows change (so allowances starting/expiring during probation
    // and mid-probation employment rows update pay accurately).
    const changeDates = new Set<string>();
    const addChangeDate = (d: string) => {
      if (d > baseRefDate && d <= horizonEndLastDay && (endedOn === null || d <= endedOn)) {
        changeDates.add(d);
      }
    };
    const probationEndDates = new Set<string>();
    for (const h of history) {
      addChangeDate(isoDate(h.effective_from));
      if (h.probation_wage !== null && probReview?.decision !== 'terminate') {
        const rowProbEnd = probationEndForRow(h);
        if (rowProbEnd !== null) {
          addChangeDate(nextIsoDay(rowProbEnd));
          probationEndDates.add(rowProbEnd);
        }
      }
    }
    for (const add of empAddenda) {
      if (add.new_pay_rate !== null) addChangeDate(isoDate(add.effective_on));
    }
    for (const a of empAllowances) {
      if (a.effective_from) addChangeDate(isoDate(a.effective_from));
      if (a.effective_to) addChangeDate(nextIsoDay(isoDate(a.effective_to)));
    }

    const sortedChangeDates = [...changeDates].sort();
    const scheduledRaises: ScheduledRaiseEvent[] = [];
    for (const d of sortedChangeDates) {
      const prevDay = prevIsoDay(d);
      const prevGross = totalGrossOnDate(prevDay);
      const nextGross = totalGrossOnDate(d);
      const prevIns = insurableGrossOnDate(prevDay);
      const nextIns = insurableGrossOnDate(d);
      const prevInsured = insuredOnDate(prevDay);
      const nextInsured = insuredOnDate(d);
      const prevRegion = regionOnDate(prevDay);
      const nextRegion = regionOnDate(d);
      if (
        !nextGross.equals(prevGross) ||
        !nextIns.equals(prevIns) ||
        nextInsured !== prevInsured ||
        nextRegion !== prevRegion
      ) {
        scheduledRaises.push({
          effectiveOn: d,
          newMonthlyGrossVnd: fmt(nextGross),
          newInsurableMonthlyGrossVnd: fmt(nextIns),
          insured: nextInsured,
          region: nextRegion,
        });
        if (nextGross.greaterThan(prevGross) || (!prevInsured && nextInsured)) {
          raiseMonths.add(d.slice(0, 7));
        }
        if (endedOn === null || d <= endedOn) {
          addHorizonCliffContributor(d.slice(0, 7), 'scheduled_raise', emp.id);
        }
      }
    }

    const pushRaisePipelineItem = (params: {
      id: string;
      label: string;
      effectiveOn: string;
      status: string;
      prevGross: ReturnType<typeof money>;
      nextGross: ReturnType<typeof money>;
      prevInsurable: ReturnType<typeof money>;
      nextInsurable: ReturnType<typeof money>;
      prevInsured: boolean;
      nextInsured: boolean;
      prevRegion: Region;
      nextRegion: Region;
    }) => {
      const grossDelta = params.nextGross.minus(params.prevGross);
      const beforeBurden = calculateEmployerStatutoryBurden({
        month: params.effectiveOn.slice(0, 7),
        monthlyGrossVnd: fmt(params.prevInsurable),
        region: params.prevRegion,
        insured: params.prevInsured,
        isForeign: emp.is_foreign,
        includeUnionFee,
        localizationPack,
        currency,
      });
      const afterBurden = calculateEmployerStatutoryBurden({
        month: params.effectiveOn.slice(0, 7),
        monthlyGrossVnd: fmt(params.nextInsurable),
        region: params.nextRegion,
        insured: params.nextInsured,
        isForeign: emp.is_foreign,
        includeUnionFee,
        localizationPack,
        currency,
      });
      const costDelta = params.nextGross
        .plus(money(afterBurden.employerBurdenTotalVnd))
        .minus(params.prevGross.plus(money(beforeBurden.employerBurdenTotalVnd)));
      committedPipeline.push({
        itemKind: 'contract_addendum_raise',
        id: params.id,
        label: params.label,
        scopeType: emp.department_id
          ? 'department'
          : emp.home_location_id
            ? 'work_location'
            : 'org',
        departmentId: emp.department_id,
        departmentName: emp.department_id ? (deptNameMap.get(emp.department_id) ?? null) : null,
        workLocationId: emp.home_location_id,
        workLocationName: emp.home_location_id ? (locNameMap.get(emp.home_location_id) ?? null) : null,
        effectiveOn: params.effectiveOn,
        monthlyGrossDeltaVnd: fmt(grossDelta),
        monthlyEmployerCostDeltaVnd: fmt(costDelta),
        status: params.status,
      });
    };

    // Include synced future payroll_employment changes in Committed Pipeline using exact prior terms.
    for (const h of history) {
      const hEff = isoDate(h.effective_from);
      if (hEff <= baseRefDate || hEff > horizonEndLastDay) continue;
      if (endedOn !== null && hEff > endedOn) continue;
      const prevDay = prevIsoDay(hEff);
      const prevGross = totalGrossOnDate(prevDay);
      const nextGross = totalGrossOnDate(hEff);
      const prevInsured = insuredOnDate(prevDay);
      const nextInsured = insuredOnDate(hEff);
      const prevRegion = regionOnDate(prevDay);
      const nextRegion = regionOnDate(hEff);
      if (nextGross.equals(prevGross) && prevInsured === nextInsured && prevRegion === nextRegion) {
        continue;
      }
      pushRaisePipelineItem({
        id: h.id,
        label: emp.job_title ?? 'Scheduled salary change',
        effectiveOn: hEff,
        status: 'synced',
        prevGross,
        nextGross,
        prevInsurable: insurableGrossOnDate(prevDay),
        nextInsurable: insurableGrossOnDate(hEff),
        prevInsured,
        nextInsured,
        prevRegion,
        nextRegion,
      });
    }

    // Include unsynced issued contract addenda in Committed Pipeline using exact prior terms.
    for (const add of empAddenda) {
      if (add.new_pay_rate === null) continue;
      const effOn = isoDate(add.effective_on);
      if (effOn < startMonthFirstDay || effOn <= baseRefDate || effOn > horizonEndLastDay) continue;
      if (endedOn !== null && effOn > endedOn) continue;
      const prevDay = prevIsoDay(effOn);
      const prevGross = totalGrossOnDate(prevDay);
      const nextGross = totalGrossOnDate(effOn);
      pushRaisePipelineItem({
        id: add.id,
        label: add.new_title ?? emp.job_title ?? add.addendum_number,
        effectiveOn: effOn,
        status: add.status,
        prevGross,
        nextGross,
        prevInsurable: insurableGrossOnDate(prevDay),
        nextInsurable: insurableGrossOnDate(effOn),
        prevInsured: insuredOnDate(prevDay),
        nextInsured: insuredOnDate(effOn),
        prevRegion: regionOnDate(prevDay),
        nextRegion: regionOnDate(effOn),
      });
    }

    // Track probation step-up inside horizon window (skip if employee exits on/before probation end
    // or if a synced employment row already lands on the exact conversion date).
    for (const probEnd of [...probationEndDates].sort()) {
      if (
        probReview?.decision === 'terminate' ||
        (endedOn !== null && endedOn <= probEnd) ||
        probEnd < baseRefDate ||
        probEnd > horizonEndLastDay
      ) {
        continue;
      }
      const stepUpDate = nextIsoDay(probEnd);
      const hasSyncedRowOnStepUp = history.some((h) => isoDate(h.effective_from) === stepUpDate);
      if (stepUpDate <= horizonEndLastDay && !hasSyncedRowOnStepUp) {
        const beforeGross = totalGrossOnDate(probEnd);
        const afterGross = totalGrossOnDate(stepUpDate);
        const beforeInsurable = insurableGrossOnDate(probEnd);
        const afterInsurable = insurableGrossOnDate(stepUpDate);
        if (afterGross.greaterThan(beforeGross)) {
          raiseMonths.add(stepUpDate.slice(0, 7));
          const beforeBurden = calculateEmployerStatutoryBurden({
            month: stepUpDate.slice(0, 7),
            monthlyGrossVnd: fmt(beforeInsurable),
            region: regionOnDate(probEnd),
            insured: insuredOnDate(probEnd),
            isForeign: emp.is_foreign,
            includeUnionFee,
            localizationPack,
            currency,
          });
          const afterBurden = calculateEmployerStatutoryBurden({
            month: stepUpDate.slice(0, 7),
            monthlyGrossVnd: fmt(afterInsurable),
            region: regionOnDate(stepUpDate),
            insured: insuredOnDate(stepUpDate),
            isForeign: emp.is_foreign,
            includeUnionFee,
            localizationPack,
            currency,
          });
          committedPipeline.push({
            itemKind: 'probation_step_up',
            id: emp.id,
            label: emp.job_title ?? 'Probation conversion',
            scopeType: emp.department_id
              ? 'department'
              : emp.home_location_id
                ? 'work_location'
                : 'org',
            departmentId: emp.department_id,
            departmentName: emp.department_id ? (deptNameMap.get(emp.department_id) ?? null) : null,
            workLocationId: emp.home_location_id,
            workLocationName: emp.home_location_id
              ? (locNameMap.get(emp.home_location_id) ?? null)
              : null,
            effectiveOn: stepUpDate,
            monthlyGrossDeltaVnd: fmt(afterGross.minus(beforeGross)),
            monthlyEmployerCostDeltaVnd: fmt(
              afterGross
                .plus(money(afterBurden.employerBurdenTotalVnd))
                .minus(beforeGross.plus(money(beforeBurden.employerBurdenTotalVnd))),
            ),
            status: probReview?.decision ?? 'scheduled',
          });
        }
      }
    }

    // Track scheduled exit inside horizon window.
    if (endedOn !== null && endedOn >= startMonthFirstDay && endedOn <= horizonEndLastDay) {
      const exitGross = totalGrossOnDate(endedOn);
      const exitInsurable = insurableGrossOnDate(endedOn);
      const exitBurden = calculateEmployerStatutoryBurden({
        month: endedOn.slice(0, 7),
        monthlyGrossVnd: fmt(exitInsurable),
        region: regionOnDate(endedOn),
        insured: insuredOnDate(endedOn),
        isForeign: emp.is_foreign,
        includeUnionFee,
        localizationPack,
        currency,
      });
      const exitCost = exitGross.plus(money(exitBurden.employerBurdenTotalVnd));
      if (exitCost.greaterThan(ZERO)) {
        addHorizonCliffContributor(endedOn.slice(0, 7), 'scheduled_exit', emp.id);
      }
      committedPipeline.push({
        itemKind: 'scheduled_exit',
        id: emp.id,
        label: emp.job_title ?? 'Scheduled offboarding',
        scopeType: emp.department_id
          ? 'department'
          : emp.home_location_id
            ? 'work_location'
            : 'org',
        departmentId: emp.department_id,
        departmentName: emp.department_id ? (deptNameMap.get(emp.department_id) ?? null) : null,
        workLocationId: emp.home_location_id,
        workLocationName: emp.home_location_id ? (locNameMap.get(emp.home_location_id) ?? null) : null,
        effectiveOn: endedOn,
        monthlyGrossDeltaVnd: fmt(exitGross.negated()),
        monthlyEmployerCostDeltaVnd: fmt(
          exitGross.plus(money(exitBurden.employerBurdenTotalVnd)).negated(),
        ),
        status: emp.status,
      });
    }

    scopedEmployees.push({
      forecast: {
        id: emp.id,
        monthlyGrossVnd: fmt(baseGross),
        insurableMonthlyGrossVnd: fmt(baseInsurableGross),
        region,
        insured,
        isForeign: emp.is_foreign,
        startOn,
        probationEndOn: null,
        probationMonthlyGrossVnd: null,
        probationInsurableMonthlyGrossVnd: null,
        probationInsured: insured,
        scheduledRaises,
        endedOn,
      },
      departmentId: emp.department_id,
      workLocationId: emp.home_location_id,
      jobTitle: emp.job_title,
    });
  }

  interface ScopedOffer {
    forecast: BudgetForecastCommittedOffer;
    departmentId: string | null;
    workLocationId: string | null;
    jobTitle: string;
  }

  const startMonthLastDay = monthEndDate(startMonth);
  const scopedOffers: ScopedOffer[] = [];
  const month0NonZeroOffers: BudgetMonth0ContributorRef[] = [];
  for (const offer of offersRaw) {
    const startOn = isoDate(offer.start_on);
    const fullGross = roundBudgetAmount(
      money(offer.offered_base_wage).plus(money(offer.allowances_wage ?? '0')),
      minorUnits,
    );
    const probationMonths =
      offer.probation_months !== null && offer.probation_months > 0
        ? Math.min(12, offer.probation_months)
        : 0;
    const offerProbationEndOn =
      probationMonths > 0 && localizationPack === 'vn'
        ? computeSuggestedProbationEndOn(startOn, probationMonths)
        : null;
    let probationMonthlyGrossVnd: string | null = null;
    if (probationMonths > 0 && offer.probation_wage !== null) {
      const probGross = roundBudgetAmount(
        money(offer.probation_wage).plus(money(offer.allowances_wage ?? '0')),
        minorUnits,
      );
      probationMonthlyGrossVnd = fmt(probGross);
    }
    const region = normalizeRegion(offer.opening_region);
    const insured = offer.contract_type !== 'none';

    offerStartMonths.add(startOn.slice(0, 7));
    const offerHasNonZeroComp =
      fullGross.greaterThan(ZERO) ||
      (probationMonthlyGrossVnd !== null && money(probationMonthlyGrossVnd).greaterThan(ZERO));
    if (offerHasNonZeroComp) {
      const offerCliffYm = startOn < startMonthFirstDay ? startMonth : startOn.slice(0, 7);
      addHorizonCliffContributor(offerCliffYm, 'committed_offer', offer.candidate_id);
    }

    const offerBurden = calculateEmployerStatutoryBurden({
      month: startOn.slice(0, 7) < startMonth ? startMonth : startOn.slice(0, 7),
      monthlyGrossVnd: fmt(fullGross),
      region,
      insured,
      includeUnionFee,
      localizationPack,
      currency,
    });

    const matchedWorkLocationId = resolveOfferWorkLocationId(offer.opening_work_location);

    committedPipeline.push({
      itemKind: 'committed_offer',
      id: offer.id,
      label: offer.job_title,
      scopeType: offer.opening_department_id
        ? 'department'
        : matchedWorkLocationId
          ? 'work_location'
          : 'org',
      departmentId: offer.opening_department_id,
      departmentName: offer.opening_department_id
        ? (deptNameMap.get(offer.opening_department_id) ?? null)
        : null,
      workLocationId: matchedWorkLocationId,
      workLocationName: matchedWorkLocationId
        ? (locNameMap.get(matchedWorkLocationId) ?? null)
        : null,
      effectiveOn: startOn,
      monthlyGrossDeltaVnd: fmt(fullGross),
      monthlyEmployerCostDeltaVnd: offerBurden.employerTotalCostVnd,
      status: offer.status,
    });

    scopedOffers.push({
      forecast: {
        id: offer.id,
        startOn,
        monthlyGrossVnd: fmt(fullGross),
        probationMonthlyGrossVnd,
        region,
        probationMonths,
        probationEndOn: offerProbationEndOn,
        probationWagePct: '85',
        probationInsured: insured,
        insured,
      },
      departmentId: offer.opening_department_id,
      workLocationId: matchedWorkLocationId,
      jobTitle: offer.job_title,
    });
    if (startOn <= startMonthLastDay) {
      const offerProj = projectPayrollCashOutflow({
        startMonth,
        horizonMonths: 3,
        activeEmployees: [],
        committedOffers: [
          {
            id: offer.id,
            startOn,
            monthlyGrossVnd: fmt(fullGross),
            probationMonthlyGrossVnd,
            region,
            probationMonths,
            probationEndOn: offerProbationEndOn,
            probationWagePct: '85',
            probationInsured: insured,
            insured,
          },
        ],
        plannedHires: [],
        includeTetAccrual: false,
        includeUnionFee,
        localizationPack,
        currency,
      });
      const m0 = offerProj.months[0]!;
      const month0OfferCost = money(m0.committedOfferGrossVnd).plus(
        money(m0.committedOfferEmployerBurdenVnd),
      );
      if (month0OfferCost.greaterThan(ZERO)) {
        month0NonZeroOffers.push({
          id: offer.candidate_id,
          departmentId: offer.opening_department_id,
          workLocationId: matchedWorkLocationId,
        });
      }
    }
  }

  // Resolve unfilled planned hires per horizon month so scheduled leavers free seats after exit,
  // future hires/offers fill seats from their start month, unpriced lines consume filled staff first,
  // and fiscal-year transitions never double-count across scope changes.
  interface ScopedPlannedHire {
    forecast: BudgetForecastPlannedHire;
    headcountLineId: string;
    fiscalYear: number;
    scopeType: HrBudgetScopeTypeValue;
    departmentId: string | null;
    workLocationId: string | null;
  }

  const scopedPlannedHires: ScopedPlannedHire[] = [];
  const nonOverlappingOrgHcIds = new Set<string>();
  const nonOverlappingStartYearOrgHcLines = selectNonOverlappingOrgHeadcountLines(
    headcountLinesRaw,
    fiscalYear,
  );
  for (const fy of touchedFiscalYears) {
    for (const hc of selectNonOverlappingOrgCostHeadcountLines(headcountLinesRaw, fy)) {
      nonOverlappingOrgHcIds.add(hc.id);
    }
  }

  if (includePlannedHeadcount) {
    const normRole = (title: string | null | undefined): string =>
      title ? title.trim().toLowerCase() : '';

    for (const ym of horizonMonthKeys) {
      const ymFy = Number(ym.slice(0, 4));
      const ymStart = monthStartDate(ym);
      const ymEnd = monthEndDate(ym);
      const exactFyLines = headcountLinesRaw.filter((hc) => hc.fiscal_year === ymFy);
      const rawLinesForMonth =
        exactFyLines.length > 0
          ? exactFyLines
          : ymFy > fiscalYear
            ? headcountLinesRaw.filter((hc) => hc.fiscal_year === fiscalYear)
            : [];
      const activeLinesForMonth = rawLinesForMonth.filter(
        (hc) =>
          hc.approved_headcount > 0 &&
          (hc.planned_start_month === null || hc.planned_start_month <= ym),
      );
      if (activeLinesForMonth.length === 0) continue;

      const linesByScope = new Map<string, RawHeadcountLineRow[]>();
      for (const hc of activeLinesForMonth) {
        const sKey = `${hc.scope_type}:${hc.department_id ?? ''}:${hc.work_location_id ?? ''}`;
        const list = linesByScope.get(sKey) ?? [];
        list.push(hc);
        linesByScope.set(sKey, list);
      }

      for (const sLines of linesByScope.values()) {
        const sample = sLines[0]!;
        const scopeEmps = scopedEmployees.filter((se) => {
          if (se.forecast.endedOn && se.forecast.endedOn < ymStart) return false;
          if (se.forecast.startOn && se.forecast.startOn > ymEnd) return false;
          if (sample.scope_type === 'department') return se.departmentId === sample.department_id;
          if (sample.scope_type === 'work_location') {
            return se.workLocationId === sample.work_location_id;
          }
          return true;
        });
        const scopeOffers = scopedOffers.filter((so) => {
          if (so.forecast.startOn > ymEnd) return false;
          if (sample.scope_type === 'department') {
            return so.departmentId === sample.department_id;
          }
          if (sample.scope_type === 'work_location') {
            return so.workLocationId === sample.work_location_id;
          }
          return true;
        });

        let remainingFilled = scopeEmps.length + scopeOffers.length;
        const rolePool = new Map<string, number>();
        for (const se of scopeEmps) {
          const r = normRole(se.jobTitle);
          if (r) rolePool.set(r, (rolePool.get(r) ?? 0) + 1);
        }
        for (const so of scopeOffers) {
          const r = normRole(so.jobTitle);
          if (r) rolePool.set(r, (rolePool.get(r) ?? 0) + 1);
        }

        // Pass 1: match filled staff by role title across ALL lines (unpriced and priced).
        const remainingSlotsByLine = new Map<string, number>();
        for (const hc of sLines) {
          const r = normRole(hc.role_title);
          const avail = r ? (rolePool.get(r) ?? 0) : 0;
          const matched = Math.min(hc.approved_headcount, avail, remainingFilled);
          if (matched > 0) {
            rolePool.set(r, avail - matched);
            remainingFilled -= matched;
          }
          remainingSlotsByLine.set(hc.id, hc.approved_headcount - matched);
        }

        // Pass 2: deduct remaining unmatched filled staff from unpriced lines first, then priced lines.
        const orderedForDeduction = [
          ...sLines.filter((hc) => hc.planned_monthly_gross_vnd === null),
          ...sLines.filter((hc) => hc.planned_monthly_gross_vnd !== null),
        ];
        const unfilledByLine = new Map<string, number>();
        for (const hc of orderedForDeduction) {
          const openSlots = remainingSlotsByLine.get(hc.id) ?? 0;
          const consumed = Math.min(openSlots, remainingFilled);
          remainingFilled -= consumed;
          unfilledByLine.set(hc.id, openSlots - consumed);
        }

        for (const hc of sLines) {
          if (hc.planned_monthly_gross_vnd === null) continue;
          if (hc.planned_start_month !== null && ym < hc.planned_start_month) continue;
          const unfilled = unfilledByLine.get(hc.id) ?? 0;
          if (unfilled <= 0) continue;
          scopedPlannedHires.push({
            forecast: {
              id: `${hc.id}:${ym}`,
              headcount: unfilled,
              plannedStartMonth: ym,
              plannedEndMonth: ym,
              monthlyGrossVnd: fmt(money(hc.planned_monthly_gross_vnd)),
              region: 'I',
              insured: !isGlobal,
            },
            headcountLineId: hc.id,
            fiscalYear: ymFy,
            scopeType: hc.scope_type,
            departmentId: hc.department_id,
            workLocationId: hc.work_location_id,
          });
        }
      }
    }
  }

  const orgPlannedHires = scopedPlannedHires.filter((h) =>
    nonOverlappingOrgHcIds.has(h.headcountLineId),
  );

  // Resolve org monthly budget cap map across horizon months.
  const orgCapByMonth: Record<string, string> = {};
  for (const ym of horizonMonthKeys) {
    const resolved = resolveScopePlanForMonth(plansRaw, 'org', null, ym, minorUnits);
    if (resolved.monthlyCapVnd !== null) {
      orgCapByMonth[ym] = resolved.monthlyCapVnd;
    }
  }
  const startMonthOrgPlan = resolveScopePlanForMonth(plansRaw, 'org', null, startMonth, minorUnits);

  const orgProjection = projectPayrollCashOutflow({
    startMonth,
    horizonMonths,
    activeEmployees: scopedEmployees.map((e) => e.forecast),
    committedOffers: scopedOffers.map((o) => o.forecast),
    plannedHires: orgPlannedHires.map((h) => h.forecast),
    includeTetAccrual,
    tetPayoutMonths,
    tetBonusMonths,
    includeUnionFee,
    monthlyBudgetCapByMonth: orgCapByMonth,
    localizationPack,
    currency,
  });

  // Aggregate actual payroll_run totals by month (preferring locked runs over draft runs).
  const runsByMonth = new Map<string, Array<{ id: string; status: string }>>();
  for (const r of runsRaw) {
    const list = runsByMonth.get(r.month) ?? [];
    list.push(r);
    runsByMonth.set(r.month, list);
  }
  const linesByRun = new Map<string, typeof payrollLinesRaw>();
  for (const l of payrollLinesRaw) {
    const list = linesByRun.get(l.run_id) ?? [];
    list.push(l);
    linesByRun.set(l.run_id, list);
  }

  const computeRunActualForMonth = (
    ym: string,
    employerBurdenIncluded: boolean,
    filter?: { departmentId?: string; workLocationId?: string },
  ): { totalVnd: string | null; status: 'locked' | 'draft' | 'none' } => {
    const monthRuns = runsByMonth.get(ym) ?? [];
    const lockedRuns = monthRuns.filter((r) =>
      (LOCKED_RUN_STATUSES as readonly string[]).includes(r.status),
    );
    const draftRuns = monthRuns.filter((r) => r.status === 'draft');
    const chosenRuns = lockedRuns.length > 0 ? lockedRuns : draftRuns;
    const status: 'locked' | 'draft' | 'none' =
      lockedRuns.length > 0 ? 'locked' : draftRuns.length > 0 ? 'draft' : 'none';
    if (chosenRuns.length === 0) return { totalVnd: null, status: 'none' };

    let total = ZERO;
    let matchedAny = false;
    let hasRefusedPayLine = false;
    let hasCalculatedPayLine = false;
    for (const run of chosenRuns) {
      for (const line of linesByRun.get(run.id) ?? []) {
        if (filter?.departmentId && line.department_id !== filter.departmentId) continue;
        if (filter?.workLocationId && line.home_location_id !== filter.workLocationId) continue;
        if (line.status === 'refused') {
          if (line.kind === 'pay') hasRefusedPayLine = true;
          continue;
        }
        if (line.kind === 'pay') hasCalculatedPayLine = true;
        const amt = employerBurdenIncluded ? line.employer_cost ?? line.gross : line.gross;
        if (amt !== null) {
          total = total.plus(money(amt));
          matchedAny = true;
        }
      }
    }
    // An incomplete draft run (with refused pay lines or no calculated pay line in scope) falls back to active run-rate.
    if (status === 'draft' && (hasRefusedPayLine || !hasCalculatedPayLine)) {
      return { totalVnd: null, status: 'none' };
    }
    if (!matchedAny) return { totalVnd: null, status: 'none' };
    const clamped = total.isNegative() ? ZERO : total;
    return { totalVnd: fmt(clamped), status };
  };

  // Build scope variance helper for org, department, and branch scopes.
  const buildScopeVariance = (params: {
    scopeType: HrBudgetScopeTypeValue;
    scopeId: string | null;
    scopeName: string;
    month0: (typeof orgProjection.months)[number];
    plan: ScopePlanResolution;
    runActual: { totalVnd: string | null; status: 'locked' | 'draft' | 'none' };
    approvedHeadcount: number;
  }): HrBudgetScopeVariance => {
    const { month0, plan, runActual } = params;
    const activeRunRate = plan.employerBurdenIncluded
      ? money(month0.activeGrossVnd).plus(money(month0.activeEmployerBurdenVnd))
      : money(month0.activeGrossVnd);
    const actualPayrollVnd =
      runActual.totalVnd !== null ? runActual.totalVnd : fmt(activeRunRate);
    const actualSource: HrBudgetScopeVariance['actualSource'] =
      runActual.status === 'locked'
        ? 'locked_run'
        : runActual.status === 'draft'
          ? 'draft_run'
          : 'active_run_rate';

    const committedOffers = plan.employerBurdenIncluded
      ? money(month0.committedOfferGrossVnd).plus(money(month0.committedOfferEmployerBurdenVnd))
      : money(month0.committedOfferGrossVnd);
    const plannedHires = plan.employerBurdenIncluded
      ? money(month0.plannedHireGrossVnd).plus(money(month0.plannedHireEmployerBurdenVnd))
      : money(month0.plannedHireGrossVnd);

    const variance = calculateBudgetVariance({
      budgetCapVnd: plan.monthlyCapVnd ?? '0',
      actualPayrollVnd,
      committedOffersVnd: fmt(committedOffers),
      plannedHiresVnd: fmt(plannedHires),
      currency,
    });

    const hasBudget = plan.monthlyCapVnd !== null && money(plan.monthlyCapVnd).greaterThan(ZERO);
    return {
      month: startMonth,
      scopeType: params.scopeType,
      scopeId: params.scopeId,
      scopeName: params.scopeName,
      budgetCapVnd: hasBudget ? variance.budgetCapVnd : null,
      actualPayrollVnd: variance.actualPayrollVnd,
      actualSource,
      committedOffersVnd: variance.committedOffersVnd,
      plannedHiresVnd: variance.plannedHiresVnd,
      actualPlusCommittedVnd: variance.actualPlusCommittedVnd,
      totalForecastVnd: variance.totalForecastVnd,
      varianceVsActualVnd: hasBudget ? variance.varianceVsActualVnd : null,
      varianceVsCommittedVnd: hasBudget ? variance.varianceVsCommittedVnd : null,
      varianceVsForecastVnd: hasBudget ? variance.varianceVsForecastVnd : null,
      utilizationActualPct: hasBudget ? variance.utilizationActualPct : null,
      utilizationCommittedPct: hasBudget ? variance.utilizationCommittedPct : null,
      utilizationForecastPct: hasBudget ? variance.utilizationForecastPct : null,
      status: hasBudget ? variance.status : 'no_budget',
      activeHeadcount: month0.activeHeadcount,
      committedOfferHeadcount: month0.committedOfferHeadcount,
      approvedHeadcount: params.approvedHeadcount,
    };
  };

  const scopeEmployerBurdenByKey = new Map<string, boolean>();
  scopeEmployerBurdenByKey.set('org:', startMonthOrgPlan.employerBurdenIncluded);

  const orgApprovedHeadcount = nonOverlappingStartYearOrgHcLines.reduce(
    (acc, hc) => acc + hc.approved_headcount,
    0,
  );
  const orgRunActual0 = computeRunActualForMonth(startMonth, startMonthOrgPlan.employerBurdenIncluded);
  const currentMonthVariance = buildScopeVariance({
    scopeType: 'org',
    scopeId: null,
    scopeName: entityRow?.name ?? 'Organization',
    month0: orgProjection.months[0]!,
    plan: startMonthOrgPlan,
    runActual: orgRunActual0,
    approvedHeadcount: orgApprovedHeadcount,
  });

  // Department splits (auto-omitted when 0 active departments exist).
  const departmentSplits: HrBudgetScopeVariance[] = [];
  if (activeDepts.length > 0) {
    for (const dept of activeDepts) {
      const deptPlan = resolveScopePlanForMonth(plansRaw, 'department', dept.id, startMonth, minorUnits);
      scopeEmployerBurdenByKey.set(`department:${dept.id}`, deptPlan.employerBurdenIncluded);
      const deptEmployees = scopedEmployees.filter((e) => e.departmentId === dept.id);
      const deptOffers = scopedOffers.filter((o) => o.departmentId === dept.id);
      const deptPlanned = scopedPlannedHires.filter((h) => h.departmentId === dept.id);
      const deptProj = projectPayrollCashOutflow({
        startMonth,
        horizonMonths: 3,
        activeEmployees: deptEmployees.map((e) => e.forecast),
        committedOffers: deptOffers.map((o) => o.forecast),
        plannedHires: deptPlanned.map((h) => h.forecast),
        includeTetAccrual: false,
        includeUnionFee,
        localizationPack,
        currency,
      });
      const deptApproved = headcountLinesRaw
        .filter((hc) => hc.fiscal_year === fiscalYear && hc.department_id === dept.id)
        .reduce((acc, hc) => acc + hc.approved_headcount, 0);
      const deptActual0 = computeRunActualForMonth(startMonth, deptPlan.employerBurdenIncluded, {
        departmentId: dept.id,
      });
      departmentSplits.push(
        buildScopeVariance({
          scopeType: 'department',
          scopeId: dept.id,
          scopeName: dept.name,
          month0: deptProj.months[0]!,
          plan: deptPlan,
          runActual: deptActual0,
          approvedHeadcount: deptApproved,
        }),
      );
    }
  }

  // Branch splits (auto-omitted when 0 active work locations exist).
  const branchSplits: HrBudgetScopeVariance[] = [];
  if (activeLocs.length > 0) {
    for (const loc of activeLocs) {
      const locPlan = resolveScopePlanForMonth(plansRaw, 'work_location', loc.id, startMonth, minorUnits);
      scopeEmployerBurdenByKey.set(`work_location:${loc.id}`, locPlan.employerBurdenIncluded);
      const locEmployees = scopedEmployees.filter((e) => e.workLocationId === loc.id);
      const locOffers = scopedOffers.filter((o) => o.workLocationId === loc.id);
      const locPlanned = scopedPlannedHires.filter((h) => h.workLocationId === loc.id);
      const locProj = projectPayrollCashOutflow({
        startMonth,
        horizonMonths: 3,
        activeEmployees: locEmployees.map((e) => e.forecast),
        committedOffers: locOffers.map((o) => o.forecast),
        plannedHires: locPlanned.map((h) => h.forecast),
        includeTetAccrual: false,
        includeUnionFee,
        localizationPack,
        currency,
      });
      const locApproved = headcountLinesRaw
        .filter((hc) => hc.fiscal_year === fiscalYear && hc.work_location_id === loc.id)
        .reduce((acc, hc) => acc + hc.approved_headcount, 0);
      const locActual0 = computeRunActualForMonth(startMonth, locPlan.employerBurdenIncluded, {
        workLocationId: loc.id,
      });
      branchSplits.push(
        buildScopeVariance({
          scopeType: 'work_location',
          scopeId: loc.id,
          scopeName: loc.name,
          month0: locProj.months[0]!,
          plan: locPlan,
          runActual: locActual0,
          approvedHeadcount: locApproved,
        }),
      );
    }
  }

  // Resolve revenue bridge (`finance_ledger` -> `manual_target` -> `unavailable`).
  const ledgerCurrentRev = financeData.monthlyRevenueByMonth.get(startMonth) ?? null;
  let revenueSource: HrBudgetRevenueSourceValue = 'unavailable';
  let monthlyRevenueVnd: string | null = null;
  let ytdRevenueVnd: string | null = null;

  if (financeData.financeAppEnabled && ledgerCurrentRev !== null && money(ledgerCurrentRev).greaterThan(ZERO)) {
    revenueSource = 'finance_ledger';
    monthlyRevenueVnd = ledgerCurrentRev;
    ytdRevenueVnd = financeData.ytdLedgerRevenueVnd ?? ledgerCurrentRev;
  } else if (
    startMonthOrgPlan.monthlyTargetRevenueVnd !== null &&
    money(startMonthOrgPlan.monthlyTargetRevenueVnd).greaterThan(ZERO)
  ) {
    revenueSource = 'manual_target';
    monthlyRevenueVnd = startMonthOrgPlan.monthlyTargetRevenueVnd;
    // True YTD manual target: sum monthly target revenue from January through startMonth.
    const startMonthNum = Number(startMonth.slice(5, 7));
    let manualYtd = ZERO;
    for (let m = 1; m <= startMonthNum; m += 1) {
      const ym = `${String(fiscalYear).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
      const mTarget = resolveScopePlanForMonth(plansRaw, 'org', null, ym, minorUnits).monthlyTargetRevenueVnd;
      if (mTarget !== null && money(mTarget).greaterThan(ZERO)) {
        manualYtd = manualYtd.plus(money(mTarget));
      }
    }
    ytdRevenueVnd = manualYtd.greaterThan(ZERO) ? fmt(manualYtd) : startMonthOrgPlan.monthlyTargetRevenueVnd;
  }

  const ratioResult =
    monthlyRevenueVnd !== null
      ? calculatePayrollRevenueRatio({
          payrollCostVnd: currentMonthVariance.actualPlusCommittedVnd,
          revenueVnd: monthlyRevenueVnd,
          targetPayrollPctOfRevenue: startMonthOrgPlan.targetPayrollPctOfRevenue,
          currency,
        })
      : null;

  // Compute 3-month prior baseline Payroll % of Revenue (paired denominator, consistent cost basis with startMonth).
  let priorRevSum = ZERO;
  let priorPairRevSum = ZERO;
  let priorPayrollSum = ZERO;
  let priorRevMonthsCount = 0;
  let priorPairMonthsCount = 0;
  for (const pm of prior3Months) {
    const pmPlan = resolveScopePlanForMonth(plansRaw, 'org', null, pm, minorUnits);
    const pmLedgerRev = financeData.financeAppEnabled
      ? (financeData.monthlyRevenueByMonth.get(pm) ?? null)
      : null;
    const pmRev =
      pmLedgerRev !== null && money(pmLedgerRev).greaterThan(ZERO)
        ? pmLedgerRev
        : pmPlan.monthlyTargetRevenueVnd;
    if (pmRev !== null && money(pmRev).greaterThan(ZERO)) {
      const pmRevDec = money(pmRev);
      priorRevSum = priorRevSum.plus(pmRevDec);
      priorRevMonthsCount += 1;
      const pmRun = computeRunActualForMonth(pm, startMonthOrgPlan.employerBurdenIncluded);
      if (pmRun.totalVnd !== null && money(pmRun.totalVnd).greaterThan(ZERO)) {
        priorPairRevSum = priorPairRevSum.plus(pmRevDec);
        priorPayrollSum = priorPayrollSum.plus(money(pmRun.totalVnd));
        priorPairMonthsCount += 1;
      }
    }
  }

  const prior3MonthAvgRevenueVnd =
    priorRevMonthsCount > 0 ? fmt(roundBudgetAmount(priorRevSum.div(priorRevMonthsCount), minorUnits)) : null;
  const prior3MonthAvgPayrollPct =
    priorPairMonthsCount > 0 && priorPairRevSum.greaterThan(ZERO)
      ? priorPayrollSum.times(PERCENT_SCALE).div(priorPairRevSum).toDecimalPlaces(2).toFixed(2)
      : null;
  const isUnfinishedCurrentMonthLedger =
    revenueSource === 'finance_ledger' && startMonth === currentVietnamMonth();
  const ratioSpikePp =
    !isUnfinishedCurrentMonthLedger &&
    ratioResult?.payrollPctOfRevenue !== null &&
    ratioResult?.payrollPctOfRevenue !== undefined &&
    prior3MonthAvgPayrollPct !== null
      ? money(ratioResult.payrollPctOfRevenue)
          .minus(money(prior3MonthAvgPayrollPct))
          .toDecimalPlaces(2)
          .toFixed(2)
      : null;

  // For an unfinished current month with live MTD ledger revenue, avoid false early-month target breaches
  // by evaluating exceedsTargetRatio against max(MTD ledger, monthly target, prior 3-month avg revenue).
  let exceedsTargetRatio = ratioResult?.exceedsTarget ?? false;
  if (isUnfinishedCurrentMonthLedger && exceedsTargetRatio && monthlyRevenueVnd !== null) {
    let refRev = money(monthlyRevenueVnd);
    if (
      startMonthOrgPlan.monthlyTargetRevenueVnd !== null &&
      money(startMonthOrgPlan.monthlyTargetRevenueVnd).greaterThan(refRev)
    ) {
      refRev = money(startMonthOrgPlan.monthlyTargetRevenueVnd);
    }
    if (prior3MonthAvgRevenueVnd !== null && money(prior3MonthAvgRevenueVnd).greaterThan(refRev)) {
      refRev = money(prior3MonthAvgRevenueVnd);
    }
    if (refRev.greaterThan(money(monthlyRevenueVnd))) {
      exceedsTargetRatio = calculatePayrollRevenueRatio({
        payrollCostVnd: currentMonthVariance.actualPlusCommittedVnd,
        revenueVnd: fmt(refRev),
        targetPayrollPctOfRevenue: startMonthOrgPlan.targetPayrollPctOfRevenue,
        currency,
      }).exceedsTarget;
    }
  }

  const revenueBridge: HrBudgetRevenueBridge = {
    revenueSource,
    financeAppEnabled: financeData.financeAppEnabled,
    monthlyRevenueVnd,
    ytdRevenueVnd,
    prior3MonthAvgRevenueVnd,
    cashBalanceVnd: financeData.cashBalanceVnd,
    payrollPctOfRevenue: ratioResult?.payrollPctOfRevenue ?? null,
    targetPayrollPctOfRevenue: startMonthOrgPlan.targetPayrollPctOfRevenue,
    variancePctPoints: ratioResult?.variancePctPoints ?? null,
    exceedsTargetRatio,
    prior3MonthAvgPayrollPct,
    ratioSpikePp,
  };

  // Detect 60-day cash cliffs across months[0..2].
  const month0 = orgProjection.months[0]!;
  const baselineMonthlyOutflow = money(month0.activeGrossVnd).plus(
    money(month0.activeEmployerBurdenVnd),
  );
  const cashCliffs60d: HrBudgetCashCliffMarker[] = [];

  const fallbackFutureRev = isUnfinishedCurrentMonthLedger
    ? prior3MonthAvgRevenueVnd
    : monthlyRevenueVnd;

  const enrichedMonths: HrBudgetForecastMonth[] = orgProjection.months.map((m, idx) => {
    const monthPlan = resolveScopePlanForMonth(plansRaw, 'org', null, m.month, minorUnits);
    const runActual = computeRunActualForMonth(m.month, monthPlan.employerBurdenIncluded);
    const mLedgerRev = financeData.financeAppEnabled
      ? (financeData.monthlyRevenueByMonth.get(m.month) ?? null)
      : null;
    const monthRev =
      mLedgerRev !== null && money(mLedgerRev).greaterThan(ZERO)
        ? mLedgerRev
        : monthPlan.monthlyTargetRevenueVnd ?? (idx === 0 ? monthlyRevenueVnd : fallbackFutureRev);
    const monthRatio =
      monthRev !== null && money(monthRev).greaterThan(ZERO)
        ? calculatePayrollRevenueRatio({
            payrollCostVnd: m.totalCashOutflowVnd,
            revenueVnd: monthRev,
            currency,
          }).payrollPctOfRevenue
        : null;
    const adjustedBudgetVarianceVnd =
      m.budgetCapVnd !== null && !monthPlan.employerBurdenIncluded
        ? fmt(
            money(m.budgetCapVnd).minus(money(m.totalGrossVnd).plus(money(m.tetPayoutCliffVnd))),
          )
        : m.budgetVarianceVnd;

    const reasons: HrBudgetCliffReasonValue[] = [];
    let isCashCliff60d = false;

    if (idx <= 2) {
      const outflow = money(m.totalCashOutflowVnd);
      const spike = outflow.minus(baselineMonthlyOutflow);
      const hasTetCliff = m.isTetPayoutMonth && money(m.tetPayoutCliffVnd).greaterThan(ZERO);
      const hasOfferJump =
        offerStartMonths.has(m.month) ||
        (idx > 0 && money(m.committedOfferGrossVnd).greaterThan(money(month0.committedOfferGrossVnd)));
      const hasRaiseJump =
        raiseMonths.has(m.month) ||
        (idx > 0 && money(m.activeGrossVnd).greaterThan(money(month0.activeGrossVnd)));
      const hasPlannedJump =
        (idx > 0 && money(m.plannedHireGrossVnd).greaterThan(money(month0.plannedHireGrossVnd))) ||
        (idx === 0 && money(m.plannedHireGrossVnd).greaterThan(ZERO));

      const pctSpike = baselineMonthlyOutflow.greaterThan(ZERO)
        ? spike.times(PERCENT_SCALE).div(baselineMonthlyOutflow)
        : null;

      const exceedsCliffThreshold =
        hasTetCliff ||
        (baselineMonthlyOutflow.greaterThan(ZERO) &&
          pctSpike !== null &&
          pctSpike.gte(CASH_CLIFF_SPIKE_PCT)) ||
        (baselineMonthlyOutflow.isZero() &&
          (tenantLocale.baseCurrency === 'VND'
            ? spike.gte(CASH_CLIFF_MIN_ZERO_BASE_VND)
            : spike.greaterThan(ZERO)));

      if (exceedsCliffThreshold) {
        if (hasTetCliff) reasons.push('tet_payout');
        if (hasOfferJump) reasons.push('committed_offers');
        if (hasRaiseJump) reasons.push('scheduled_raises');
        if (hasPlannedJump) reasons.push('planned_hires');
        if (reasons.length === 0) {
          reasons.push(money(m.plannedHireGrossVnd).greaterThan(ZERO) ? 'planned_hires' : 'committed_offers');
        }
        isCashCliff60d = true;
        cashCliffs60d.push({
          month: m.month,
          projectedOutflowVnd: m.totalCashOutflowVnd,
          baselineMonthlyOutflowVnd: fmt(baselineMonthlyOutflow),
          spikeVnd: fmt(spike.greaterThan(ZERO) ? spike : outflow),
          spikePct: pctSpike !== null ? pctSpike.toDecimalPlaces(2).toFixed(2) : null,
          reasons,
        });
      }
    }

    return {
      ...m,
      budgetVarianceVnd: adjustedBudgetVarianceVnd,
      actualPayrollVnd: runActual.totalVnd,
      actualRunStatus: runActual.status,
      revenueVnd: monthRev,
      payrollPctOfRevenue: monthRatio,
      isCashCliff60d,
      cliffReasons: reasons,
    };
  });

  const allScopes = [currentMonthVariance, ...departmentSplits, ...branchSplits];
  const overBudgetScopeCount = allScopes.filter((s) => s.status === 'over_budget').length;
  const nearCapScopeCount = allScopes.filter((s) => s.status === 'near_cap').length;

  const checks = buildBudgetDeterministicChecksLocal({
    orgStatus: currentMonthVariance.status,
    overBudgetScopeCount,
    nearCapScopeCount,
    utilizationCommittedPct: currentMonthVariance.utilizationCommittedPct,
    revenueBridge,
    cashCliffs60d,
  });

  // Collect forbidden PII / real entity / scope names for Ly brief prompt-leak defense.
  const forbiddenSet = new Set<string>();
  if (entityRow?.name && isSafeBudgetForbiddenTerm(entityRow.name)) {
    forbiddenSet.add(entityRow.name.trim());
  }
  for (const d of activeDepts) {
    if (isSafeScopeForbiddenTerm(d.name)) forbiddenSet.add(d.name.trim());
  }
  for (const l of activeLocs) {
    if (isSafeScopeForbiddenTerm(l.name)) forbiddenSet.add(l.name.trim());
  }
  for (const e of employees) {
    if (isSafeBudgetForbiddenTerm(e.display_name)) forbiddenSet.add(e.display_name.trim());
  }
  for (const p of plansRaw) {
    if (p.note && p.note.trim().length >= 4 && isSafeBudgetForbiddenTerm(p.note)) {
      forbiddenSet.add(p.note.trim());
    }
  }

  committedPipeline.sort((a, b) =>
    a.effectiveOn !== b.effectiveOn
      ? a.effectiveOn.localeCompare(b.effectiveOn)
      : a.itemKind.localeCompare(b.itemKind),
  );

  const orgBurdenActual0 = computeRunActualForMonth(startMonth, true);
  const orgActiveCashBurn =
    orgBurdenActual0.totalVnd !== null
      ? money(orgBurdenActual0.totalVnd)
      : money(month0.activeGrossVnd).plus(money(month0.activeEmployerBurdenVnd));
  const orgMonthlyCashBurnVnd = fmt(
    orgActiveCashBurn
      .plus(money(month0.committedOfferGrossVnd))
      .plus(money(month0.committedOfferEmployerBurdenVnd)),
  );

  const month0NonZeroEmployees: BudgetMonth0ContributorRef[] = scopedEmployees
    .filter((se) => {
      const f = se.forecast;
      if (f.endedOn != null && f.endedOn < startMonthFirstDay) return false;
      if (f.startOn != null && f.startOn > startMonthLastDay) return false;
      const mayHaveNonZero =
        money(f.monthlyGrossVnd).greaterThan(ZERO) ||
        (f.probationMonthlyGrossVnd != null && money(f.probationMonthlyGrossVnd).greaterThan(ZERO)) ||
        (f.scheduledRaises ?? []).some(
          (r) => r.effectiveOn <= startMonthLastDay && money(r.newMonthlyGrossVnd).greaterThan(ZERO),
        );
      if (!mayHaveNonZero) return false;
      const empProj = projectPayrollCashOutflow({
        startMonth,
        horizonMonths: 3,
        activeEmployees: [f],
        committedOffers: [],
        plannedHires: [],
        includeTetAccrual: false,
        includeUnionFee,
        localizationPack,
        currency,
      });
      const m0 = empProj.months[0]!;
      return money(m0.activeGrossVnd).plus(money(m0.activeEmployerBurdenVnd)).greaterThan(ZERO);
    })
    .map((se) => ({
      id: se.forecast.id,
      departmentId: se.departmentId,
      workLocationId: se.workLocationId,
    }));

  const month0Runs = runsByMonth.get(startMonth) ?? [];
  const month0LockedRuns = month0Runs.filter((r) =>
    (LOCKED_RUN_STATUSES as readonly string[]).includes(r.status),
  );
  const month0DraftRuns = month0Runs.filter((r) => r.status === 'draft');
  const month0ChosenRuns = month0LockedRuns.length > 0 ? month0LockedRuns : month0DraftRuns;
  const month0LineAcc = new Map<
    string,
    {
      employeeId: string;
      departmentId: string | null;
      workLocationId: string | null;
      gross: ReturnType<typeof money>;
      cost: ReturnType<typeof money>;
    }
  >();
  for (const run of month0ChosenRuns) {
    for (const line of linesByRun.get(run.id) ?? []) {
      if (line.status === 'refused') continue;
      const key = `${line.employee_id}::${line.department_id ?? ''}::${line.home_location_id ?? ''}`;
      let acc = month0LineAcc.get(key);
      if (!acc) {
        acc = {
          employeeId: line.employee_id,
          departmentId: line.department_id,
          workLocationId: line.home_location_id,
          gross: ZERO,
          cost: ZERO,
        };
        month0LineAcc.set(key, acc);
      }
      if (line.gross !== null) acc.gross = acc.gross.plus(money(line.gross));
      const costVal = line.employer_cost ?? line.gross;
      if (costVal !== null) acc.cost = acc.cost.plus(money(costVal));
    }
  }
  const month0RunLineContributors: BudgetMonth0RunLineContributorRef[] = [
    ...month0LineAcc.values(),
  ].map((acc) => ({
    employeeId: acc.employeeId,
    departmentId: acc.departmentId,
    workLocationId: acc.workLocationId,
    hasNonZeroGross: !acc.gross.isZero(),
    hasNonZeroCost: !acc.cost.isZero(),
  }));

  return {
    legalEntityName: entityRow?.name ?? legalEntityId,
    forbiddenTerms: [...forbiddenSet].slice(0, 300),
    orgMonthlyCashBurnVnd,
    scopeEmployerBurdenByKey,
    resolveWorkLocationIdForLabel: resolveOfferWorkLocationId,
    month0NonZeroEmployees,
    month0NonZeroOffers,
    month0RunLineContributors,
    horizonCliffContributorsByMonthKind,
    horizonCliffContributorsByKind,
    result: {
      legalEntityId,
      fiscalYear,
      startMonth,
      horizonMonths,
      currency,
      localizationPack,
      revenueBridge,
      currentMonthVariance,
      departmentSplits,
      branchSplits,
      hasDepartments: activeDepts.length > 0,
      hasBranches: activeLocs.length > 0,
      months: enrichedMonths,
      totals: orgProjection.totals,
      cashCliffs60d,
      committedPipeline,
      checks,
      hasCommentaryRules: orgProjection.hasCommentaryRules,
    },
  };
}

// ============================================================================
// Stage 37 Content-Free Budget Alert Emitters (Zero VND, Zero Employee PII)
// ============================================================================

async function maybeEmitPayrollBudgetOverrunAlert(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'actor' | 'role' | 'query' | 'reviserOf' | 'agent' | 'emit'>,
  saved: RawBudgetPlanRow,
): Promise<void> {
  if (saved.status !== 'active') return;
  const tenantLocale = await readBudgetTenantLocale(ctx.trx, ctx.orgId);
  const minorUnits = payrollCurrencyMinorUnits(tenantLocale.baseCurrency);
  const capMonthly =
    saved.period_month !== null
      ? roundBudgetAmount(money(saved.payroll_cap_vnd), minorUnits)
      : roundBudgetAmount(money(saved.payroll_cap_vnd).div(MONTHS_PER_YEAR), minorUnits);
  if (!capMonthly.greaterThan(ZERO)) return;

  const todayMonth = currentVietnamMonth();
  const todayYear = Number(todayMonth.slice(0, 4));
  let checkMonth: string;
  if (saved.period_month !== null) {
    checkMonth = saved.period_month;
  } else if (saved.fiscal_year === todayYear) {
    checkMonth = todayMonth;
  } else if (saved.fiscal_year > todayYear) {
    checkMonth = `${String(saved.fiscal_year).padStart(4, '0')}-01`;
  } else {
    return;
  }
  let computed: ComputedBudgetForecastInternal;
  try {
    computed = await computeBudgetForecastSnapshot(ctx, {
      legalEntityId: saved.legal_entity_id,
      startMonth: checkMonth,
      horizonMonths: 3,
      includeTetAccrual: false,
      includePendingOffers: true,
      includePlannedHeadcount: false,
      skipFinanceBridge: true,
    });
  } catch (error) {
    if (
      error instanceof PayrollRefusedError ||
      (error instanceof DomainError && error.code === 'HR_BUDGET_RULE_UNAVAILABLE')
    ) {
      return;
    }
    throw error;
  }

  const matchedScope =
    saved.scope_type === 'department' && saved.department_id
      ? computed.result.departmentSplits.find((d) => d.scopeId === saved.department_id)
      : saved.scope_type === 'work_location' && saved.work_location_id
        ? computed.result.branchSplits.find((b) => b.scopeId === saved.work_location_id)
        : computed.result.currentMonthVariance;

  if (matchedScope?.status === 'over_budget') {
    await ctx.emit('hr.approval.waiting', {
      requestKind: 'payroll_budget_overrun',
      requestId: saved.id,
      legalEntityId: saved.legal_entity_id,
    });
  }
}

async function maybeEmitHiringBudgetAlert(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'emit'>,
  saved: RawHeadcountLineRow,
): Promise<void> {
  if (saved.status !== 'active') return;

  let linesQ = ctx.trx
    .selectFrom('ludy_hr.headcount_budget_line')
    .select(sql<number>`COALESCE(SUM(approved_headcount), 0)::int`.as('approved_total'))
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', saved.legal_entity_id)
    .where('fiscal_year', '=', saved.fiscal_year)
    .where('scope_type', '=', saved.scope_type)
    .where('status', '=', 'active');
  let empQ = ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(sql<number>`COUNT(*)::int`.as('active_total'))
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', saved.legal_entity_id)
    .where('erased_at', 'is', null)
    .where('status', '=', 'active');
  let openQ = ctx.trx
    .selectFrom('ludy_hr.job_opening')
    .select(sql<number>`COUNT(*)::int`.as('open_total'))
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', saved.legal_entity_id)
    .where('status', '=', 'open');

  if (saved.scope_type === 'department' && saved.department_id) {
    linesQ = linesQ.where('department_id', '=', saved.department_id);
    empQ = empQ.where('department_id', '=', saved.department_id);
    openQ = openQ.where('department_id', '=', saved.department_id);
  } else if (saved.scope_type === 'work_location' && saved.work_location_id) {
    linesQ = linesQ.where('work_location_id', '=', saved.work_location_id);
    empQ = empQ.where('home_location_id', '=', saved.work_location_id);
  } else {
    linesQ = linesQ.where('department_id', 'is', null).where('work_location_id', 'is', null);
  }

  const [linesAgg, empAgg, openTotal] = await Promise.all([
    linesQ.executeTakeFirst(),
    empQ.executeTakeFirst(),
    saved.scope_type === 'work_location' && saved.work_location_id
      ? countOpenJobOpeningsForWorkLocation(
          ctx.trx,
          ctx.orgId,
          saved.legal_entity_id,
          saved.work_location_id,
        )
      : openQ.executeTakeFirst().then((r) => Number(r?.open_total ?? 0)),
  ]);
  const approvedTotal = Number(linesAgg?.approved_total ?? 0);
  const activeTotal = Number(empAgg?.active_total ?? 0);

  if (activeTotal + openTotal > approvedTotal) {
    let departmentManagerUserId: string | null = null;
    let branchManagerUserId: string | null = null;
    if (saved.department_id) {
      const dept = await ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['manager_user_id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', saved.department_id)
        .executeTakeFirst();
      if (dept && dept.archived_at === null && dept.manager_user_id) {
        departmentManagerUserId = dept.manager_user_id;
      }
    }
    if (saved.work_location_id) {
      const loc = await ctx.trx
        .selectFrom('ludy_hr.work_location')
        .select(['manager_user_id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', saved.work_location_id)
        .executeTakeFirst();
      if (loc && loc.archived_at === null && loc.manager_user_id) {
        branchManagerUserId = loc.manager_user_id;
      }
    }
    await ctx.emit('hr.approval.waiting', {
      requestKind: 'hiring_budget_alert',
      requestId: saved.id,
      legalEntityId: saved.legal_entity_id,
      ...(departmentManagerUserId !== null ? { departmentManagerUserId } : {}),
      ...(branchManagerUserId !== null ? { branchManagerUserId } : {}),
    });
  }
}

// ============================================================================
// Forecast, "+1 Hire" Simulator & Non-Blocking Advisory Check Queries
// ============================================================================

export const budgetForecastGet = defineQuery({
  name: 'hr.budget.forecast.get',
  input: zHrBudgetForecastGet,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrBudgetForecastResult> => {
    userOf(ctx.actor);
    const computed = await computeBudgetForecastSnapshot(ctx, input);
    return computed.result;
  },
});

export const budgetSimulateHire = defineQuery({
  name: 'hr.budget.simulate_hire',
  input: zHrBudgetSimulateHire,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrBudgetSimulateHireResult> => {
    userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);
    const month = input.month ?? currentVietnamMonth();
    const departmentId = input.departmentId ?? null;
    const workLocationId = input.workLocationId ?? null;
    if (departmentId !== null && workLocationId !== null) {
      throw scopeInvalid('Chỉ chọn phòng ban hoặc chi nhánh khi mô phỏng tuyển thêm');
    }
    if (departmentId !== null) {
      await assertActiveDepartment(ctx.trx, ctx.orgId, legalEntityId, departmentId);
    }
    if (workLocationId !== null) {
      await assertActiveWorkLocation(ctx.trx, ctx.orgId, legalEntityId, workLocationId);
    }
    const scopeType: HrBudgetScopeTypeValue =
      departmentId !== null
        ? 'department'
        : workLocationId !== null
          ? 'work_location'
          : 'org';

    const computed = await computeBudgetForecastSnapshot(ctx, {
      legalEntityId,
      startMonth: month,
      horizonMonths: 3,
      includeTetAccrual: input.includeTetAccrual,
      includeUnionFee: input.includeUnionFee,
      includePendingOffers: true,
      includePlannedHeadcount: false,
    });

    const rawScopeVariance =
      scopeType === 'department'
        ? computed.result.departmentSplits.find((d) => d.scopeId === departmentId) ??
          computed.result.currentMonthVariance
        : scopeType === 'work_location'
          ? computed.result.branchSplits.find((b) => b.scopeId === workLocationId) ??
            computed.result.currentMonthVariance
          : computed.result.currentMonthVariance;

    // When a department/branch has no cap of its own, fall back to the org cap and org burden basis
    // so a hire that breaks the company-wide cap never hides behind a null scope cap.
    const fellBackToOrg =
      scopeType !== 'org' &&
      rawScopeVariance.budgetCapVnd === null &&
      computed.result.currentMonthVariance.budgetCapVnd !== null;
    const effectiveScopeType: HrBudgetScopeTypeValue = fellBackToOrg ? 'org' : scopeType;
    const scopeVariance = fellBackToOrg
      ? computed.result.currentMonthVariance
      : rawScopeVariance;

    const currency = computed.result.currency ?? 'VND';
    const localizationPack = computed.result.localizationPack ?? 'vn';
    const isGlobal = localizationPack === 'global';
    const minorUnits = payrollCurrencyMinorUnits(currency);
    const fmt = (val: ReturnType<typeof money>) => fmtBudgetAmount(val, minorUnits);

    let cashReserveSource: HrBudgetCashReserveSourceValue = 'unavailable';
    let cashReserveVnd: string | null = null;
    let nonNegativeReserveForRunway: string | null = null;

    if (input.manualCashReserveVnd !== undefined && input.manualCashReserveVnd !== null) {
      cashReserveSource = 'manual_override';
      cashReserveVnd = fmt(money(input.manualCashReserveVnd));
      nonNegativeReserveForRunway = cashReserveVnd;
    } else if (
      computed.result.revenueBridge.financeAppEnabled &&
      computed.result.revenueBridge.cashBalanceVnd !== null
    ) {
      cashReserveSource = 'finance_ledger';
      cashReserveVnd = computed.result.revenueBridge.cashBalanceVnd;
      const cashDec = money(cashReserveVnd);
      nonNegativeReserveForRunway = cashDec.isNegative() ? '0' : fmt(cashDec);
    }

    const scopeKey =
      effectiveScopeType === 'org'
        ? 'org:'
        : `${effectiveScopeType}:${departmentId ?? workLocationId ?? ''}`;
    const scopeEmployerBurdenIncluded = computed.scopeEmployerBurdenByKey.get(scopeKey) ?? !isGlobal;

    // Always compute entity cash runway on entity-wide burden-inclusive payroll burn (never department-only burn).
    let sim: ReturnType<typeof simulateHireImpact>;
    try {
      sim = simulateHireImpact({
        month,
        monthlyGrossVnd: input.monthlyGrossVnd,
        count: input.count,
        region: input.region,
        insured: isGlobal ? false : input.insured,
        isForeign: input.isForeign,
        includeUnionFee: isGlobal ? false : input.includeUnionFee,
        includeTetAccrual: isGlobal ? false : input.includeTetAccrual,
        currentMonthlyPayrollCostVnd: computed.orgMonthlyCashBurnVnd,
        monthlyBudgetCapVnd: scopeVariance.budgetCapVnd,
        ...(input.currentMonthlyOtherBurnVnd !== undefined
          ? { currentMonthlyOtherBurnVnd: input.currentMonthlyOtherBurnVnd }
          : {}),
        cashReserveVnd: nonNegativeReserveForRunway,
        localizationPack,
        currency,
      });
    } catch (error) {
      if (error instanceof PayrollRefusedError && error.code === 'no_rule_in_force') {
        throw budgetRuleUnavailable();
      }
      throw error;
    }

    // Compute scope budget variance on the scope plan's exact basis (burden-inclusive or gross-only).
    const scopeBaseline = money(scopeVariance.actualPlusCommittedVnd);
    const scopeIncremental = scopeEmployerBurdenIncluded
      ? money(sim.incrementalMonthlyCashCostVnd)
      : money(sim.perHireMonthlyGrossVnd).times(sim.count);
    const scopeProjected = scopeBaseline.plus(scopeIncremental);
    const scopeCap = scopeVariance.budgetCapVnd !== null ? money(scopeVariance.budgetCapVnd) : null;
    const budgetVarianceBeforeVnd = scopeCap !== null ? fmt(scopeCap.minus(scopeBaseline)) : null;
    const budgetVarianceAfterVnd = scopeCap !== null ? fmt(scopeCap.minus(scopeProjected)) : null;
    const exceedsBudget = scopeCap !== null && scopeCap.minus(scopeProjected).isNegative();

    return {
      legalEntityId,
      month,
      currency,
      localizationPack,
      scopeType: effectiveScopeType,
      cashReserveSource,
      cashReserveVnd,
      currentMonthlyPayrollCostVnd: scopeVariance.actualPlusCommittedVnd,
      simulation: {
        count: sim.count,
        perHireMonthlyGrossVnd: sim.perHireMonthlyGrossVnd,
        perHireEmployerBurdenVnd: sim.perHireEmployerBurdenVnd,
        perHireTetAccrualVnd: sim.perHireTetAccrualVnd,
        perHireMonthlyCashCostVnd: sim.perHireMonthlyCashCostVnd,
        perHireMonthlyAccruedCostVnd: sim.perHireMonthlyAccruedCostVnd,
        incrementalMonthlyCashCostVnd: sim.incrementalMonthlyCashCostVnd,
        incrementalMonthlyAccruedCostVnd: sim.incrementalMonthlyAccruedCostVnd,
        incrementalAnnualCashCostVnd: sim.incrementalAnnualCashCostVnd,
        projectedMonthlyPayrollCostVnd: fmt(scopeProjected),
        monthlyBudgetCapVnd: scopeVariance.budgetCapVnd,
        budgetVarianceBeforeVnd,
        budgetVarianceAfterVnd,
        exceedsBudget,
        runwayMonthsBefore: sim.runwayMonthsBefore,
        runwayMonthsAfter: sim.runwayMonthsAfter,
        runwayDeltaMonths: sim.runwayDeltaMonths,
        employerInsuranceTotalVnd: sim.burdenBreakdown.employerInsuranceTotalVnd,
        unionFeeEmployerVnd: sim.burdenBreakdown.unionFeeEmployerVnd,
        effectiveBurdenRatePct: sim.burdenBreakdown.effectiveBurdenRatePct,
      },
    };
  },
});

export const budgetAdvisoryCheck = defineQuery({
  name: 'hr.budget.advisory_check',
  input: zHrBudgetAdvisoryCheck,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrBudgetAdvisoryCheckResult> => {
    userOf(ctx.actor);
    let month = input.month ?? currentVietnamMonth();
    let departmentId = input.departmentId ?? null;
    const workLocationId = input.workLocationId ?? null;
    let region: Region = input.region;
    let openingRow:
      | {
          id: string;
          legal_entity_id: string;
          department_id: string | null;
          work_location: string | null;
          region: string;
          budget_min_wage: string | null;
          budget_max_wage: string | null;
          status: string;
        }
      | undefined;
    let runRow:
      | {
          id: string;
          legal_entity_id: string;
          month: string;
          status: string;
        }
      | undefined;

    let legalEntityId: string;

    if (input.targetKind === 'job_opening' && input.jobOpeningId) {
      openingRow = await ctx.trx
        .selectFrom('ludy_hr.job_opening')
        .select([
          'id',
          'legal_entity_id',
          'department_id',
          'work_location',
          'region',
          'budget_min_wage',
          'budget_max_wage',
          'status',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.jobOpeningId)
        .executeTakeFirst();
      if (!openingRow) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tin tuyển dụng này');
      }
      legalEntityId = openingRow.legal_entity_id;
      await assertLegalEntityAllowed(ctx, legalEntityId);
      if (departmentId === null) departmentId = openingRow.department_id;
      region = normalizeRegion(openingRow.region);
    } else if (input.targetKind === 'payroll_run' && input.payrollRunId) {
      runRow = await ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'legal_entity_id', 'month', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.payrollRunId)
        .executeTakeFirst();
      if (!runRow) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy kỳ lương này');
      }
      legalEntityId = runRow.legal_entity_id;
      await assertLegalEntityAllowed(ctx, legalEntityId);
      month = runRow.month;
    } else {
      legalEntityId = await resolveEntity(ctx, input.legalEntityId);
      await assertLegalEntityAllowed(ctx, legalEntityId);
    }

    const fiscalYear = Number(month.slice(0, 4));
    const [plansRaw, hcLinesRaw, computed] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.payroll_budget_plan')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('fiscal_year', '=', fiscalYear)
        .where('status', '=', 'active')
        .execute() as Promise<RawBudgetPlanRow[]>,
      ctx.trx
        .selectFrom('ludy_hr.headcount_budget_line')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('fiscal_year', '=', fiscalYear)
        .where('status', '=', 'active')
        .execute() as Promise<RawHeadcountLineRow[]>,
      computeBudgetForecastSnapshot(ctx, {
        legalEntityId,
        startMonth: month,
        horizonMonths: 3,
        includeTetAccrual: false,
        includePendingOffers: true,
        includePlannedHeadcount: false,
        skipFinanceBridge: true,
      }),
    ]);
    const minorUnits = payrollCurrencyMinorUnits(computed.result.currency ?? 'VND');

    // Prefer department/branch plan when configured for that scope, else fall back to org plan.
    const deptPlan =
      departmentId !== null
        ? resolveScopePlanForMonth(plansRaw, 'department', departmentId, month, minorUnits)
        : null;
    const locPlan =
      workLocationId !== null
        ? resolveScopePlanForMonth(plansRaw, 'work_location', workLocationId, month, minorUnits)
        : null;
    const orgPlan = resolveScopePlanForMonth(plansRaw, 'org', null, month, minorUnits);

    const matchedDeptSplit =
      departmentId !== null
        ? computed.result.departmentSplits.find((d) => d.scopeId === departmentId)
        : undefined;
    const matchedLocSplit =
      workLocationId !== null
        ? computed.result.branchSplits.find((b) => b.scopeId === workLocationId)
        : undefined;

    const useDeptBudget =
      deptPlan !== null &&
      deptPlan.monthlyCapVnd !== null &&
      money(deptPlan.monthlyCapVnd).greaterThan(ZERO) &&
      matchedDeptSplit !== undefined;
    const useLocBudget =
      !useDeptBudget &&
      locPlan !== null &&
      locPlan.monthlyCapVnd !== null &&
      money(locPlan.monthlyCapVnd).greaterThan(ZERO) &&
      matchedLocSplit !== undefined;
    const effectivePlan = useDeptBudget ? deptPlan! : useLocBudget ? locPlan! : orgPlan;

    const effectiveScopeVariance = useDeptBudget
      ? matchedDeptSplit!
      : useLocBudget
        ? matchedLocSplit!
        : computed.result.currentMonthVariance;

    let currentCommittedPayroll = money(effectiveScopeVariance.actualPlusCommittedVnd);
    let proposedIncrementalCost = ZERO;
    let proposedHeadcountDelta = 0;

    if (input.targetKind === 'job_opening') {
      const unitGrossRaw =
        input.proposedMonthlyGrossVnd ??
        openingRow?.budget_max_wage ??
        openingRow?.budget_min_wage ??
        '0';
      const unitGross = roundBudgetAmount(money(unitGrossRaw), minorUnits);
      // Only subtract live offers already counted inside the chosen baseline
      // (dept splits include offers for that department; branch splits include offers matched to that work location).
      const baselineIncludesOpeningOffers = useDeptBudget
        ? openingRow !== undefined && openingRow.department_id === departmentId
        : useLocBudget
          ? openingRow !== undefined &&
            computed.resolveWorkLocationIdForLabel(openingRow.work_location) === workLocationId
          : true;
      let alreadyCountedOffersForOpening = 0;
      if (openingRow && baselineIncludesOpeningOffers) {
        const offerAgg = await ctx.trx
          .selectFrom('ludy_hr.job_offer as jo')
          .innerJoin('ludy_hr.candidate as c', (j) =>
            j.onRef('c.org_id', '=', 'jo.org_id').onRef('c.id', '=', 'jo.candidate_id'),
          )
          .select(sql<number>`COUNT(DISTINCT jo.candidate_id)::int`.as('total'))
          .where('jo.org_id', '=', ctx.orgId)
          .where('jo.legal_entity_id', '=', legalEntityId)
          .where('jo.opening_id', '=', openingRow.id)
          .where('jo.status', 'in', ['accepted', 'approved', 'sent'])
          .where((eb) =>
            eb.or([
              eb('jo.status', '=', 'accepted'),
              eb('jo.expires_on', 'is', null),
              eb('jo.expires_on', '>=', vietnamToday()),
            ]),
          )
          .where('jo.start_on', '<=', monthEndDate(month))
          .where('c.hired_employee_id', 'is', null)
          .where('c.stage', 'not in', ['rejected', 'hired'])
          .where('c.erased_at', 'is', null)
          .executeTakeFirst();
        alreadyCountedOffersForOpening = Number(offerAgg?.total ?? 0);
      }
      const incrementalHeadcountForCost = Math.max(
        0,
        input.proposedHeadcount - alreadyCountedOffersForOpening,
      );
      if (unitGross.greaterThan(ZERO) && incrementalHeadcountForCost > 0) {
        let unitCost = unitGross;
        if (effectivePlan.employerBurdenIncluded) {
          try {
            const advCurrency = computed.result.currency ?? 'VND';
            const advPack = computed.result.localizationPack ?? 'vn';
            const burden = calculateEmployerStatutoryBurden({
              month,
              monthlyGrossVnd: fmtBudgetAmount(unitGross, payrollCurrencyMinorUnits(advCurrency)),
              region,
              insured: advPack !== 'global',
              includeUnionFee: advPack !== 'global',
              localizationPack: advPack,
              currency: advCurrency,
            });
            unitCost = money(burden.employerTotalCostVnd);
          } catch (error) {
            if (error instanceof PayrollRefusedError && error.code === 'no_rule_in_force') {
              throw budgetRuleUnavailable();
            }
            throw error;
          }
        }
        proposedIncrementalCost = unitCost.times(incrementalHeadcountForCost);
      }
      proposedHeadcountDelta = input.proposedHeadcount;
    } else if (runRow) {
      let runLinesQ = ctx.trx
        .selectFrom('ludy_hr.payroll_line as pl')
        .innerJoin('ludy_hr.payroll_employee as e', (j) =>
          j.onRef('e.org_id', '=', 'pl.org_id').onRef('e.id', '=', 'pl.employee_id'),
        )
        .select(['pl.kind', 'pl.status', 'pl.gross', 'pl.employer_cost'])
        .where('pl.org_id', '=', ctx.orgId)
        .where('pl.legal_entity_id', '=', legalEntityId)
        .where('pl.run_id', '=', runRow.id);
      if (useDeptBudget && departmentId) {
        runLinesQ = runLinesQ.where('e.department_id', '=', departmentId);
      } else if (useLocBudget && workLocationId) {
        runLinesQ = runLinesQ.where('e.home_location_id', '=', workLocationId);
      }
      const lines = await runLinesQ.execute();
      let runTotal = ZERO;
      let hasRefusedPayLine = false;
      let hasCalculatedPayLine = false;
      for (const l of lines) {
        if (l.status === 'refused') {
          if (l.kind === 'pay') hasRefusedPayLine = true;
          continue;
        }
        if (l.kind === 'pay') hasCalculatedPayLine = true;
        const amt = effectivePlan.employerBurdenIncluded ? l.employer_cost ?? l.gross : l.gross;
        if (amt !== null) runTotal = runTotal.plus(money(amt));
      }
      // For incomplete draft runs with refused/missing pay lines, keep the scope's active run-rate baseline.
      // For complete runs, replace only the actual-payroll portion with runTotal while keeping committed offers.
      if (!(runRow.status === 'draft' && (hasRefusedPayLine || !hasCalculatedPayLine))) {
        const committedOffersPart = effectiveScopeVariance
          ? money(effectiveScopeVariance.committedOffersVnd)
          : ZERO;
        currentCommittedPayroll = (runTotal.isNegative() ? ZERO : runTotal).plus(
          committedOffersPart,
        );
      }
    }

    const projectedTotal = currentCommittedPayroll.plus(proposedIncrementalCost);
    const hasConfiguredBudget =
      effectivePlan.monthlyCapVnd !== null && money(effectivePlan.monthlyCapVnd).greaterThan(ZERO);
    const cap = hasConfiguredBudget ? money(effectivePlan.monthlyCapVnd!) : null;
    const variance = cap !== null ? cap.minus(projectedTotal) : null;
    const utilizationPct =
      cap !== null
        ? projectedTotal.times(PERCENT_SCALE).div(cap).toDecimalPlaces(2).toFixed(2)
        : null;
    const exceedsPayrollCap = variance !== null && variance.isNegative();
    const nearPayrollCap =
      !exceedsPayrollCap &&
      utilizationPct !== null &&
      money(utilizationPct).gte(NEAR_CAP_THRESHOLD_PCT);

    // Evaluate headcount slots strictly for the matching scope (org-only fallback, never mixing arbitrary dept/branch lines).
    const hcUsesDept =
      departmentId !== null && hcLinesRaw.some((l) => l.department_id === departmentId);
    const hcUsesLoc =
      !hcUsesDept &&
      workLocationId !== null &&
      hcLinesRaw.some((l) => l.work_location_id === workLocationId);
    const scopedHcLines = hcUsesDept
      ? hcLinesRaw.filter((l) => l.department_id === departmentId)
      : hcUsesLoc
        ? hcLinesRaw.filter((l) => l.work_location_id === workLocationId)
        : hcLinesRaw.filter((l) => l.scope_type === 'org');
    const hasConfiguredHeadcount = scopedHcLines.length > 0;
    const approvedHeadcount = scopedHcLines.reduce((acc, l) => acc + l.approved_headcount, 0);

    let empCountQ = ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(sql<number>`COUNT(*)::int`.as('total'))
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('erased_at', 'is', null)
      .where('status', '=', 'active');
    let openCountQ = ctx.trx
      .selectFrom('ludy_hr.job_opening')
      .select(sql<number>`COUNT(*)::int`.as('total'))
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('status', '=', 'open');

    if (hcUsesDept && departmentId) {
      empCountQ = empCountQ.where('department_id', '=', departmentId);
      openCountQ = openCountQ.where('department_id', '=', departmentId);
    } else if (hcUsesLoc && workLocationId) {
      empCountQ = empCountQ.where('home_location_id', '=', workLocationId);
    }

    const [empCountRow, openJobOpeningCount, locMeta] = await Promise.all([
      empCountQ.executeTakeFirst(),
      hcUsesLoc && workLocationId
        ? countOpenJobOpeningsForWorkLocation(ctx.trx, ctx.orgId, legalEntityId, workLocationId)
        : openCountQ.executeTakeFirst().then((r) => Number(r?.total ?? 0)),
      hcUsesLoc && workLocationId
        ? ctx.trx
            .selectFrom('ludy_hr.work_location')
            .select(['name', 'code'])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', legalEntityId)
            .where('id', '=', workLocationId)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);
    const activeHeadcount = Number(empCountRow?.total ?? 0);

    // Only subtract 1 from proposedHeadcountDelta when this open job_opening was actually counted in openJobOpeningCount.
    if (input.targetKind === 'job_opening' && openingRow?.status === 'open') {
      const openingLocTrimmed = openingRow.work_location?.trim().toLowerCase() ?? '';
      const openingCountedInScope = hcUsesDept
        ? openingRow.department_id === departmentId
        : hcUsesLoc
          ? openingLocTrimmed.length > 0 &&
            locMeta !== undefined &&
            (openingLocTrimmed === locMeta.name.trim().toLowerCase() ||
              openingLocTrimmed === locMeta.code.trim().toLowerCase())
          : true;
      if (openingCountedInScope) {
        proposedHeadcountDelta = Math.max(0, input.proposedHeadcount - 1);
      }
    }
    const remainingSlotsBefore = hasConfiguredHeadcount
      ? approvedHeadcount - activeHeadcount - openJobOpeningCount
      : 0;
    const remainingSlotsAfter = hasConfiguredHeadcount
      ? remainingSlotsBefore - proposedHeadcountDelta
      : 0;
    // Recruiting headcount-slot limits apply to hiring (`job_opening`), never flagging a payroll run as over-budget.
    const checkHeadcountLimits = input.targetKind === 'job_opening';
    const exceedsHeadcountPlan =
      checkHeadcountLimits && hasConfiguredHeadcount && remainingSlotsAfter < 0;
    const headcountFull =
      checkHeadcountLimits &&
      hasConfiguredHeadcount &&
      !exceedsHeadcountPlan &&
      remainingSlotsAfter === 0;

    const reasons: HrBudgetAdvisoryReasonValue[] = [];
    if (exceedsPayrollCap) reasons.push('payroll_cap_exceeded');
    else if (nearPayrollCap) reasons.push('payroll_cap_near_limit');
    if (exceedsHeadcountPlan) reasons.push('headcount_slots_exceeded');
    else if (headcountFull) reasons.push('headcount_slots_full');

    let advisoryStatus: HrBudgetAdvisoryStatusValue = 'within_budget';
    if (exceedsPayrollCap || exceedsHeadcountPlan) {
      advisoryStatus = 'over_budget';
    } else if (nearPayrollCap || headcountFull) {
      advisoryStatus = 'near_cap';
    }

    return {
      legalEntityId,
      targetKind: input.targetKind,
      month,
      advisoryOnly: true,
      blocked: false,
      advisoryStatus,
      hasConfiguredBudget,
      hasConfiguredHeadcount,
      budgetCapVnd: cap !== null ? fmtBudgetAmount(cap, minorUnits) : null,
      currentCommittedPayrollVnd: fmtBudgetAmount(currentCommittedPayroll, minorUnits),
      proposedIncrementalCostVnd: fmtBudgetAmount(proposedIncrementalCost, minorUnits),
      projectedTotalPayrollVnd: fmtBudgetAmount(projectedTotal, minorUnits),
      varianceVnd: variance !== null ? fmtBudgetAmount(variance, minorUnits) : null,
      utilizationPct,
      approvedHeadcount,
      activeHeadcount,
      openJobOpeningCount,
      proposedHeadcountDelta,
      remainingSlotsBefore,
      remainingSlotsAfter,
      exceedsHeadcountPlan,
      exceedsPayrollCap,
      reasons,
    };
  },
});

// ============================================================================
// Ly Payroll Budget Brief Source, AI Status & Audit (Pseudonymized D1..Dn / B1..Bn)
// ============================================================================

export interface HrBudgetBriefSourceData {
  legalEntityId: string;
  startMonth: string;
  horizonMonths: 3 | 6 | 12;
  lang: 'vi' | 'en';
  revenueSource: HrBudgetRevenueSourceValue;
  source: {
    startMonth: string;
    horizonMonths: 3 | 6 | 12;
    summary: {
      budgetCapVnd: string | null;
      actualPayrollVnd: string;
      committedOffersVnd: string;
      actualPlusCommittedVnd: string;
      varianceVsCommittedVnd: string | null;
      utilizationCommittedPct: string | null;
      orgStatus: HrBudgetVarianceStatusValue;
      activeHeadcount: number;
      committedOfferHeadcount: number;
      approvedHeadcount: number;
      overBudgetScopeCount: number;
      nearCapScopeCount: number;
      peakMonth: string;
      peakCashOutflowVnd: string;
      totalCashOutflowVnd: string;
      totalTetPayoutCliffVnd: string;
    };
    revenueRatio: {
      revenueSource: HrBudgetRevenueSourceValue;
      monthlyRevenueVnd: string | null;
      payrollPctOfRevenue: string | null;
      targetPayrollPctOfRevenue: string | null;
      variancePctPoints: string | null;
      exceedsTargetRatio: boolean;
      prior3MonthAvgPayrollPct: string | null;
      ratioSpikePp: string | null;
    };
    departmentScopes: Array<{
      scopeAlias: string;
      budgetCapVnd: string | null;
      actualPlusCommittedVnd: string;
      varianceVsCommittedVnd: string | null;
      utilizationCommittedPct: string | null;
      status: HrBudgetVarianceStatusValue;
      activeHeadcount: number;
      approvedHeadcount: number;
    }>;
    branchScopes: Array<{
      scopeAlias: string;
      budgetCapVnd: string | null;
      actualPlusCommittedVnd: string;
      varianceVsCommittedVnd: string | null;
      utilizationCommittedPct: string | null;
      status: HrBudgetVarianceStatusValue;
      activeHeadcount: number;
      approvedHeadcount: number;
    }>;
    cashCliffs60d: Array<{
      month: string;
      projectedOutflowVnd: string;
      baselineMonthlyOutflowVnd: string;
      spikeVnd: string;
      spikePct: string | null;
      reasons: HrBudgetCliffReasonValue[];
    }>;
  };
  forbiddenTerms: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

async function readHrBudgetAiGates(ctx: QueryContext): Promise<HrBudgetAiStatusResult> {
  const { rows } = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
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
  `.execute(ctx.trx);
  return {
    aiStopped: rows[0]?.ai_stopped === true,
    aiBudgetSpent: rows[0]?.budget_spent === true,
  };
}

export const budgetBriefRead = defineQuery({
  name: 'hr.budget.brief.read',
  input: zHrBudgetBriefAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrBudgetBriefSourceData> => {
    userOf(ctx.actor);
    const [computed, gates] = await Promise.all([
      computeBudgetForecastSnapshot(ctx, {
        legalEntityId: input.legalEntityId,
        startMonth: input.startMonth,
        horizonMonths: input.horizonMonths,
        includeTetAccrual: input.includeTetAccrual,
        tetPayoutMonth: input.tetPayoutMonth,
      }),
      readHrBudgetAiGates(ctx),
    ]);

    const r = computed.result;
    const cm = r.currentMonthVariance;
    const allScopes = [cm, ...r.departmentSplits, ...r.branchSplits];
    const overBudgetScopeCount = allScopes.filter((s) => s.status === 'over_budget').length;
    const nearCapScopeCount = allScopes.filter((s) => s.status === 'near_cap').length;

    const departmentScopes = r.departmentSplits.slice(0, 40).map((d, idx) => ({
      scopeAlias: `D${idx + 1}`,
      budgetCapVnd: d.budgetCapVnd,
      actualPlusCommittedVnd: d.actualPlusCommittedVnd,
      varianceVsCommittedVnd: d.varianceVsCommittedVnd,
      utilizationCommittedPct: d.utilizationCommittedPct,
      status: d.status,
      activeHeadcount: d.activeHeadcount,
      approvedHeadcount: d.approvedHeadcount,
    }));

    const branchScopes = r.branchSplits.slice(0, 40).map((b, idx) => ({
      scopeAlias: `B${idx + 1}`,
      budgetCapVnd: b.budgetCapVnd,
      actualPlusCommittedVnd: b.actualPlusCommittedVnd,
      varianceVsCommittedVnd: b.varianceVsCommittedVnd,
      utilizationCommittedPct: b.utilizationCommittedPct,
      status: b.status,
      activeHeadcount: b.activeHeadcount,
      approvedHeadcount: b.approvedHeadcount,
    }));

    return {
      legalEntityId: r.legalEntityId,
      startMonth: r.startMonth,
      horizonMonths: r.horizonMonths,
      lang: input.lang,
      revenueSource: r.revenueBridge.revenueSource,
      source: {
        startMonth: r.startMonth,
        horizonMonths: r.horizonMonths,
        summary: {
          budgetCapVnd: cm.budgetCapVnd,
          actualPayrollVnd: cm.actualPayrollVnd,
          committedOffersVnd: cm.committedOffersVnd,
          actualPlusCommittedVnd: cm.actualPlusCommittedVnd,
          varianceVsCommittedVnd: cm.varianceVsCommittedVnd,
          utilizationCommittedPct: cm.utilizationCommittedPct,
          orgStatus: cm.status,
          activeHeadcount: cm.activeHeadcount,
          committedOfferHeadcount: cm.committedOfferHeadcount,
          approvedHeadcount: cm.approvedHeadcount,
          overBudgetScopeCount,
          nearCapScopeCount,
          peakMonth: r.totals.peakMonth,
          peakCashOutflowVnd: r.totals.peakCashOutflowVnd,
          totalCashOutflowVnd: r.totals.totalCashOutflowVnd,
          totalTetPayoutCliffVnd: r.totals.totalTetPayoutCliffVnd,
        },
        revenueRatio: {
          revenueSource: r.revenueBridge.revenueSource,
          monthlyRevenueVnd: r.revenueBridge.monthlyRevenueVnd,
          payrollPctOfRevenue: r.revenueBridge.payrollPctOfRevenue,
          targetPayrollPctOfRevenue: r.revenueBridge.targetPayrollPctOfRevenue,
          variancePctPoints: r.revenueBridge.variancePctPoints,
          exceedsTargetRatio: r.revenueBridge.exceedsTargetRatio,
          prior3MonthAvgPayrollPct: r.revenueBridge.prior3MonthAvgPayrollPct,
          ratioSpikePp: r.revenueBridge.ratioSpikePp,
        },
        departmentScopes,
        branchScopes,
        cashCliffs60d: r.cashCliffs60d.slice(0, 40),
      },
      forbiddenTerms: computed.forbiddenTerms,
      aiStopped: gates.aiStopped,
      aiBudgetSpent: gates.aiBudgetSpent,
    };
  },
});

export const budgetAiStatus = defineQuery({
  name: 'hr.budget.ai_status',
  input: zHrBudgetAiStatusAsk,
  access: MANAGERS,
  handler: async (ctx): Promise<HrBudgetAiStatusResult> => {
    userOf(ctx.actor);
    return readHrBudgetAiGates(ctx);
  },
});

export const budgetBriefAudit = defineCommand({
  name: 'hr.budget.brief.audit',
  input: zHrBudgetBriefAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    await assertLegalEntityAllowed(ctx, input.legalEntityId);
    // Zero raw VND amounts or employee/scope PII in audit_event.
    ctx.audit({
      legalEntityId: input.legalEntityId,
      startMonth: input.startMonth,
      horizonMonths: input.horizonMonths,
      lang: input.lang,
      checkCount: input.checkCount,
      flaggedCheckCount: input.flaggedCheckCount,
      aiOk: input.aiOk,
      aiOutcome: input.aiOutcome,
    });
    return { ok: true };
  },
});

// ============================================================================
// Content-Free VyTasksRail Budget & Headcount Watches (llmCost: 0)
// ============================================================================

export interface BudgetWatchesSummary {
  payrollBudgetOverrunCount: number;
  payrollBudgetExceededCount: number;
  hiringBudgetAlertCount: number;
  hiringBudgetExceededCount: number;
}

export async function loadBudgetWatchesForScope(
  ctx: QueryContext,
  todayVn: string,
  opts: {
    isAdmin: boolean;
    managedDepartmentIds: ReadonlySet<string>;
    managedLocationIds: ReadonlySet<string>;
    legalEntityId?: string | undefined;
  },
): Promise<BudgetWatchesSummary> {
  const month = todayVn.slice(0, 7);
  const fiscalYear = Number(month.slice(0, 4));

  if (!opts.isAdmin) {
    // Active L1 department / branch managers NEVER receive payroll money watches.
    // They see strictly headcount-slot alerts via DB-level salary-isolated SECURITY DEFINER RPC.
    if (opts.managedDepartmentIds.size === 0 && opts.managedLocationIds.size === 0) {
      return {
        payrollBudgetOverrunCount: 0,
        payrollBudgetExceededCount: 0,
        hiringBudgetAlertCount: 0,
        hiringBudgetExceededCount: 0,
      };
    }

    const managedEntityIds = new Set<string>();
    if (opts.legalEntityId) {
      managedEntityIds.add(opts.legalEntityId);
    } else {
      const [deptRows, locRows] = await Promise.all([
        opts.managedDepartmentIds.size > 0
          ? ctx.trx
              .selectFrom('ludy_hr.department')
              .select('legal_entity_id')
              .distinct()
              .where('org_id', '=', ctx.orgId)
              .where('id', 'in', [...opts.managedDepartmentIds])
              .execute()
          : Promise.resolve([]),
        opts.managedLocationIds.size > 0
          ? ctx.trx
              .selectFrom('ludy_hr.work_location')
              .select('legal_entity_id')
              .distinct()
              .where('org_id', '=', ctx.orgId)
              .where('id', 'in', [...opts.managedLocationIds])
              .execute()
          : Promise.resolve([]),
      ]);
      for (const r of deptRows) managedEntityIds.add(r.legal_entity_id);
      for (const r of locRows) managedEntityIds.add(r.legal_entity_id);
    }

    let hiringBudgetAlertCount = 0;
    let hiringBudgetExceededCount = 0;

    for (const leId of [...managedEntityIds].slice(0, 5)) {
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
        FROM ludy_hr.manager_headcount_budget_slots(${leId}::uuid, ${fiscalYear}::integer)
      `.execute(ctx.trx);

      const byScope = new Map<
        string,
        { approved: number; active: number; openJobs: number }
      >();
      for (const row of res.rows) {
        const key = `${row.scope_type}:${row.department_id ?? ''}:${row.work_location_id ?? ''}`;
        const prev = byScope.get(key) ?? {
          approved: 0,
          active: Number(row.active_headcount),
          openJobs: Number(row.open_job_opening_count),
        };
        prev.approved += Number(row.approved_headcount);
        byScope.set(key, prev);
      }
      for (const scope of byScope.values()) {
        const used = scope.active + scope.openJobs;
        if (used > scope.approved) {
          hiringBudgetAlertCount += 1;
          hiringBudgetExceededCount += 1;
        } else if (scope.openJobs > 0 && used >= scope.approved) {
          hiringBudgetAlertCount += 1;
        }
      }
    }

    return {
      payrollBudgetOverrunCount: 0,
      payrollBudgetExceededCount: 0,
      hiringBudgetAlertCount,
      hiringBudgetExceededCount,
    };
  }

  // Owner / Admin path: inspect up to 5 legal entities with active budget plans or headcount lines.
  const leFilter = opts.legalEntityId
    ? sql<boolean>`(${legalEntityScopeSql('legal_entity_id')} AND legal_entity_id = ${opts.legalEntityId}::uuid)`
    : legalEntityScopeSql('legal_entity_id');

  const [planEntities, hcEntities] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_budget_plan')
      .select('legal_entity_id')
      .distinct()
      .where('org_id', '=', ctx.orgId)
      .where('fiscal_year', '=', fiscalYear)
      .where('status', '=', 'active')
      .where(leFilter)
      .limit(5)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.headcount_budget_line')
      .select('legal_entity_id')
      .distinct()
      .where('org_id', '=', ctx.orgId)
      .where('fiscal_year', '=', fiscalYear)
      .where('status', '=', 'active')
      .where(leFilter)
      .limit(5)
      .execute(),
  ]);

  const entityIds = [
    ...new Set([
      ...planEntities.map((r) => r.legal_entity_id),
      ...hcEntities.map((r) => r.legal_entity_id),
    ]),
  ].slice(0, 5);

  if (entityIds.length === 0) {
    return {
      payrollBudgetOverrunCount: 0,
      payrollBudgetExceededCount: 0,
      hiringBudgetAlertCount: 0,
      hiringBudgetExceededCount: 0,
    };
  }

  let payrollBudgetOverrunCount = 0;
  let payrollBudgetExceededCount = 0;
  let hiringBudgetAlertCount = 0;
  let hiringBudgetExceededCount = 0;

  for (const leId of entityIds) {
    if (planEntities.some((r) => r.legal_entity_id === leId)) {
      const computed = await computeBudgetForecastSnapshot(ctx, {
        legalEntityId: leId,
        startMonth: month,
        horizonMonths: 3,
        includeTetAccrual: false,
        includePendingOffers: true,
        includePlannedHeadcount: false,
        skipFinanceBridge: true,
      });
      const scopes = [
        computed.result.currentMonthVariance,
        ...computed.result.departmentSplits,
        ...computed.result.branchSplits,
      ];
      for (const s of scopes) {
        if (s.status === 'over_budget') {
          payrollBudgetOverrunCount += 1;
          payrollBudgetExceededCount += 1;
        } else if (s.status === 'near_cap') {
          payrollBudgetOverrunCount += 1;
        }
      }
    }

    if (hcEntities.some((r) => r.legal_entity_id === leId)) {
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
        FROM ludy_hr.manager_headcount_budget_slots(${leId}::uuid, ${fiscalYear}::integer)
      `.execute(ctx.trx);

      const byScope = new Map<
        string,
        { approved: number; active: number; openJobs: number }
      >();
      for (const row of res.rows) {
        const key = `${row.scope_type}:${row.department_id ?? ''}:${row.work_location_id ?? ''}`;
        const prev = byScope.get(key) ?? {
          approved: 0,
          active: Number(row.active_headcount),
          openJobs: Number(row.open_job_opening_count),
        };
        prev.approved += Number(row.approved_headcount);
        byScope.set(key, prev);
      }
      for (const scope of byScope.values()) {
        const used = scope.active + scope.openJobs;
        if (used > scope.approved) {
          hiringBudgetAlertCount += 1;
          hiringBudgetExceededCount += 1;
        } else if (scope.openJobs > 0 && used >= scope.approved) {
          hiringBudgetAlertCount += 1;
        }
      }
    }
  }

  return {
    payrollBudgetOverrunCount,
    payrollBudgetExceededCount,
    hiringBudgetAlertCount,
    hiringBudgetExceededCount,
  };
}

export const hrPayrollBudgetCommands = [
  budgetPlanUpsert,
  budgetPlanArchive,
  budgetPlanSeedBaseline,
  headcountLineUpsert,
  headcountLineArchive,
  budgetBriefAudit,
];

export const hrPayrollBudgetQueries = [
  budgetPlanList,
  headcountLineList,
  headcountManagerSlots,
  budgetForecastGet,
  budgetSimulateHire,
  budgetAdvisoryCheck,
  budgetBriefRead,
  budgetAiStatus,
];
