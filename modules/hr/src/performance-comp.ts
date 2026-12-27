// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-2 (#13211): KPI/OKR performance-linked compensation engine.
// Bridges finalized Appraisals (`ludy_hr.review_participant`) and OKR progress into
// Ludy's canonical Stage 43 effective-dated job/pay change engine
// (`ludy_hr.employee_lifecycle_change`), paired `ludy_hr.recurring_allowance` revisions,
// optional 1-time `ludy_hr.kpi_commission_entry` bonus drafts, eSign addendum tracking,
// budget checks (`ludy_hr.payroll_budget_plan`), and Ly's pseudonymized 4-check brief source.
//
// Zero raw money amounts or employee names ever enter `ctx.audit` or the AI prompt.
// All money arithmetic runs through `decimal.js` (`@ludy/l10n-vn`), never JS floats.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  HR_DEFAULT_WORKING_DAYS,
  HR_ERASED_NAME,
  tableWrite,
  vietnamToday,
  zHrPerformanceCompBriefAsk,
  zHrPerformanceCompBriefAuditInput,
  zHrPerformanceCompCycleWorkbenchInput,
  zHrPerformanceCompProposeInput,
  zHrPerformanceCompSimulateInput,
  type HrJobPayChangeKind,
  type HrJobPayChangePayBasis,
  type HrJobPayChangeSnapshotFigure,
  type HrJobPayChangeStatus,
  type HrKpiCommissionStatus,
  type HrPerformanceCompAllowanceChange,
  type HrPerformanceCompBudgetImpact,
  type HrPerformanceCompCycleWorkbenchResult,
  type HrPerformanceCompProposeResult,
  type HrPerformanceCompSimulateResult,
  type HrPerformanceCompWorkbenchItem,
  type HrRecurringAllowanceCalcBasis,
  type HrRecurringAllowanceCode,
  type HrReviewFinalOutcome,
  type HrReviewRatingBand,
  type HrReviewStepStatus,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  PAYROLL_RULES,
  calculateGlobalPayroll,
  calculatePayroll,
  calculatePerWorkedDayAllowance,
  formatPayrollAmount,
  money,
  payrollCurrencyMinorUnits,
  roundPayrollAmount,
  ruleInForce,
  toMoney,
  type PayrollAllowance,
  type PayrollCalculation,
} from '@ludy/l10n-vn';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  loadEmployee,
  lockEmployeeErasure,
  requireActive,
  userOf,
} from './employees.ts';
import { loadActiveGlobalDeductionRules } from './global-deduction-rules.ts';
import {
  assertCurrencyPrecision,
  assertFitsNumeric14_2,
  assertPositiveBasisRate,
  dayBeforeIso,
  hasPayDiff,
  loadBaselineEmployment,
  mapLifecycleChangeView,
  moneyEqualNullable,
  normalizeAddendumPayRate,
  normalizeDecimalNullable,
  readOrgLocaleAndCurrency,
  resolvePayrollEffectiveMonth,
  resolvePreservedProbationTerms,
  validateAllowanceChangesForOrg,
} from './job-pay-changes.ts';
import { hrManifest } from './manifest.ts';
import { computeKrProgressPct, computeObjectiveProgressPct } from './okr.ts';
import { isoDate as iso, monthEnd, monthStart, termsInForceForMonth } from './payroll-dates.ts';
import { lockOvertimeRun } from './payroll-run.ts';
import { readHrSelfAiMeta } from './self-coworker.ts';
import { assertDraftOrNoPayrollRun, isSoleOwnerOrg, isoTimestamp, requireStage6bRole } from './stage6b-shared.ts';

type Trx = QueryContext['trx'];

const ZERO = money('0');
const MONTHS_PER_YEAR = money('12');

const reviewNotFound = () =>
  new DomainError('HR_REVIEW_PARTICIPANT_NOT_FOUND', 404, 'Không tìm thấy hồ sơ đánh giá nhân sự này');
const reviewNotFinalized = () =>
  new DomainError(
    'HR_PERF_COMP_REVIEW_NOT_FINALIZED',
    409,
    'Chỉ đề xuất điều chỉnh lương hoặc thưởng từ hồ sơ đánh giá đã chốt kết quả cuối cùng',
  );
const duplicateProposal = () =>
  new DomainError(
    'HR_PERF_COMP_DUPLICATE_PROPOSAL',
    409,
    'Hồ sơ đánh giá này đã có đề xuất thay đổi lương đang chờ duyệt, đã lên lịch hoặc đã áp dụng',
  );
const duplicateBonus = () =>
  new DomainError(
    'HR_PERF_COMP_DUPLICATE_BONUS',
    409,
    'Hồ sơ đánh giá này đã có khoản thưởng KPI đang ở trạng thái nháp hoặc đã duyệt',
  );
const noDelta = () =>
  new DomainError(
    'HR_PERF_COMP_NO_DELTA',
    422,
    'Đề xuất phải có ít nhất một thay đổi về lương, chức danh, phụ cấp định kỳ hoặc thưởng KPI',
  );
const selfProposalBlocked = () =>
  new DomainError(
    'HR_SELF_APPROVAL_BLOCKED',
    403,
    'Bạn không thể tự đề xuất điều chỉnh lương hoặc thưởng cho chính mình trong doanh nghiệp có nhiều thành viên',
  );

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === '23505'
  );
}

interface AllowanceRow {
  id: string;
  code: HrRecurringAllowanceCode;
  label: string;
  amount: string;
  tax_exempt_amount: string;
  calc_basis: HrRecurringAllowanceCalcBasis;
  prorate_cap_days: string | null;
  named_in_contract: boolean;
  effective_from: Date | string | null;
  effective_to: Date | string | null;
}

interface WorkingAllowance {
  id: string;
  code: HrRecurringAllowanceCode;
  label: string;
  amount: string;
  taxExemptAmount: string;
  calcBasis: HrRecurringAllowanceCalcBasis;
  prorateCapDays: string | null;
  namedInContract: boolean;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  active: boolean;
}

function toWorkingAllowance(row: AllowanceRow): WorkingAllowance {
  return {
    id: row.id,
    code: row.code,
    label: row.label,
    amount: row.amount,
    taxExemptAmount: row.tax_exempt_amount,
    calcBasis: row.calc_basis,
    prorateCapDays: row.prorate_cap_days,
    namedInContract: row.named_in_contract,
    effectiveFrom: row.effective_from !== null ? iso(row.effective_from) : null,
    effectiveTo: row.effective_to !== null ? iso(row.effective_to) : null,
    active: true,
  };
}

function allowanceOverlapsMonth(a: WorkingAllowance, mStart: string, mEnd: string): boolean {
  if (!a.active) return false;
  if (a.effectiveFrom !== null && a.effectiveFrom > mEnd) return false;
  if (a.effectiveTo !== null && a.effectiveTo < mStart) return false;
  return true;
}

function buildPayrollAllowances(
  allowances: readonly WorkingAllowance[],
  month: string,
  minorUnits: number,
  localizationPack: LocalizationPack,
): { list: PayrollAllowance[]; monthlyTotal: ReturnType<typeof money> } {
  const mStart = monthStart(month);
  const mEnd = monthEnd(month);
  const list: PayrollAllowance[] = [];
  let total = ZERO;

  for (const row of allowances) {
    if (!allowanceOverlapsMonth(row, mStart, mEnd)) continue;
    if (list.length >= 20) break;
    if (row.calcBasis === 'per_worked_day') {
      const calc = calculatePerWorkedDayAllowance({
        code: row.code,
        dailyRate: row.amount,
        dailyTaxExemptRate: row.taxExemptAmount,
        workedDays: String(HR_DEFAULT_WORKING_DAYS),
        prorateCapDays: row.prorateCapDays,
        month,
        minorUnits,
      });
      const amtDec = money(calc.amount);
      total = total.plus(amtDec);
      list.push({
        label: row.label,
        amount: calc.amount,
        type: row.code === 'lunch' ? 'meal_cash' : 'other',
        namedInContract: row.namedInContract,
        code: row.code,
        exemptAmount: localizationPack === 'vn' ? calc.taxExemptAmount : '0',
        prorateWithBase: false,
      });
    } else {
      const amtDec = roundPayrollAmount(money(row.amount), minorUnits);
      const amtStr = formatPayrollAmount(amtDec, minorUnits);
      const exStr =
        localizationPack === 'vn'
          ? formatPayrollAmount(roundPayrollAmount(money(row.taxExemptAmount), minorUnits), minorUnits)
          : '0';
      total = total.plus(amtDec);
      list.push({
        label: row.label,
        amount: amtStr,
        type: row.code === 'lunch' ? 'meal_cash' : 'other',
        namedInContract: row.namedInContract,
        code: row.code,
        exemptAmount: exStr,
      });
    }
  }
  return { list, monthlyTotal: roundPayrollAmount(total, minorUnits) };
}

function applyAllowanceChangesInMemory(
  baseline: readonly WorkingAllowance[],
  changes: readonly HrPerformanceCompAllowanceChange[] | null | undefined,
  effectiveOn: string,
): WorkingAllowance[] {
  const next = baseline.map((a) => ({ ...a }));
  if (!changes || changes.length === 0) return next;
  const { payrollEffectiveMonth } = resolvePayrollEffectiveMonth(effectiveOn);
  const payrollBoundary = `${payrollEffectiveMonth}-01`;
  const defaultDeactivateTo = dayBeforeIso(payrollBoundary);

  // Match applyAllowanceChangesLocked semantics identically so simulations never pick ended history rows.
  for (const item of changes) {
    if (item.op !== 'deactivate') continue;
    const rawEffTo = item.effectiveTo ?? defaultDeactivateTo;
    const targets = item.allowanceId
      ? next.filter((a) => a.id === item.allowanceId && a.code === item.code)
      : next.filter((a) => a.active && a.code === item.code);
    for (const match of targets) {
      if (match.effectiveTo !== null && match.effectiveTo <= rawEffTo) continue;
      if (match.effectiveFrom !== null && match.effectiveFrom > rawEffTo) {
        match.active = false;
      } else {
        match.effectiveTo = rawEffTo;
      }
    }
  }

  for (const item of changes) {
    if (item.op !== 'upsert') continue;
    const effFrom = item.effectiveFrom ?? payrollBoundary;
    const effTo = item.effectiveTo ?? null;
    const prevDay = dayBeforeIso(effFrom);

    const match =
      item.code !== 'other'
        ? next.find(
            (a) =>
              a.active &&
              a.code === item.code &&
              (a.effectiveFrom === null || a.effectiveFrom <= effFrom) &&
              (a.effectiveTo === null || a.effectiveTo >= effFrom),
          )
        : item.allowanceId
          ? next.find(
              (a) =>
                a.id === item.allowanceId &&
                a.active &&
                (a.effectiveFrom === null || a.effectiveFrom <= effFrom) &&
                (a.effectiveTo === null || a.effectiveTo >= effFrom),
            )
          : undefined;

    if (match && match.effectiveFrom === effFrom) {
      match.label = item.label;
      match.amount = item.amount;
      match.taxExemptAmount = item.taxExemptAmount ?? '0.00';
      match.namedInContract = item.namedInContract;
      match.calcBasis = item.calcBasis;
      match.prorateCapDays = item.calcBasis === 'per_worked_day' ? (item.prorateCapDays ?? null) : null;
      match.effectiveFrom = effFrom;
      match.effectiveTo = effTo;
      match.active = true;
    } else if (match) {
      match.effectiveTo = prevDay;
      next.push({
        id: `sim-${next.length}`,
        code: item.code,
        label: item.label,
        amount: item.amount,
        taxExemptAmount: item.taxExemptAmount ?? '0.00',
        namedInContract: item.namedInContract,
        calcBasis: item.calcBasis,
        prorateCapDays: item.calcBasis === 'per_worked_day' ? (item.prorateCapDays ?? null) : null,
        effectiveFrom: effFrom,
        effectiveTo: effTo,
        active: true,
      });
    } else {
      next.push({
        id: `sim-${next.length}`,
        code: item.code,
        label: item.label,
        amount: item.amount,
        taxExemptAmount: item.taxExemptAmount ?? '0.00',
        namedInContract: item.namedInContract,
        calcBasis: item.calcBasis,
        prorateCapDays: item.calcBasis === 'per_worked_day' ? (item.prorateCapDays ?? null) : null,
        effectiveFrom: effFrom,
        effectiveTo: effTo,
        active: true,
      });
    }
  }
  return next;
}

function mapSnapshot(
  localizationPack: LocalizationPack,
  currency: string,
  terms: {
    payBasis: HrJobPayChangePayBasis;
    baseWage: string;
    hourlyRate: string | null;
    pieceRate: string | null;
  },
  calc: PayrollCalculation,
): HrJobPayChangeSnapshotFigure {
  const minorUnits = payrollCurrencyMinorUnits(currency);
  const fmt = (v: ReturnType<typeof money>) => formatPayrollAmount(v, minorUnits);
  const employeeDeductions =
    localizationPack === 'global'
      ? fmt(money(calc.breakdown.deductions.total))
      : fmt(money(calc.employeeInsurance));
  const employerStatutoryCost =
    localizationPack === 'global'
      ? fmt(ZERO)
      : fmt(money(calc.employerInsurance).plus(calc.unionFee));

  return {
    payBasis: terms.payBasis,
    baseWage: fmt(money(terms.baseWage)),
    hourlyRate: terms.hourlyRate !== null ? fmt(money(terms.hourlyRate)) : null,
    pieceRate: terms.pieceRate !== null ? fmt(money(terms.pieceRate)) : null,
    gross: fmt(money(calc.gross)),
    employeeDeductions,
    taxWithholding: fmt(money(calc.pit)),
    net: fmt(money(calc.net)),
    employerStatutoryCost,
    totalEmployerCost: fmt(money(calc.employerCost)),
  };
}

async function computeBudgetImpactForScope(
  trx: Trx,
  orgId: string,
  spec: {
    legalEntityId: string;
    departmentId: string | null;
    homeLocationId: string | null;
    targetMonth: string;
    currency: string;
    localizationPack: LocalizationPack;
    proposedMonthlyGrossDelta: ReturnType<typeof money>;
    proposedMonthlyEmployerCostDelta: ReturnType<typeof money>;
    oneTimeBonusAmount: ReturnType<typeof money>;
    subjectEmployeeId?: string | undefined;
    subjectBeforeForTargetMonth?:
      | ((includeEmployerBurden: boolean, hasSubjectInBaseRun: boolean) => ReturnType<typeof money> | undefined)
      | undefined;
  },
): Promise<HrPerformanceCompBudgetImpact | null> {
  const fiscalYear = Number(spec.targetMonth.slice(0, 4));
  const minorUnits = payrollCurrencyMinorUnits(spec.currency);
  const fmt = (v: ReturnType<typeof money>) => formatPayrollAmount(roundPayrollAmount(v, minorUnits), minorUnits);

  const plans = await trx
    .selectFrom('ludy_hr.payroll_budget_plan')
    .select([
      'id',
      'scope_type',
      'fiscal_year',
      'period_month',
      'department_id',
      'work_location_id',
      'payroll_cap_vnd',
      'employer_burden_included',
    ])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', spec.legalEntityId)
    .where('fiscal_year', '=', fiscalYear)
    .where('status', '=', 'active')
    .execute();

  if (plans.length === 0) return null;

  const pickPlan = () => {
    if (spec.departmentId) {
      const m = plans.find(
        (p) => p.scope_type === 'department' && p.department_id === spec.departmentId && p.period_month === spec.targetMonth,
      );
      if (m) return m;
    }
    if (spec.homeLocationId) {
      const m = plans.find(
        (p) => p.scope_type === 'work_location' && p.work_location_id === spec.homeLocationId && p.period_month === spec.targetMonth,
      );
      if (m) return m;
    }
    const orgM = plans.find((p) => p.scope_type === 'org' && p.period_month === spec.targetMonth);
    if (orgM) return orgM;
    if (spec.departmentId) {
      const y = plans.find(
        (p) => p.scope_type === 'department' && p.department_id === spec.departmentId && p.period_month === null,
      );
      if (y) return y;
    }
    if (spec.homeLocationId) {
      const y = plans.find(
        (p) => p.scope_type === 'work_location' && p.work_location_id === spec.homeLocationId && p.period_month === null,
      );
      if (y) return y;
    }
    return plans.find((p) => p.scope_type === 'org' && p.period_month === null) ?? null;
  };

  const plan = pickPlan();
  if (!plan) return null;

  const rawCap = money(plan.payroll_cap_vnd);
  const capDec = plan.period_month !== null ? rawCap : roundPayrollAmount(rawCap.div(MONTHS_PER_YEAR), minorUnits);

  // Prefer an exact-month run (matching currency), else the latest locked run on or before targetMonth.
  let committed = ZERO;
  let subjectBaseLineTotal = ZERO;
  let subjectLineCount = 0;
  const exactRun = await trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'month'])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', spec.legalEntityId)
    .where('currency', '=', spec.currency)
    .where('month', '=', spec.targetMonth)
    .where('status', 'in', ['draft', 'approved', 'paid', 'closed'])
    .limit(1)
    .executeTakeFirst();
  const baseRun =
    exactRun ??
    (await trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'month'])
      .where('org_id', '=', orgId)
      .where('legal_entity_id', '=', spec.legalEntityId)
      .where('currency', '=', spec.currency)
      .where('month', '<=', spec.targetMonth)
      .where('status', 'in', ['approved', 'paid', 'closed'])
      .orderBy('month', 'desc')
      .limit(1)
      .executeTakeFirst());

  if (baseRun) {
    let q = trx
      .selectFrom('ludy_hr.payroll_line as pl')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'pl.org_id').onRef('e.id', '=', 'pl.employee_id'),
      )
      .select([
        sql<string>`COALESCE(SUM(CASE WHEN ${plan.employer_burden_included} THEN pl.employer_cost ELSE pl.gross END), 0)::text`.as('total'),
        spec.subjectEmployeeId
          ? sql<string>`COALESCE(SUM(CASE WHEN ${plan.employer_burden_included} THEN pl.employer_cost ELSE pl.gross END) FILTER (WHERE pl.employee_id = ${spec.subjectEmployeeId}::uuid), 0)::text`.as('subject_total')
          : sql<string>`'0'`.as('subject_total'),
        spec.subjectEmployeeId
          ? sql<number>`COUNT(*) FILTER (WHERE pl.employee_id = ${spec.subjectEmployeeId}::uuid)::int`.as('subject_line_count')
          : sql<number>`0`.as('subject_line_count'),
      ])
      .where('pl.org_id', '=', orgId)
      .where('pl.run_id', '=', baseRun.id)
      .where('pl.kind', 'in', ['pay', 'adjustment'])
      .where('pl.status', '=', 'calculated')
      .where('e.erased_at', 'is', null);
    if (plan.scope_type === 'department' && plan.department_id) {
      q = q.where('e.department_id', '=', plan.department_id);
    } else if (plan.scope_type === 'work_location' && plan.work_location_id) {
      q = q.where('e.home_location_id', '=', plan.work_location_id);
    }
    const agg = await q.executeTakeFirst();
    committed = money(agg?.total ?? '0');
    subjectBaseLineTotal = money(agg?.subject_total ?? '0');
    subjectLineCount = Number(agg?.subject_line_count ?? 0);
  } else {
    let empQ = trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .select(['e.id', 'e.is_foreign'])
      .where('e.org_id', '=', orgId)
      .where('e.legal_entity_id', '=', spec.legalEntityId)
      .where('e.status', '=', 'active')
      .where('e.erased_at', 'is', null);
    if (plan.scope_type === 'department' && plan.department_id) {
      empQ = empQ.where('e.department_id', '=', plan.department_id);
    } else if (plan.scope_type === 'work_location' && plan.work_location_id) {
      empQ = empQ.where('e.home_location_id', '=', plan.work_location_id);
    }
    const scopedEmps = await empQ.execute();
    if (scopedEmps.length > 0) {
      const scopedIds = scopedEmps.map((e) => e.id);
      const foreignByEmp = new Map(scopedEmps.map((e) => [e.id, e.is_foreign]));
      const mStart = monthStart(spec.targetMonth);
      const mEnd = monthEnd(spec.targetMonth);
      const [termsRows, allowanceRows, approvedKpiRows] = await Promise.all([
        trx
          .selectFrom('ludy_hr.payroll_employment')
          .distinctOn('employee_id')
          .select([
            'id',
            'employee_id',
            'effective_from',
            'region',
            'contract_type',
            'term_months',
            'tax_resident',
            'pay_basis',
            'base_wage',
            'hourly_rate',
            'piece_rate',
            'scheduled_hours_per_day',
          ])
          .where('org_id', '=', orgId)
          .where('legal_entity_id', '=', spec.legalEntityId)
          .where('employee_id', 'in', scopedIds)
          .where('effective_from', '<=', mEnd)
          .orderBy('employee_id', 'asc')
          // Match termsInForceForMonth directly in SQL (bounded to 1 row per employee).
          .orderBy(sql`CASE WHEN effective_from <= ${mStart}::date THEN 0 ELSE 1 END`, 'asc')
          .orderBy(sql`CASE WHEN effective_from <= ${mStart}::date THEN effective_from END`, 'desc')
          .orderBy(sql`CASE WHEN effective_from > ${mStart}::date THEN effective_from END`, 'asc')
          .execute(),
        trx
          .selectFrom('ludy_hr.recurring_allowance')
          .select([
            'id',
            'employee_id',
            'code',
            'label',
            'amount',
            'tax_exempt_amount',
            'calc_basis',
            'prorate_cap_days',
            'named_in_contract',
            'effective_from',
            'effective_to',
          ])
          .where('org_id', '=', orgId)
          .where('legal_entity_id', '=', spec.legalEntityId)
          .where('employee_id', 'in', scopedIds)
          .where('active', '=', true)
          .execute(),
        trx
          .selectFrom('ludy_hr.kpi_commission_entry')
          .select(['amount'])
          .where('org_id', '=', orgId)
          .where('legal_entity_id', '=', spec.legalEntityId)
          .where('period_month', '=', spec.targetMonth)
          .where('status', '=', 'approved')
          .where('employee_id', 'in', scopedIds)
          .execute(),
      ]);
      for (const k of approvedKpiRows) {
        committed = committed.plus(money(k.amount));
      }
      const allowancesByEmp = new Map<string, WorkingAllowance[]>();
      for (const a of allowanceRows) {
        if (a.effective_from !== null && iso(a.effective_from) > mEnd) continue;
        if (a.effective_to !== null && iso(a.effective_to) < mStart) continue;
        const list = allowancesByEmp.get(a.employee_id) ?? [];
        list.push(toWorkingAllowance(a as AllowanceRow));
        allowancesByEmp.set(a.employee_id, list);
      }

      const globalRules =
        spec.localizationPack === 'global'
          ? await loadActiveGlobalDeductionRules(trx, orgId, spec.legalEntityId, scopedIds)
          : [];
      for (const t of termsRows) {
        const built = buildPayrollAllowances(
          allowancesByEmp.get(t.employee_id) ?? [],
          spec.targetMonth,
          minorUnits,
          spec.localizationPack,
        );
        const workedHours = money(HR_DEFAULT_WORKING_DAYS)
          .times(t.scheduled_hours_per_day ?? '8')
          .toFixed();
        const payBasis = t.pay_basis as HrJobPayChangePayBasis;
        const calc =
          spec.localizationPack === 'global'
            ? calculateGlobalPayroll(
                {
                  payBasis,
                  baseWage: t.base_wage,
                  allowances: built.list,
                  ...(t.hourly_rate !== null ? { hourlyRate: t.hourly_rate } : {}),
                  ...(t.piece_rate !== null ? { pieceRate: t.piece_rate } : {}),
                },
                {
                  month: spec.targetMonth,
                  currency: spec.currency,
                  standardWorkingDays: String(HR_DEFAULT_WORKING_DAYS),
                  ...(payBasis === 'hourly' ? { workedHours } : {}),
                  ...(payBasis === 'piece_rate' ? { pieceCount: '1', workedHours } : {}),
                },
                globalRules.filter((r) => r.appliesToAll || r.employeeId === t.employee_id),
              )
            : calculatePayroll(
                {
                  region: t.region as 'I' | 'II' | 'III' | 'IV',
                  contract: t.contract_type as 'indefinite' | 'fixed_term' | 'none',
                  contractTermMonths: t.term_months,
                  resident: t.tax_resident,
                  isForeign: foreignByEmp.get(t.employee_id) ?? false,
                  insured: t.contract_type !== 'none',
                  payBasis,
                  baseWage: t.base_wage,
                  allowances: built.list,
                  ...(t.hourly_rate !== null ? { hourlyRate: t.hourly_rate } : {}),
                  ...(t.piece_rate !== null ? { pieceRate: t.piece_rate } : {}),
                },
                {
                  month: spec.targetMonth,
                  standardWorkingDays: String(HR_DEFAULT_WORKING_DAYS),
                  dependents: [],
                  ...(payBasis === 'hourly' ? { workedHours } : {}),
                  ...(payBasis === 'piece_rate' ? { pieceCount: '1' } : {}),
                },
                PAYROLL_RULES,
              );
        committed = committed.plus(
          money(plan.employer_burden_included ? calc.employerCost : calc.gross),
        );
      }
    }
  }

  const proposedMonthly = plan.employer_burden_included
    ? spec.proposedMonthlyEmployerCostDelta
    : spec.proposedMonthlyGrossDelta;
  if (baseRun && baseRun.month < spec.targetMonth && spec.subjectBeforeForTargetMonth) {
    // Reconcile the earlier baseRun's actual subject line (0 when not yet in baseRun) to the
    // target-month baseline so proposedMonthlyIncrease stays the proposal's true before/after delta.
    const subjectBaseline = spec.subjectBeforeForTargetMonth(
      plan.employer_burden_included,
      subjectLineCount > 0,
    );
    if (subjectBaseline !== undefined) {
      committed = committed.minus(subjectBaseLineTotal).plus(subjectBaseline);
    }
  }
  const projectedTotal = committed.plus(proposedMonthly).plus(spec.oneTimeBonusAmount);
  const headroomAfter = capDec.minus(projectedTotal);

  return {
    planId: plan.id,
    scopeType: plan.scope_type as 'org' | 'department' | 'work_location',
    fiscalYear: plan.fiscal_year,
    periodMonth: plan.period_month,
    capAmount: fmt(capDec),
    currentCommittedMonthly: fmt(committed),
    proposedMonthlyIncrease: fmt(proposedMonthly),
    oneTimeBonusAmount: fmt(spec.oneTimeBonusAmount),
    projectedTotal: fmt(projectedTotal),
    headroomAfter: fmt(headroomAfter),
    exceedsCap: headroomAfter.isNegative(),
    employerBurdenIncluded: plan.employer_burden_included,
  };
}

interface ParticipantContextRow {
  id: string;
  legal_entity_id: string;
  cycle_id: string;
  employee_id: string;
  department_id: string | null;
  step_status: HrReviewStepStatus;
  final_rating_band: HrReviewRatingBand | null;
  final_outcome: HrReviewFinalOutcome | null;
  finalized_at: Date | string | null;
  erased_at: Date | string | null;
  emp_display_name: string;
  emp_user_id: string | null;
  emp_job_title: string | null;
  emp_department_id: string | null;
  emp_home_location_id: string | null;
  emp_is_foreign: boolean;
  emp_status: string;
  emp_erased_at: Date | string | null;
}

async function loadParticipantContext(
  ctx: QueryContext,
  reviewParticipantId: string,
): Promise<ParticipantContextRow> {
  const row = await ctx.trx
    .selectFrom('ludy_hr.review_participant as rp')
    .innerJoin('ludy_hr.payroll_employee as e', (j) =>
      j.onRef('e.org_id', '=', 'rp.org_id').onRef('e.id', '=', 'rp.employee_id'),
    )
    .select([
      'rp.id',
      'rp.legal_entity_id',
      'rp.cycle_id',
      'rp.employee_id',
      'rp.department_id',
      'rp.step_status',
      'rp.final_rating_band',
      'rp.final_outcome',
      'rp.finalized_at',
      'rp.erased_at',
      'e.display_name as emp_display_name',
      'e.user_id as emp_user_id',
      'e.job_title as emp_job_title',
      'e.department_id as emp_department_id',
      'e.home_location_id as emp_home_location_id',
      'e.is_foreign as emp_is_foreign',
      'e.status as emp_status',
      'e.erased_at as emp_erased_at',
    ])
    .where('rp.org_id', '=', ctx.orgId)
    .where('rp.id', '=', reviewParticipantId)
    .executeTakeFirst();
  if (!row || row.erased_at !== null || row.emp_erased_at !== null) {
    throw reviewNotFound();
  }
  await assertLegalEntityAllowed(ctx, row.legal_entity_id);
  return row as ParticipantContextRow;
}

async function runSimulationInternal(
  ctx: QueryContext,
  input: {
    reviewParticipantId: string;
    changeKind: HrJobPayChangeKind;
    effectiveOn: string;
    newPayBasis?: HrJobPayChangePayBasis | null | undefined;
    newBaseWage?: string | null | undefined;
    newHourlyRate?: string | null | undefined;
    newPieceRate?: string | null | undefined;
    allowanceChanges?: readonly HrPerformanceCompAllowanceChange[] | null | undefined;
    kpiBonusAmount?: string | null | undefined;
    bonusPeriodMonth?: string | null | undefined;
  },
) {
  const rp = await loadParticipantContext(ctx, input.reviewParticipantId);
  if (rp.emp_status !== 'active') {
    throw new DomainError('HR_EMPLOYEE_INACTIVE', 409, 'Nhân viên không còn đang làm việc');
  }

  const locale = await readOrgLocaleAndCurrency(ctx.trx, ctx.orgId);
  const currency = locale.baseCurrency;
  const minorUnits = payrollCurrencyMinorUnits(currency);
  const fmt = (v: ReturnType<typeof money>) => formatPayrollAmount(v, minorUnits);

  assertCurrencyPrecision(input.newBaseWage, currency, 'Lương cơ bản mới');
  assertCurrencyPrecision(input.newHourlyRate, currency, 'Đơn giá giờ mới');
  assertCurrencyPrecision(input.newPieceRate, currency, 'Đơn giá sản phẩm mới');
  assertCurrencyPrecision(input.kpiBonusAmount, currency, 'Thưởng KPI');
  if (input.kpiBonusAmount) {
    assertFitsNumeric14_2(input.kpiBonusAmount, 'Thưởng KPI');
  }

  const validatedAllowanceChanges =
    input.allowanceChanges && input.allowanceChanges.length > 0
      ? await validateAllowanceChangesForOrg(
          ctx.trx,
          ctx.orgId,
          rp.legal_entity_id,
          rp.employee_id,
          input.effectiveOn,
          currency,
          locale.localizationPack,
          input.allowanceChanges,
        )
      : [];

  const { allRows, baseline } = await loadBaselineEmployment(
    ctx.trx,
    ctx.orgId,
    rp.legal_entity_id,
    rp.employee_id,
    input.effectiveOn,
  );
  const allRowsAsc = [...allRows].reverse();

  const beforePayBasis = baseline.pay_basis;
  const afterPayBasis: HrJobPayChangePayBasis = input.newPayBasis ?? beforePayBasis;
  const beforeBaseWage = baseline.base_wage;
  const afterBaseWage = input.newBaseWage ?? beforeBaseWage;
  const beforeHourlyRate = baseline.hourly_rate;
  const afterHourlyRate = input.newHourlyRate ?? beforeHourlyRate;
  const beforePieceRate = baseline.piece_rate;
  const afterPieceRate = input.newPieceRate ?? beforePieceRate;

  assertPositiveBasisRate(afterPayBasis, afterHourlyRate, afterPieceRate);

  const payChanged = hasPayDiff({
    previousPayBasis: beforePayBasis,
    newPayBasis: afterPayBasis,
    previousBaseWage: beforeBaseWage,
    newBaseWage: afterBaseWage,
    previousHourlyRate: beforeHourlyRate,
    newHourlyRate: afterHourlyRate,
    previousPieceRate: beforePieceRate,
    newPieceRate: afterPieceRate,
  });

  const {
    payrollEffectiveMonth,
    isMidMonth,
    effectiveDay,
    daysInEffectiveMonth,
  } = resolvePayrollEffectiveMonth(input.effectiveOn);
  const bonusPeriodMonth = input.bonusPeriodMonth ?? payrollEffectiveMonth;
  const oneTimeBonusDec = input.kpiBonusAmount ? money(input.kpiBonusAmount) : ZERO;

  const currentAllowanceRows = (await ctx.trx
    .selectFrom('ludy_hr.recurring_allowance')
    .select([
      'id',
      'code',
      'label',
      'amount',
      'tax_exempt_amount',
      'calc_basis',
      'prorate_cap_days',
      'named_in_contract',
      'effective_from',
      'effective_to',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', rp.legal_entity_id)
    .where('employee_id', '=', rp.employee_id)
    .where('active', '=', true)
    .orderBy('id', 'asc')
    .execute()) as AllowanceRow[];

  const workingBefore = currentAllowanceRows.map(toWorkingAllowance);
  const workingAfter = applyAllowanceChangesInMemory(
    workingBefore,
    validatedAllowanceChanges,
    input.effectiveOn,
  );

  const builtBefore = buildPayrollAllowances(workingBefore, payrollEffectiveMonth, minorUnits, locale.localizationPack);
  const builtAfter = buildPayrollAllowances(workingAfter, payrollEffectiveMonth, minorUnits, locale.localizationPack);

  const beforeTerms = {
    payBasis: beforePayBasis,
    baseWage: beforeBaseWage,
    hourlyRate: beforeHourlyRate,
    pieceRate: beforePieceRate,
  };
  const afterTerms = {
    payBasis: afterPayBasis,
    baseWage: afterBaseWage,
    hourlyRate: afterHourlyRate,
    pieceRate: afterPieceRate,
  };

  const termsOfRow = (row: typeof baseline) => ({
    payBasis: row.pay_basis,
    baseWage: row.base_wage,
    hourlyRate: row.hourly_rate,
    pieceRate: row.piece_rate,
  });

  const bonusOnly = !payChanged && validatedAllowanceChanges.length === 0 && oneTimeBonusDec.gt(0);
  const budgetTargetMonth = bonusOnly ? bonusPeriodMonth : payrollEffectiveMonth;
  const checkSeparateBonusMonth =
    !bonusOnly && oneTimeBonusDec.gt(0) && bonusPeriodMonth !== budgetTargetMonth;
  const recomputeBonusMonthDeltas =
    checkSeparateBonusMonth && bonusPeriodMonth > payrollEffectiveMonth;

  const globalRulesForEmp =
    locale.localizationPack === 'global'
      ? (await loadActiveGlobalDeductionRules(ctx.trx, ctx.orgId, rp.legal_entity_id, [rp.employee_id])).filter(
          (r) => r.appliesToAll || r.employeeId === rp.employee_id,
        )
      : [];
  const depRows =
    locale.localizationPack === 'global'
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_dependent')
          .select(['id', 'registered_on', 'ended_on'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', rp.employee_id)
          .execute();
  const countDepsForMonth = (month: string): number => {
    const mStart = monthStart(month);
    const mEnd = monthEnd(month);
    return depRows.filter((d) => {
      const reg = iso(d.registered_on);
      const end = d.ended_on ? iso(d.ended_on) : null;
      return reg <= mEnd && (end === null || end >= mStart);
    }).length;
  };

  const computeSnapForMonth = (
    termRow: typeof baseline,
    payTerms: { payBasis: HrJobPayChangePayBasis; baseWage: string; hourlyRate: string | null; pieceRate: string | null },
    allowances: readonly WorkingAllowance[],
    month: string,
  ): { calc: PayrollCalculation; snap: HrJobPayChangeSnapshotFigure } => {
    const built = buildPayrollAllowances(allowances, month, minorUnits, locale.localizationPack);
    const monthWorkedHours = money(HR_DEFAULT_WORKING_DAYS)
      .times(termRow.scheduled_hours_per_day ?? '8')
      .toFixed();
    const calc =
      locale.localizationPack === 'global'
        ? calculateGlobalPayroll(
            {
              payBasis: payTerms.payBasis,
              baseWage: payTerms.baseWage,
              allowances: built.list,
              ...(payTerms.hourlyRate !== null ? { hourlyRate: payTerms.hourlyRate } : {}),
              ...(payTerms.pieceRate !== null ? { pieceRate: payTerms.pieceRate } : {}),
            },
            {
              month,
              currency,
              standardWorkingDays: String(HR_DEFAULT_WORKING_DAYS),
              ...(payTerms.payBasis === 'hourly' ? { workedHours: monthWorkedHours } : {}),
              ...(payTerms.payBasis === 'piece_rate' ? { pieceCount: '1', workedHours: monthWorkedHours } : {}),
            },
            globalRulesForEmp,
          )
        : calculatePayroll(
            {
              region: termRow.region,
              contract: termRow.contract_type,
              contractTermMonths: termRow.term_months,
              resident: termRow.tax_resident,
              isForeign: rp.emp_is_foreign,
              insured: termRow.contract_type !== 'none',
              payBasis: payTerms.payBasis,
              baseWage: payTerms.baseWage,
              allowances: built.list,
              ...(payTerms.hourlyRate !== null ? { hourlyRate: payTerms.hourlyRate } : {}),
              ...(payTerms.pieceRate !== null ? { pieceRate: payTerms.pieceRate } : {}),
            },
            {
              month,
              standardWorkingDays: String(HR_DEFAULT_WORKING_DAYS),
              dependents: Array.from({ length: countDepsForMonth(month) }, () => ({ ownMonthlyIncome: '0' })),
              ...(payTerms.payBasis === 'hourly' ? { workedHours: monthWorkedHours } : {}),
              ...(payTerms.payBasis === 'piece_rate' ? { pieceCount: '1' } : {}),
            },
            PAYROLL_RULES,
          );
    return {
      calc,
      snap: mapSnapshot(locale.localizationPack, currency, payTerms, calc),
    };
  };

  const { calc: beforeCalc, snap: before } = computeSnapForMonth(
    baseline,
    beforeTerms,
    workingBefore,
    payrollEffectiveMonth,
  );
  const { calc: afterCalc, snap: after } = computeSnapForMonth(
    baseline,
    afterTerms,
    workingAfter,
    payrollEffectiveMonth,
  );

  const makeBeforeForTargetMonth =
    (termRow: typeof baseline, snap: HrJobPayChangeSnapshotFigure) =>
    (includeEmployerBurden: boolean, hasSubjectInBaseRun: boolean) => {
      if (termRow.pay_basis === 'piece_rate' || afterTerms.payBasis === 'piece_rate') {
        return undefined;
      }
      if (hasSubjectInBaseRun && (termRow.pay_basis !== 'monthly' || afterTerms.payBasis !== 'monthly')) {
        return undefined;
      }
      return money(includeEmployerBurden ? snap.totalEmployerCost : snap.gross);
    };

  let bonusMonthGrossDeltaDec = ZERO;
  let bonusMonthEmployerCostDeltaDec = ZERO;
  let bonusBaselineForBaseDiff: typeof baseline | null = null;
  let bonusBeforeSnapForBaseDiff: HrJobPayChangeSnapshotFigure | null = null;
  if (checkSeparateBonusMonth) {
    // Use the employment terms actually in force in bonusPeriodMonth so earlier base runs always reconcile
    // (including when bonusPeriodMonth < payrollEffectiveMonth) and newer terms supersede earlier pay changes.
    const bonusBaseline = termsInForceForMonth(allRowsAsc, bonusPeriodMonth) ?? baseline;
    const bonusBeforeTerms = termsOfRow(bonusBaseline);
    const bonusBeforeSnap = computeSnapForMonth(
      bonusBaseline,
      bonusBeforeTerms,
      workingBefore,
      bonusPeriodMonth,
    ).snap;
    bonusBaselineForBaseDiff = bonusBaseline;
    bonusBeforeSnapForBaseDiff = bonusBeforeSnap;
    if (recomputeBonusMonthDeltas) {
      const bonusSupersededByNewerTerm = iso(bonusBaseline.effective_from) > input.effectiveOn;
      const bonusAfterTerms = payChanged && !bonusSupersededByNewerTerm ? afterTerms : bonusBeforeTerms;
      const bonusAfterSnap = computeSnapForMonth(
        bonusBaseline,
        bonusAfterTerms,
        workingAfter,
        bonusPeriodMonth,
      ).snap;
      bonusMonthGrossDeltaDec = money(bonusAfterSnap.gross).minus(bonusBeforeSnap.gross);
      bonusMonthEmployerCostDeltaDec = money(bonusAfterSnap.totalEmployerCost).minus(
        bonusBeforeSnap.totalEmployerCost,
      );
    }
  }

  const primaryTerm = termsInForceForMonth(allRowsAsc, budgetTargetMonth) ?? baseline;
  const primarySupersededByNewerTerm = iso(primaryTerm.effective_from) > input.effectiveOn;
  const primaryBeforeTerms = termsOfRow(primaryTerm);
  const primaryAfterTerms =
    !bonusOnly && payChanged && !primarySupersededByNewerTerm ? afterTerms : primaryBeforeTerms;
  const primaryBeforeSnap =
    !bonusOnly && primaryTerm.id === baseline.id
      ? before
      : computeSnapForMonth(primaryTerm, primaryBeforeTerms, workingBefore, budgetTargetMonth).snap;
  const primaryAfterSnap = bonusOnly
    ? primaryBeforeSnap
    : primaryTerm.id === baseline.id
      ? after
      : computeSnapForMonth(primaryTerm, primaryAfterTerms, workingAfter, budgetTargetMonth).snap;
  const primaryGrossDeltaDec = bonusOnly
    ? ZERO
    : money(primaryAfterSnap.gross).minus(primaryBeforeSnap.gross);
  const primaryEmployerCostDeltaDec = bonusOnly
    ? ZERO
    : money(primaryAfterSnap.totalEmployerCost).minus(primaryBeforeSnap.totalEmployerCost);
  const primaryBeforeForTargetMonth = makeBeforeForTargetMonth(primaryTerm, primaryBeforeSnap);

  const bonusBeforeForTargetMonth =
    checkSeparateBonusMonth && bonusBaselineForBaseDiff && bonusBeforeSnapForBaseDiff
      ? makeBeforeForTargetMonth(bonusBaselineForBaseDiff, bonusBeforeSnapForBaseDiff)
      : undefined;

  const grossDeltaDec = money(after.gross).minus(before.gross);
  const employerCostDeltaDec = money(after.totalEmployerCost).minus(before.totalEmployerCost);
  const deltas = {
    gross: fmt(grossDeltaDec),
    employeeDeductions: fmt(money(after.employeeDeductions).minus(before.employeeDeductions)),
    taxWithholding: fmt(money(after.taxWithholding).minus(before.taxWithholding)),
    net: fmt(money(after.net).minus(before.net)),
    employerStatutoryCost: fmt(money(after.employerStatutoryCost).minus(before.employerStatutoryCost)),
    totalEmployerCost: fmt(employerCostDeltaDec),
  };

  const allowanceMonthlyDelta = builtAfter.monthlyTotal.minus(builtBefore.monthlyTotal);
  const remainingDays = daysInEffectiveMonth - effectiveDay + 1;
  const midMonthProRataDelta =
    isMidMonth && (payChanged || validatedAllowanceChanges.length > 0)
      ? fmt(roundPayrollAmount(grossDeltaDec.times(remainingDays).div(daysInEffectiveMonth), minorUnits))
      : fmt(ZERO);

  const beforeGrossDec = money(before.gross);
  const payDeltaPct = beforeGrossDec.gt(0)
    ? grossDeltaDec.div(beforeGrossDec).times(100).toDecimalPlaces(2).toFixed(2)
    : null;

  const [activeProposalRow, activeBonusRow, primaryBudgetImpact, bonusMonthImpact] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.employee_lifecycle_change')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('review_participant_id', '=', rp.id)
      .where('status', 'in', ['pending_approval', 'scheduled', 'applied'])
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.kpi_commission_entry')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('review_participant_id', '=', rp.id)
      .where('status', 'in', ['draft', 'approved'])
      .executeTakeFirst(),
    computeBudgetImpactForScope(ctx.trx, ctx.orgId, {
      legalEntityId: rp.legal_entity_id,
      departmentId: rp.emp_department_id,
      homeLocationId: rp.emp_home_location_id,
      targetMonth: budgetTargetMonth,
      currency,
      localizationPack: locale.localizationPack,
      proposedMonthlyGrossDelta: primaryGrossDeltaDec,
      proposedMonthlyEmployerCostDelta: primaryEmployerCostDeltaDec,
      oneTimeBonusAmount: bonusPeriodMonth === budgetTargetMonth ? oneTimeBonusDec : ZERO,
      subjectEmployeeId: rp.employee_id,
      subjectBeforeForTargetMonth: primaryBeforeForTargetMonth,
    }),
    checkSeparateBonusMonth
      ? computeBudgetImpactForScope(ctx.trx, ctx.orgId, {
          legalEntityId: rp.legal_entity_id,
          departmentId: rp.emp_department_id,
          homeLocationId: rp.emp_home_location_id,
          targetMonth: bonusPeriodMonth,
          currency,
          localizationPack: locale.localizationPack,
          // Recompute deltas for bonusPeriodMonth so temporary allowances expiring before the bonus month are excluded.
          proposedMonthlyGrossDelta: bonusMonthGrossDeltaDec,
          proposedMonthlyEmployerCostDelta: bonusMonthEmployerCostDeltaDec,
          oneTimeBonusAmount: oneTimeBonusDec,
          subjectEmployeeId: rp.employee_id,
          subjectBeforeForTargetMonth: bonusBeforeForTargetMonth,
        })
      : Promise.resolve(null),
  ]);
  const budgetImpact =
    bonusMonthImpact?.exceedsCap && !primaryBudgetImpact?.exceedsCap
      ? bonusMonthImpact
      : primaryBudgetImpact;

  const lockedPayrollMonths: string[] = [];
  const monthsToCheck = new Set<string>();
  if (payChanged || validatedAllowanceChanges.length > 0) {
    monthsToCheck.add(payrollEffectiveMonth);
  }
  if (oneTimeBonusDec.gt(0)) {
    monthsToCheck.add(bonusPeriodMonth);
  }
  for (const month of monthsToCheck) {
    const lockRes = await sql<{ locked: boolean | null }>`
      SELECT ludy_hr.hr_stage6b_payroll_run_locked(
        ${ctx.orgId}::uuid,
        ${rp.legal_entity_id}::uuid,
        ${month}
      ) AS locked
    `.execute(ctx.trx);
    if (lockRes.rows[0]?.locked !== false) {
      lockedPayrollMonths.push(month);
    }
  }

  const simulation: HrPerformanceCompSimulateResult = {
    reviewParticipantId: rp.id,
    employeeId: rp.employee_id,
    legalEntityId: rp.legal_entity_id,
    localizationPack: locale.localizationPack,
    currency,
    effectiveOn: input.effectiveOn,
    payrollEffectiveMonth,
    bonusPeriodMonth,
    isMidMonth,
    midMonthProRataDelta,
    hasPayChange: payChanged,
    hasAllowanceChange: validatedAllowanceChanges.length > 0,
    hasBonusProposal: oneTimeBonusDec.gt(0),
    requiresStepUpMfa: true,
    payDeltaPct,
    oneTimeBonusAmount: fmt(oneTimeBonusDec),
    allowanceMonthlyBefore: fmt(builtBefore.monthlyTotal),
    allowanceMonthlyAfter: fmt(builtAfter.monthlyTotal),
    allowanceMonthlyDelta: fmt(allowanceMonthlyDelta),
    before,
    after,
    deltas,
    budgetImpact,
    hasActiveProposal: activeProposalRow !== undefined,
    hasActiveBonus: activeBonusRow !== undefined,
    lockedPayrollMonths,
  };

  return {
    rp,
    locale,
    baseline,
    beforeCalc,
    afterCalc,
    validatedAllowanceChanges,
    simulation,
  };
}

// ---------------------------------------------------------------------------
// 1. hr.performance_comp.cycle_workbench
// ---------------------------------------------------------------------------

export const performanceCompCycleWorkbench = defineQuery({
  name: 'hr.performance_comp.cycle_workbench',
  input: zHrPerformanceCompCycleWorkbenchInput,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrPerformanceCompCycleWorkbenchResult> => {
    userOf(ctx.actor);
    const cycle = await ctx.trx
      .selectFrom('ludy_hr.review_cycle')
      .select(['id', 'legal_entity_id', 'title', 'period_label', 'okr_quarter', 'ends_on'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.cycleId)
      .executeTakeFirst();
    if (!cycle) {
      throw new DomainError('HR_REVIEW_CYCLE_NOT_FOUND', 404, 'Không tìm thấy kỳ đánh giá nhân sự này');
    }
    await assertLegalEntityAllowed(ctx, cycle.legal_entity_id);
    if (input.legalEntityId && input.legalEntityId !== cycle.legal_entity_id) {
      throw new DomainError('FORBIDDEN', 403, 'Kỳ đánh giá không thuộc pháp nhân được chọn');
    }

    const locale = await readOrgLocaleAndCurrency(ctx.trx, ctx.orgId);
    const currency = locale.baseCurrency;
    const minorUnits = payrollCurrencyMinorUnits(currency);
    const fmt = (v: ReturnType<typeof money>) => formatPayrollAmount(v, minorUnits);

    let q = ctx.trx
      .selectFrom('ludy_hr.review_participant as rp')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'rp.org_id').onRef('e.id', '=', 'rp.employee_id'),
      )
      .leftJoin('ludy_hr.department as d', (j) =>
        j.onRef('d.org_id', '=', 'rp.org_id').onRef('d.id', '=', 'rp.department_id'),
      )
      .select([
        'rp.id',
        'rp.employee_id',
        'rp.legal_entity_id',
        'rp.department_id',
        'd.name as department_name',
        'e.display_name',
        'e.job_title',
        'rp.step_status',
        'rp.final_rating_band',
        'rp.final_outcome',
        'rp.finalized_at',
      ])
      .where('rp.org_id', '=', ctx.orgId)
      .where('rp.cycle_id', '=', cycle.id)
      .where('rp.erased_at', 'is', null)
      .where('e.erased_at', 'is', null)
      .where(legalEntityScopeSql('rp.legal_entity_id'));

    if (input.onlyFinalized) {
      q = q.where('rp.step_status', '=', 'finalized');
    }

    const rows = await q.orderBy('e.display_name', 'asc').limit(input.limit).execute();
    const empIds = [...new Set(rows.map((r) => r.employee_id))];
    const rpIds = rows.map((r) => r.id);
    const todayVn = vietnamToday();
    const refMonth = iso(cycle.ends_on).slice(0, 7);

    const [termsRows, allowanceRows, okrRows, changeRows, bonusRows, budgetImpact] = await Promise.all([
      empIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.payroll_employment')
            .distinctOn('employee_id')
            .select(['employee_id', 'pay_basis', 'base_wage', 'hourly_rate', 'piece_rate'])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', cycle.legal_entity_id)
            .where('employee_id', 'in', empIds)
            .where('effective_from', '<=', todayVn)
            .orderBy('employee_id', 'asc')
            .orderBy('effective_from', 'desc')
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .execute()
        : Promise.resolve([]),
      empIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.recurring_allowance')
            .select([
              'id',
              'employee_id',
              'code',
              'label',
              'amount',
              'tax_exempt_amount',
              'calc_basis',
              'prorate_cap_days',
              'named_in_contract',
              'effective_from',
              'effective_to',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', cycle.legal_entity_id)
            .where('employee_id', 'in', empIds)
            .where('active', '=', true)
            .orderBy('id', 'asc')
            .execute()
        : Promise.resolve([]),
      empIds.length > 0
        ? (() => {
            let okrQ = ctx.trx
              .selectFrom('ludy_hr.okr_objective')
              .select(['id', 'owner_employee_id', 'quarter'])
              .where('org_id', '=', ctx.orgId)
              .where('legal_entity_id', '=', cycle.legal_entity_id)
              .where('owner_employee_id', 'in', empIds)
              .where('status', '<>', 'archived');
            if (cycle.okr_quarter) {
              okrQ = okrQ.where('quarter', '=', cycle.okr_quarter);
            }
            return okrQ.execute();
          })()
        : Promise.resolve([]),
      rpIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.employee_lifecycle_change as c')
            .leftJoin('ludy_hr.contract_addendum as a', (j) =>
              j.onRef('a.org_id', '=', 'c.org_id').onRef('a.id', '=', 'c.contract_addendum_id'),
            )
            .select([
              'c.id',
              'c.review_participant_id',
              'c.change_kind',
              'c.effective_on',
              'c.status',
              'c.contract_addendum_id',
              'c.allowance_changes',
              'a.status as addendum_status',
              'a.esign_status as addendum_esign_status',
            ])
            .where('c.org_id', '=', ctx.orgId)
            .where('c.review_participant_id', 'in', rpIds)
            .orderBy('c.created_at', 'desc')
            .execute()
        : Promise.resolve([]),
      rpIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.kpi_commission_entry')
            .select(['id', 'review_participant_id', 'period_month', 'amount', 'status', 'payroll_run_id'])
            .where('org_id', '=', ctx.orgId)
            .where('review_participant_id', 'in', rpIds)
            .orderBy('created_at', 'desc')
            .execute()
        : Promise.resolve([]),
      computeBudgetImpactForScope(ctx.trx, ctx.orgId, {
        legalEntityId: cycle.legal_entity_id,
        departmentId: null,
        homeLocationId: null,
        targetMonth: refMonth,
        currency,
        localizationPack: locale.localizationPack,
        proposedMonthlyGrossDelta: ZERO,
        proposedMonthlyEmployerCostDelta: ZERO,
        oneTimeBonusAmount: ZERO,
      }),
    ]);

    const filteredOkrs = cycle.okr_quarter
      ? okrRows.filter((o) => o.quarter === cycle.okr_quarter)
      : okrRows;
    const okrIds = filteredOkrs.map((o) => o.id);
    const krRows =
      okrIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_hr.okr_key_result')
            .select(['objective_id', 'metric_type', 'current_value', 'target_value', 'progress_pct'])
            .where('org_id', '=', ctx.orgId)
            .where('objective_id', 'in', okrIds)
            .execute()
        : [];

    const krsByObj = new Map<string, Array<{ progressPct: string }>>();
    for (const kr of krRows) {
      const list = krsByObj.get(kr.objective_id) ?? [];
      const pct =
        kr.progress_pct !== null && kr.progress_pct !== undefined
          ? money(kr.progress_pct).toDecimalPlaces(2).toFixed(2)
          : computeKrProgressPct(kr.metric_type, String(kr.current_value), String(kr.target_value));
      list.push({ progressPct: pct });
      krsByObj.set(kr.objective_id, list);
    }

    const okrPctByEmp = new Map<string, { count: number; totalPct: ReturnType<typeof money> }>();
    for (const obj of filteredOkrs) {
      if (!obj.owner_employee_id) continue;
      const pctStr = computeObjectiveProgressPct(krsByObj.get(obj.id) ?? []);
      const cur = okrPctByEmp.get(obj.owner_employee_id) ?? { count: 0, totalPct: ZERO };
      cur.count += 1;
      cur.totalPct = cur.totalPct.plus(money(pctStr));
      okrPctByEmp.set(obj.owner_employee_id, cur);
    }

    const termsByEmp = new Map(termsRows.map((t) => [t.employee_id, t]));
    const allowancesByEmp = new Map<string, typeof allowanceRows>();
    for (const a of allowanceRows) {
      const list = allowancesByEmp.get(a.employee_id) ?? [];
      list.push(a);
      allowancesByEmp.set(a.employee_id, list);
    }
    const changeByRp = new Map<string, (typeof changeRows)[number]>();
    for (const c of changeRows) {
      if (!c.review_participant_id) continue;
      const prev = changeByRp.get(c.review_participant_id);
      const isActive = c.status === 'pending_approval' || c.status === 'scheduled' || c.status === 'applied';
      if (!prev || (isActive && prev.status !== 'pending_approval' && prev.status !== 'scheduled' && prev.status !== 'applied')) {
        changeByRp.set(c.review_participant_id, c);
      }
    }
    const bonusByRp = new Map<string, (typeof bonusRows)[number]>();
    for (const b of bonusRows) {
      if (!b.review_participant_id) continue;
      const prev = bonusByRp.get(b.review_participant_id);
      const isActive = b.status === 'draft' || b.status === 'approved';
      if (!prev || (isActive && prev.status !== 'draft' && prev.status !== 'approved')) {
        bonusByRp.set(b.review_participant_id, b);
      }
    }

    const items: HrPerformanceCompWorkbenchItem[] = rows.map((r) => {
      const terms = termsByEmp.get(r.employee_id);
      const empAllowances = allowancesByEmp.get(r.employee_id) ?? [];
      const working = empAllowances.map((a) => toWorkingAllowance(a as AllowanceRow));
      const built = buildPayrollAllowances(working, refMonth, minorUnits, locale.localizationPack);
      const okrStat = okrPctByEmp.get(r.employee_id);
      const ch = changeByRp.get(r.id);
      const bn = bonusByRp.get(r.id);

      return {
        reviewParticipantId: r.id,
        employeeId: r.employee_id,
        employeeName: r.display_name,
        legalEntityId: r.legal_entity_id,
        departmentId: r.department_id,
        departmentName: r.department_name,
        jobTitle: r.job_title,
        stepStatus: r.step_status,
        finalRatingBand: r.final_rating_band,
        finalOutcome: r.final_outcome,
        finalizedAt: isoTimestamp(r.finalized_at),
        okrCount: okrStat?.count ?? 0,
        okrAvgProgressPct:
          okrStat && okrStat.count > 0
            ? okrStat.totalPct.div(okrStat.count).toDecimalPlaces(2).toFixed(2)
            : null,
        currency,
        payBasis: (terms?.pay_basis as HrJobPayChangePayBasis | undefined) ?? null,
        currentBaseWage: terms ? normalizeDecimalNullable(terms.base_wage, minorUnits) : null,
        currentHourlyRate: terms ? normalizeDecimalNullable(terms.hourly_rate, minorUnits) : null,
        currentPieceRate: terms ? normalizeDecimalNullable(terms.piece_rate, minorUnits) : null,
        activeAllowances: empAllowances.map((a) => ({
          id: a.id,
          code: a.code,
          label: a.label,
          amount: fmt(money(a.amount)),
          taxExemptAmount: fmt(money(a.tax_exempt_amount)),
          calcBasis: a.calc_basis,
          prorateCapDays: a.prorate_cap_days,
          namedInContract: a.named_in_contract,
          effectiveFrom: a.effective_from !== null ? iso(a.effective_from) : null,
          effectiveTo: a.effective_to !== null ? iso(a.effective_to) : null,
        })),
        activeAllowanceMonthlyTotal: fmt(built.monthlyTotal),
        linkedChange: ch
          ? {
              id: ch.id,
              changeKind: ch.change_kind as HrJobPayChangeKind,
              effectiveOn: iso(ch.effective_on),
              status: ch.status as HrJobPayChangeStatus,
              contractAddendumId: ch.contract_addendum_id,
              addendumStatus: ch.addendum_status,
              addendumEsignStatus: ch.addendum_esign_status,
              allowanceChangeCount: Array.isArray(ch.allowance_changes) ? ch.allowance_changes.length : 0,
            }
          : null,
        linkedBonus: bn
          ? {
              id: bn.id,
              periodMonth: bn.period_month,
              amount: fmt(money(bn.amount)),
              status: bn.status as HrKpiCommissionStatus,
              payrollRunId: bn.payroll_run_id,
            }
          : null,
      };
    });

    return {
      cycleId: cycle.id,
      cycleTitle: cycle.title,
      periodLabel: cycle.period_label,
      okrQuarter: cycle.okr_quarter,
      legalEntityId: cycle.legal_entity_id,
      localizationPack: locale.localizationPack,
      currency,
      budgetSummary: budgetImpact
        ? {
            periodMonth: budgetImpact.periodMonth ?? refMonth,
            scopeType: budgetImpact.scopeType,
            capAmount: budgetImpact.capAmount,
            currentCommittedMonthly: budgetImpact.currentCommittedMonthly,
            headroomAmount: budgetImpact.headroomAfter,
          }
        : null,
      items,
    };
  },
});

// ---------------------------------------------------------------------------
// 2. hr.performance_comp.simulate
// ---------------------------------------------------------------------------

export const performanceCompSimulate = defineQuery({
  name: 'hr.performance_comp.simulate',
  input: zHrPerformanceCompSimulateInput,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrPerformanceCompSimulateResult> => {
    userOf(ctx.actor);
    const { simulation } = await runSimulationInternal(ctx, input);
    return simulation;
  },
});

// ---------------------------------------------------------------------------
// 3. hr.performance_comp.propose
// ---------------------------------------------------------------------------

export const performanceCompPropose = defineCommand({
  name: 'hr.performance_comp.propose',
  input: zHrPerformanceCompProposeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.review_participant', id: input.reviewParticipantId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_lifecycle_change', [
      'org_id',
      'id',
      'legal_entity_id',
      'employee_id',
      'change_kind',
      'effective_on',
      'status',
      'currency',
      'previous_job_title',
      'new_job_title',
      'previous_department_id',
      'new_department_id',
      'previous_home_location_id',
      'new_home_location_id',
      'previous_manager_employee_id',
      'new_manager_employee_id',
      'previous_pay_basis',
      'new_pay_basis',
      'previous_base_wage',
      'new_base_wage',
      'previous_hourly_rate',
      'new_hourly_rate',
      'previous_piece_rate',
      'new_piece_rate',
      'reason_code',
      'note',
      'contract_addendum_id',
      'review_participant_id',
      'allowance_changes',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', [
      'org_id',
      'id',
      'legal_entity_id',
      'employee_id',
      'employment_id',
      'addendum_number',
      'effective_on',
      'change_summary',
      'previous_pay_rate',
      'new_pay_rate',
      'previous_title',
      'new_title',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', [
      'org_id',
      'id',
      'legal_entity_id',
      'employee_id',
      'period_month',
      'kind',
      'amount',
      'title',
      'note',
      'status',
      'review_participant_id',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrPerformanceCompProposeResult> => {
    const callerUserId = userOf(ctx.actor);

    const preRp = await ctx.trx
      .selectFrom('ludy_hr.review_participant')
      .select(['id', 'employee_id', 'legal_entity_id', 'step_status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.reviewParticipantId)
      .executeTakeFirst();
    if (!preRp || preRp.erased_at !== null) throw reviewNotFound();
    await assertLegalEntityAllowed(ctx, preRp.legal_entity_id);
    if (preRp.step_status !== 'finalized') throw reviewNotFinalized();

    // Acquire payroll month lock before per-employee erasure lock (matching kpiCommissionCreate).
    if (input.kpiBonusAmount) {
      const { payrollEffectiveMonth } = resolvePayrollEffectiveMonth(input.effectiveOn);
      await lockOvertimeRun(
        ctx.trx,
        ctx.orgId,
        preRp.legal_entity_id,
        input.bonusPeriodMonth ?? payrollEffectiveMonth,
      );
    }

    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRp.employee_id);
    const employee = await loadEmployee(ctx, preRp.employee_id);
    requireActive(employee);

    // Prevent proposing compensation for oneself unless sole-owner org.
    const role = requireStage6bRole(ctx.role);
    if (employee.user_id !== null && employee.user_id === callerUserId) {
      const soleOwner = await isSoleOwnerOrg(ctx.trx, ctx.orgId, callerUserId, role);
      if (!soleOwner) throw selfProposalBlocked();
    }

    const { rp, locale, baseline, validatedAllowanceChanges, simulation } = await runSimulationInternal(ctx, input);
    if (rp.step_status !== 'finalized') throw reviewNotFinalized();

    const empProfile = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['job_title', 'department_id', 'home_location_id', 'manager_employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', rp.employee_id)
      .executeTakeFirstOrThrow();

    const titleChanged =
      input.newJobTitle !== undefined &&
      input.newJobTitle !== null &&
      input.newJobTitle.trim() !== empProfile.job_title;
    const needsLifecycleChange =
      simulation.hasPayChange || simulation.hasAllowanceChange || titleChanged;
    const needsBonus = simulation.hasBonusProposal;

    if (!needsLifecycleChange && !needsBonus) throw noDelta();
    if (needsLifecycleChange && simulation.hasActiveProposal) throw duplicateProposal();
    if (needsBonus && simulation.hasActiveBonus) throw duplicateBonus();
    if (!needsLifecycleChange && input.createAddendumDraft === true) {
      throw new DomainError(
        'HR_ADDENDUM_REQUIRES_LIFECYCLE_CHANGE',
        422,
        'Chỉ tạo phụ lục hợp đồng khi có thay đổi lương, chức danh hoặc phụ cấp định kỳ',
      );
    }
    if (needsBonus) {
      await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, rp.legal_entity_id, simulation.bonusPeriodMonth);
    }

    const currency = locale.baseCurrency;
    const minorUnits = payrollCurrencyMinorUnits(currency);

    const effectivePayBasis = input.newPayBasis ?? baseline.pay_basis;
    if (simulation.hasPayChange) {
      resolvePreservedProbationTerms({
        changeKind: input.changeKind,
        effectiveOn: input.effectiveOn,
        baselinePayBasis: baseline.pay_basis,
        nextPayBasis: effectivePayBasis,
        probationRoleTier: baseline.probation_role_tier,
        probationEndOn: baseline.probation_end_on,
        probationWage: baseline.probation_wage,
      });
    }

    let createdChangeView = null;
    let contractAddendumId: string | null = null;

    if (needsLifecycleChange) {
      const baseWageChanged =
        input.newBaseWage !== undefined &&
        input.newBaseWage !== null &&
        !moneyEqualNullable(input.newBaseWage, baseline.base_wage);
      const nonMonthlyRateChanged =
        (input.newHourlyRate !== undefined &&
          input.newHourlyRate !== null &&
          !moneyEqualNullable(input.newHourlyRate, baseline.hourly_rate)) ||
        (input.newPieceRate !== undefined &&
          input.newPieceRate !== null &&
          !moneyEqualNullable(input.newPieceRate, baseline.piece_rate));
      const canStatePayInAddendum =
        !simulation.hasPayChange ||
        (locale.localizationPack === 'vn' &&
          currency.trim().toUpperCase() === 'VND' &&
          baseline.pay_basis === 'monthly' &&
          effectivePayBasis === 'monthly' &&
          !nonMonthlyRateChanged &&
          baseWageChanged);

      if (input.createAddendumDraft === true) {
        if (!canStatePayInAddendum) {
          throw new DomainError(
            'HR_ADDENDUM_UNSUPPORTED_PAY_BASIS_OR_CURRENCY',
            422,
            'Phụ lục hợp đồng tự động chỉ hỗ trợ điều chỉnh lương tháng bằng VND theo chuẩn Việt Nam',
          );
        }
        const addendumId = randomUUID();
        const addendumNumber =
          input.addendumNumber ??
          `PL-${input.effectiveOn.replaceAll('-', '')}-${addendumId.slice(0, 6).toUpperCase()}`;
        const allowanceLines = validatedAllowanceChanges.map((item) => {
          if (item.op === 'deactivate') {
            return `Ngưng phụ cấp ${item.code} đến ${item.effectiveTo ?? input.effectiveOn}`;
          }
          const basisText =
            item.calcBasis === 'per_worked_day'
              ? item.prorateCapDays !== null && item.prorateCapDays !== undefined
                ? `/ngày công (tối đa ${item.prorateCapDays} ngày)`
                : '/ngày công'
              : '/tháng';
          const rangeText = item.effectiveTo
            ? `từ ${item.effectiveFrom ?? input.effectiveOn} đến ${item.effectiveTo}`
            : `từ ${item.effectiveFrom ?? input.effectiveOn}`;
          return `${item.label} (${item.code}): ${item.amount} ${currency}${basisText} ${rangeText}`;
        });
        const changeSummary =
          input.addendumSummary ??
          [
            `Điều chỉnh lương thưởng theo đánh giá (${input.changeKind}), hiệu lực từ ${input.effectiveOn}.`,
            ...(allowanceLines.length > 0 ? [`Phụ cấp: ${allowanceLines.join('; ')}.`] : []),
          ]
            .join(' ')
            .slice(0, 2000);

        const insertedAddendum = await ctx.trx
          .insertInto('ludy_hr.contract_addendum')
          .values({
            org_id: ctx.orgId,
            id: addendumId,
            legal_entity_id: rp.legal_entity_id,
            employee_id: rp.employee_id,
            employment_id: baseline.id,
            addendum_number: addendumNumber,
            effective_on: input.effectiveOn,
            change_summary: changeSummary,
            previous_pay_rate: simulation.hasPayChange ? normalizeAddendumPayRate(baseline.base_wage) : null,
            new_pay_rate: simulation.hasPayChange ? normalizeAddendumPayRate(input.newBaseWage) : null,
            previous_title: titleChanged ? empProfile.job_title : null,
            new_title: titleChanged ? input.newJobTitle!.trim() : null,
            status: 'draft',
            created_by: callerUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        contractAddendumId = insertedAddendum.id;
      }

      try {
        const insertedChange = await ctx.trx
          .insertInto('ludy_hr.employee_lifecycle_change')
          .values({
            org_id: ctx.orgId,
            id: randomUUID(),
            legal_entity_id: rp.legal_entity_id,
            employee_id: rp.employee_id,
            change_kind: input.changeKind,
            effective_on: input.effectiveOn,
            status: 'pending_approval',
            currency,
            previous_job_title: empProfile.job_title,
            new_job_title: titleChanged ? input.newJobTitle!.trim() : null,
            previous_department_id: empProfile.department_id,
            new_department_id: null,
            previous_home_location_id: empProfile.home_location_id,
            new_home_location_id: null,
            previous_manager_employee_id: empProfile.manager_employee_id,
            new_manager_employee_id: null,
            previous_pay_basis: baseline.pay_basis,
            new_pay_basis: input.newPayBasis ?? null,
            previous_base_wage: normalizeDecimalNullable(baseline.base_wage, minorUnits),
            new_base_wage: normalizeDecimalNullable(input.newBaseWage, minorUnits),
            previous_hourly_rate: normalizeDecimalNullable(baseline.hourly_rate, minorUnits),
            new_hourly_rate: normalizeDecimalNullable(input.newHourlyRate, minorUnits),
            previous_piece_rate: normalizeDecimalNullable(baseline.piece_rate, minorUnits),
            new_piece_rate: normalizeDecimalNullable(input.newPieceRate, minorUnits),
            reason_code: input.reasonCode ?? 'performance_review',
            note: input.note ?? null,
            contract_addendum_id: contractAddendumId,
            review_participant_id: rp.id,
            allowance_changes:
              validatedAllowanceChanges.length > 0 ? JSON.stringify(validatedAllowanceChanges) : null,
            created_by: callerUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        createdChangeView = mapLifecycleChangeView(insertedChange);
      } catch (err) {
        if (isPgUniqueViolation(err)) throw duplicateProposal();
        throw err;
      }
    }

    let createdBonus: HrPerformanceCompProposeResult['bonusEntry'] = null;
    if (needsBonus && input.kpiBonusAmount) {
      assertFitsNumeric14_2(input.kpiBonusAmount, 'Thưởng KPI');
      const bonusAmount = money(input.kpiBonusAmount).toFixed();
      try {
        const insertedBonus = await ctx.trx
          .insertInto('ludy_hr.kpi_commission_entry')
          .values({
            org_id: ctx.orgId,
            id: randomUUID(),
            legal_entity_id: rp.legal_entity_id,
            employee_id: rp.employee_id,
            period_month: simulation.bonusPeriodMonth,
            kind: 'kpi_bonus',
            amount: bonusAmount,
            title: input.bonusTitle ?? `Performance bonus (${simulation.bonusPeriodMonth})`,
            note: input.note ?? null,
            status: 'draft',
            review_participant_id: rp.id,
            created_by: callerUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returning(['id', 'period_month', 'amount', 'status', 'review_participant_id'])
          .executeTakeFirstOrThrow();
        createdBonus = {
          id: insertedBonus.id,
          periodMonth: insertedBonus.period_month,
          amount: formatPayrollAmount(money(insertedBonus.amount), minorUnits),
          status: insertedBonus.status as HrKpiCommissionStatus,
          reviewParticipantId: insertedBonus.review_participant_id!,
        };
      } catch (err) {
        if (isPgUniqueViolation(err)) throw duplicateBonus();
        throw err;
      }
    }

    // Zero raw amounts or names in WORM audit event.
    ctx.audit({
      reviewParticipantId: rp.id,
      employeeId: rp.employee_id,
      legalEntityId: rp.legal_entity_id,
      changeKind: input.changeKind,
      effectiveOn: input.effectiveOn,
      hasLifecycleChange: createdChangeView !== null,
      ...(createdChangeView ? { changeId: createdChangeView.id } : {}),
      allowanceChangeCount: validatedAllowanceChanges.length,
      hasBonusProposal: createdBonus !== null,
      ...(createdBonus ? { bonusEntryId: createdBonus.id, bonusPeriodMonth: createdBonus.periodMonth } : {}),
      createdAddendumDraft: contractAddendumId !== null,
      ...(contractAddendumId ? { contractAddendumId } : {}),
    });

    return {
      reviewParticipantId: rp.id,
      employeeId: rp.employee_id,
      legalEntityId: rp.legal_entity_id,
      change: createdChangeView,
      bonusEntry: createdBonus,
      budgetImpact: simulation.budgetImpact,
      allowanceChangeCount: validatedAllowanceChanges.length,
      contractAddendumId,
    };
  },
});

// ---------------------------------------------------------------------------
// 4. Pseudonymized source & audit for Ly's 4-check brief
// ---------------------------------------------------------------------------

export interface HrPerformanceCompBriefSourceData {
  reviewParticipantId: string;
  lang: 'vi' | 'en';
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  source: {
    localizationPack: LocalizationPack;
    currency: string;
    changeKind: HrJobPayChangeKind;
    employeeAlias: string;
    departmentAlias: string | null;
    effectiveOn: string;
    payrollEffectiveMonth: string;
    isMidMonth: boolean;
    midMonthProRataDelta: string;
    hasPayChange: boolean;
    hasAllowanceChange: boolean;
    allowanceChangeCount: number;
    hasBonusProposal: boolean;
    oneTimeBonusAmount: string;
    grossBefore: string;
    grossAfter: string;
    netBefore: string;
    netAfter: string;
    employerCostBefore: string;
    employerCostAfter: string;
    payDeltaPct: string | null;
    hasActiveProposal: boolean;
    hasActiveBonus: boolean;
    budgetExceedsCap: boolean;
    budgetHeadroomAfter: string | null;
    lockedPayrollMonths: string[];
    belowMinimumWage: boolean;
    minimumWageFloor: string | null;
    minimumWageActual: string | null;
    crossesSocialCeiling: boolean;
    crossesUnemploymentCeiling: boolean;
  };
  forbiddenTerms: string[];
}

export const performanceCompBriefRead = defineQuery({
  name: 'hr.performance_comp.brief_read',
  input: zHrPerformanceCompBriefAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.review_participant', id: input.reviewParticipantId }),
  handler: async (ctx, input): Promise<HrPerformanceCompBriefSourceData> => {
    userOf(ctx.actor);
    const { rp, baseline, beforeCalc, afterCalc, validatedAllowanceChanges, simulation } =
      await runSimulationInternal(ctx, input);

    const [aiMeta, entity, dept] = await Promise.all([
      readHrSelfAiMeta(ctx, false),
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select('name')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', rp.legal_entity_id)
        .executeTakeFirst(),
      rp.emp_department_id
        ? ctx.trx
            .selectFrom('ludy_hr.department')
            .select('name')
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', rp.emp_department_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);

    const forbidden = new Set<string>();
    for (const term of [
      rp.emp_display_name,
      rp.emp_job_title,
      input.newJobTitle,
      entity?.name,
      dept?.name,
      rp.id,
      rp.employee_id,
      rp.legal_entity_id,
      rp.emp_department_id,
    ]) {
      const trimmed = term?.trim();
      if (trimmed && trimmed !== HR_ERASED_NAME) forbidden.add(trimmed);
    }

    let belowMinimumWage = false;
    let minimumWageFloor: string | null = null;
    let minimumWageActual: string | null = null;
    let crossesSocialCeiling = false;
    let crossesUnemploymentCeiling = false;

    if (simulation.localizationPack === 'vn' && (simulation.hasPayChange || simulation.hasAllowanceChange)) {
      const minCheck = afterCalc.checks.find((c) => c.id === 'minimum_wage');
      if (minCheck) {
        minimumWageActual = minCheck.actual;
        minimumWageFloor = minCheck.limit;
        belowMinimumWage = !minCheck.ok;
      } else {
        const minRule = ruleInForce(PAYROLL_RULES, 'minimum_wage', baseline.region, input.effectiveOn);
        if (minRule && simulation.after.payBasis === 'monthly' && money(simulation.after.baseWage).lt(minRule.value.monthly)) {
          belowMinimumWage = true;
          minimumWageActual = simulation.after.baseWage;
          minimumWageFloor = toMoney(money(minRule.value.monthly));
        }
      }
      const checkCeiling = (base: 'social' | 'unemployment') => {
        const bound = afterCalc.breakdown.insurance.bounds.find((b) => b.base === base);
        if (!bound) return false;
        const cap = money(bound.cap);
        return money(beforeCalc.breakdown.insurance.insurablePay).gt(cap) !== money(afterCalc.breakdown.insurance.insurablePay).gt(cap);
      };
      crossesSocialCeiling = checkCeiling('social');
      crossesUnemploymentCeiling = checkCeiling('unemployment');
    }

    return {
      reviewParticipantId: rp.id,
      lang: input.lang ?? 'vi',
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
      source: {
        localizationPack: simulation.localizationPack,
        currency: simulation.currency,
        changeKind: input.changeKind,
        employeeAlias: 'E1',
        departmentAlias: rp.emp_department_id ? 'D1' : null,
        effectiveOn: simulation.effectiveOn,
        payrollEffectiveMonth: simulation.payrollEffectiveMonth,
        isMidMonth: simulation.isMidMonth,
        midMonthProRataDelta: simulation.midMonthProRataDelta,
        hasPayChange: simulation.hasPayChange,
        hasAllowanceChange: simulation.hasAllowanceChange,
        allowanceChangeCount: validatedAllowanceChanges.length,
        hasBonusProposal: simulation.hasBonusProposal,
        oneTimeBonusAmount: simulation.oneTimeBonusAmount,
        grossBefore: simulation.before.gross,
        grossAfter: simulation.after.gross,
        netBefore: simulation.before.net,
        netAfter: simulation.after.net,
        employerCostBefore: simulation.before.totalEmployerCost,
        employerCostAfter: simulation.after.totalEmployerCost,
        payDeltaPct: simulation.payDeltaPct,
        hasActiveProposal: simulation.hasActiveProposal,
        hasActiveBonus: simulation.hasActiveBonus,
        budgetExceedsCap: simulation.budgetImpact?.exceedsCap ?? false,
        budgetHeadroomAfter: simulation.budgetImpact?.headroomAfter ?? null,
        lockedPayrollMonths: simulation.lockedPayrollMonths,
        belowMinimumWage,
        minimumWageFloor,
        minimumWageActual,
        crossesSocialCeiling,
        crossesUnemploymentCeiling,
      },
      forbiddenTerms: [...forbidden],
    };
  },
});

export const performanceCompBriefAudit = defineCommand({
  name: 'hr.performance_comp.brief_audit',
  input: zHrPerformanceCompBriefAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    const rp = await ctx.trx
      .selectFrom('ludy_hr.review_participant')
      .select('legal_entity_id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.reviewParticipantId)
      .executeTakeFirst();
    if (!rp) throw reviewNotFound();
    await assertLegalEntityAllowed(ctx, rp.legal_entity_id);
    ctx.audit({
      reviewParticipantId: input.reviewParticipantId,
      lang: input.lang,
      aiOk: input.aiOk,
      aiOutcome: input.aiOutcome,
      checkCount: input.checkCount,
      flaggedCheckCount: input.flaggedCheckCount,
      blockingCheckCount: input.blockingCheckCount,
    });
    return { ok: true };
  },
});

// ---------------------------------------------------------------------------
// 5. Two content-free Vy watches for hr.today
// ---------------------------------------------------------------------------

export interface PerformanceCompTodayWatchSignals {
  pendingProposalCount: number;
  unsignedAddendumCount: number;
}

export async function loadPerformanceCompTodayWatchSignals(
  ctx: QueryContext,
): Promise<PerformanceCompTodayWatchSignals> {
  const { rows } = await sql<{ pending_proposals: number; unsigned_addenda: number }>`
    SELECT
      pg_catalog.count(*) FILTER (WHERE c.status = 'pending_approval')::int AS pending_proposals,
      pg_catalog.count(*) FILTER (
        WHERE c.status IN ('pending_approval', 'scheduled')
          AND c.contract_addendum_id IS NOT NULL
          AND a.status IS DISTINCT FROM 'voided'
          AND (a.esign_status IS NULL OR a.esign_status = 'pending_sign')
      )::int AS unsigned_addenda
    FROM ludy_hr.employee_lifecycle_change c
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = c.org_id AND e.id = c.employee_id
    LEFT JOIN ludy_hr.contract_addendum a
      ON a.org_id = c.org_id AND a.id = c.contract_addendum_id
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.review_participant_id IS NOT NULL
      AND c.status IN ('pending_approval', 'scheduled')
      AND e.erased_at IS NULL
      AND ${legalEntityScopeSql('c.legal_entity_id')}
  `.execute(ctx.trx);
  const row = rows[0];
  return {
    pendingProposalCount: row?.pending_proposals ?? 0,
    unsignedAddendumCount: row?.unsigned_addenda ?? 0,
  };
}

export const hrPerformanceCompCommands = [
  performanceCompPropose,
  performanceCompBriefAudit,
];

export const hrPerformanceCompQueries = [
  performanceCompCycleWorkbench,
  performanceCompSimulate,
  performanceCompBriefRead,
];
