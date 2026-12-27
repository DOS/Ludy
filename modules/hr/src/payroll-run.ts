// SPDX-License-Identifier: AGPL-3.0-only
// The monthly pay run (issue #2531; payroll plan docs/plan/payroll.md §6.2 and §6.3, ADR-0046). A run is one month of one legal entity; a line is one person's month. Opening a month copies
// the employments in force and last month's recurring inputs, the calculator of @ludy/l10n-vn computes every line from stored terms, inputs and dated rules, and the figures and the
// breakdown are stored as facts: the payslip is a view of them, never a recomputation. A draft changes; approving is R3 (a fresh second factor, a person, never an agent), is refused
// while a rule a line used is still `commentary`, and freezes the run and its lines (the database's guard, not only this code). A correction of an approved month is an adjustment line
// in a later run. Owners and admins only, in the commands and in the database's policies. Every read is a sensitive query, and the pay run reads the people tables in the user's context,
// never as the system actor or the worker; the sealed columns (identity number, account number) are never selected here.
//
// No model call is made in this build: the flags are deterministic checks over stored facts, and the sheet works with AI off (the coworker is #2534).
//
// Audit facts carry ids, counts and field names, never an amount, a name or the fingerprint: audit rows reach the WORM archive, and a plain hash over a small run's inputs and figures
// could be confirmed by guessing after the person is erased. The fingerprint lives in the run's own approval record, which the org purge deletes.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import {
  money,
  ruleInForce,
  sum,
  toMoney,
  calculateGlobalPayroll,
  calculateNetPayrollCommission,
  calculatePayroll,
  calculatePerWorkedDayAllowance,
  calculateThirteenthMonthSalary,
  countCompletedCalendarMonths,
  formatPayrollAmount,
  listRulesUsed,
  payrollCurrencyMinorUnits,
  PAYROLL_RULES,
  PayrollRefusedError,
  type GlobalDeductionRuleInput,
  type LeaveEntry,
  type PayrollBreakdown,
  type PayrollCalculation,
  type PayrollEmployment,
  type PayrollMonthInputs,
  type RuleRef,
} from '@ludy/l10n-vn';
import type { MemberRole } from '@ludy/db';
import {
  HR_DEFAULT_WORKING_DAYS,
  HR_RECURRING_INPUTS,
  auditValue,
  leaveBaselineMeetsCategoryFloor,
  tableWrite,
  zHrCoworkerAccess,
  zHrLineAdjust,
  zHrLineInputsSet,
  zHrPayrollInputs,
  zHrPayslipRef,
  zHrRunApplyThirteenthMonth,
  zHrRunApprove,
  zHrRunImportTimekeeping,
  zHrRunList,
  zHrRunOpen,
  zHrRunRecalculate,
  zHrRunRef,
  zHrRunSyncStage6b,
  zHrRunSyncStage8c,
  zHrRunThirteenthMonthPreview,
  type HrCheck,
  type HrCommissionArt102FloorEmployee,
  type HrCommissionSyncPayrollResult,
  type HrLineFlag,
  type HrLineView,
  type HrOvertimeDayKind,
  type HrOvertimeDayType,
  type HrPayrollInputs,
  type HrPayslip,
  type HrRuleView,
  type HrRunFigures,
  type HrRunSheet,
  type HrRunSummary,
  type HrRunWritten,
  type HrStage6bManualOverride,
  type HrStage6bManualOverrideField,
  type HrThirteenthMonthPreviewResult,
  type HrThirteenthMonthPreviewRow,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { computeAnnualLeaveBalance } from './leave.ts';
import { legalEntityScopeSql, vietnamDay, workPermitAlertsFor } from './employees.ts';
import { loadActiveGlobalDeductionRules } from './global-deduction-rules.ts';
import { BRANCH_ALLOCATION_WRITE_COLUMNS, hrManifest } from './manifest.ts';
import { isoDate as iso, monthEnd, monthStart, previousMonth, termsInForceForMonth } from './payroll-dates.ts';
import {
  freezeBranchAllocations,
  materializeDraftBranchAllocations,
} from './branch-payroll-cost.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const RUN = hrManifest.tables.ludy_hr.payroll_run;
const LINE = hrManifest.tables.ludy_hr.payroll_line;

type Ctx = CommandContext;
type ReadCtx = QueryContext;
type Decimal = ReturnType<typeof money>;

const userOf = (actor: QueryContext['actor']): string => {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
};

const runTarget = (input: { runId: string }) => ({ type: 'hr.payroll_run', id: input.runId });
export const runNotFound = () => new DomainError('HR_RUN_NOT_FOUND', 404, 'Không tìm thấy bảng lương này');
const lineNotFound = () => new DomainError('HR_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng lương này');
export const notDraft = () => new DomainError('HR_RUN_NOT_DRAFT', 409, 'Bảng lương đã được duyệt, không sửa được nữa; sửa sai bằng dòng điều chỉnh ở kỳ lương sau');

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The calculation of one line
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

interface Terms {
  id: string;
  effectiveFrom: string;
  contractType: 'indefinite' | 'fixed_term' | 'none';
  region: 'I' | 'II' | 'III' | 'IV';
  baseWage: string;
  payBasis: 'monthly' | 'hourly' | 'piece_rate';
  hourlyRate: string | null;
  pieceRate: string | null;
  taxResident: boolean;
  termMonths: number | null;
}

export interface Person {
  employeeId: string;
  endedOn: string | null;
  isForeign: boolean;
  workPermitExempt: boolean;
  workPermitExpiresOn: string | null;
  terms: Terms;
  /** The person's first terms start inside the month: a new hire, whose days before the start the person types. */
  dependents: number;
}

export interface LineFigures {
  status: 'calculated' | 'refused';
  gross: string | null;
  employee_insurance: string | null;
  employer_insurance: string | null;
  union_fee: string | null;
  taxable_income: string | null;
  pit: string | null;
  net: string | null;
  employer_cost: string | null;
  breakdown: string | null;
  checks: string;
  rules_used: string;
  refusal: string | null;
}

// The month's inputs as the calculator takes them, with the person's terms: a pure mapping, so the same stored facts give the same figures.
function calculationOf(person: Person, inputs: HrPayrollInputs, month: string, workingDays: string): PayrollCalculation {
  if (person.terms.payBasis === 'hourly' && inputs.workedHours === null) {
    throw new PayrollRefusedError('invalid_input', 'workedHours is required for hourly payBasis');
  }
  if (person.terms.payBasis === 'piece_rate' && inputs.pieceCount === null) {
    throw new PayrollRefusedError('invalid_input', 'pieceCount is required for piece_rate payBasis');
  }
  const employment: PayrollEmployment = {
    region: person.terms.region,
    contract: person.terms.contractType,
    contractTermMonths: inputs.contractTermMonths,
    resident: person.terms.taxResident,
    isForeign: person.isForeign,
    // Insurance follows the contract unless the person says otherwise: no contract in writing (a short job) is not insured.
    insured: inputs.insured ?? person.terms.contractType !== 'none',
    payBasis: person.terms.payBasis,
    baseWage: person.terms.baseWage,
    ...(person.terms.hourlyRate !== null ? { hourlyRate: person.terms.hourlyRate } : {}),
    ...(person.terms.pieceRate !== null ? { pieceRate: person.terms.pieceRate } : {}),
    allowances: inputs.allowances.map((a) => ({
      label: a.label,
      amount: a.amount,
      type: a.type,
      namedInContract: a.namedInContract,
      ...(a.code !== undefined ? { code: a.code } : {}),
      ...(a.exemptAmount !== undefined ? { exemptAmount: a.exemptAmount } : {}),
      ...(a.prorateWithBase !== undefined
        ? { prorateWithBase: a.prorateWithBase }
        : a.calcBasis === 'per_worked_day'
          ? { prorateWithBase: false }
          : {}),
    })),
    otherRegularPay: inputs.otherRegularPay,
    commitment: inputs.commitment,
  };
  const deductions: { label: string; kind: 'advance' | 'damage' | 'other'; amount: string }[] = inputs.deductions.map((d) => ({ label: d.label, kind: d.kind, amount: d.amount }));
  if (money(inputs.advance).greaterThan(0)) deductions.push({ label: 'advance', kind: 'advance', amount: inputs.advance });
  if (money(inputs.offsetDeduction).greaterThan(0)) deductions.push({ label: 'offset_deduction', kind: 'other', amount: inputs.offsetDeduction });
  const month_: PayrollMonthInputs = {
    month,
    standardWorkingDays: workingDays,
    unpaidLeaveDays: inputs.unpaidLeaveDays,
    sicknessBhxhDays: inputs.sicknessBhxhDays,
    maternityBhxhDays: inputs.maternityBhxhDays,
    ...(inputs.workedHours !== null ? { workedHours: inputs.workedHours } : {}),
    ...(inputs.pieceCount !== null ? { pieceCount: inputs.pieceCount } : {}),
    daysNotEmployed: inputs.daysNotEmployed,
    overtime: inputs.overtime,
    nightHours: inputs.nightHours,
    bonus: toMoney(
      money(inputs.bonus)
        .plus(inputs.retroPay)
        .plus(inputs.kpiCommission ?? '0')
        .plus(inputs.attendanceBonus ?? '0'),
    ),
    ...(inputs.offboardingLeavePayout !== undefined ? { offboardingLeavePayout: inputs.offboardingLeavePayout } : {}),
    ...(inputs.offboardingSeverance !== undefined ? { offboardingSeverance: inputs.offboardingSeverance } : {}),
    expenseReimbursement: inputs.expenseReimbursement,
    dependents: Array.from({ length: person.dependents }, () => ({ ownMonthlyIncome: '0' })),
    voluntaryPension: inputs.voluntaryPension,
    deductions,
    withholdingRequested: inputs.withholdingRequested,
  };
  return calculatePayroll(employment, month_, PAYROLL_RULES);
}

export interface FiguresOfOptions {
  localizationPack?: 'vn' | 'global' | undefined;
  currency?: string | undefined;
  globalRules?: readonly GlobalDeductionRuleInput[] | undefined;
}

type ScopedGlobalRule = GlobalDeductionRuleInput & { appliesToAll: boolean; employeeId: string | null };

export async function loadGlobalRulesForRun(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  run: { legal_entity_id: string; localization_pack: 'vn' | 'global' },
  employeeIds?: readonly string[],
): Promise<ScopedGlobalRule[] | undefined> {
  if (run.localization_pack !== 'global') return undefined;
  return loadActiveGlobalDeductionRules(ctx.trx, ctx.orgId, run.legal_entity_id, employeeIds);
}

export function rulesForEmployee(
  allRules: readonly ScopedGlobalRule[] | undefined,
  employeeId: string,
): GlobalDeductionRuleInput[] | undefined {
  if (allRules === undefined) return undefined;
  return allRules.filter((r) => r.appliesToAll || r.employeeId === employeeId);
}

function globalFiguresOf(
  person: Person,
  inputs: HrPayrollInputs,
  month: string,
  workingDays: string,
  currency: string,
  globalRules: readonly GlobalDeductionRuleInput[],
): LineFigures {
  try {
    if (person.terms.payBasis === 'hourly' && inputs.workedHours === null) {
      throw new PayrollRefusedError('invalid_input', 'workedHours is required for hourly payBasis');
    }
    if (person.terms.payBasis === 'piece_rate' && inputs.pieceCount === null) {
      throw new PayrollRefusedError('invalid_input', 'pieceCount is required for piece_rate payBasis');
    }
    if (
      !money(inputs.sicknessBhxhDays).isZero() ||
      !money(inputs.maternityBhxhDays).isZero() ||
      !money(inputs.nightHours).isZero() ||
      !money(inputs.voluntaryPension).isZero()
    ) {
      throw new PayrollRefusedError(
        'invalid_input',
        'Vietnam statutory leave, night-shift, or voluntary pension inputs are not supported in Global Mode payroll runs',
      );
    }
    const minorUnits = payrollCurrencyMinorUnits(currency);
    const fmt = (v: Decimal) => formatPayrollAmount(v, minorUnits);
    const deductions: { label: string; kind: 'advance' | 'damage' | 'other'; amount: string }[] = inputs.deductions.map((d) => ({
      label: d.label,
      kind: d.kind,
      amount: d.amount,
    }));
    if (money(inputs.advance).greaterThan(0)) deductions.push({ label: 'advance', kind: 'advance', amount: inputs.advance });
    if (money(inputs.offsetDeduction).greaterThan(0)) deductions.push({ label: 'offset_deduction', kind: 'other', amount: inputs.offsetDeduction });

    const regularBonus = fmt(money(inputs.bonus));
    const retroPayInput = fmt(money(inputs.retroPay));
    const kpiCommissionBreakdown = fmt(money(inputs.kpiCommission ?? '0'));
    const attendanceBonusBreakdown = fmt(money(inputs.attendanceBonus ?? '0'));
    const bonusTotal = money(regularBonus)
      .plus(retroPayInput)
      .plus(kpiCommissionBreakdown)
      .plus(attendanceBonusBreakdown);

    const c = calculateGlobalPayroll(
      {
        payBasis: person.terms.payBasis,
        baseWage: person.terms.baseWage,
        ...(person.terms.hourlyRate !== null ? { hourlyRate: person.terms.hourlyRate } : {}),
        ...(person.terms.pieceRate !== null ? { pieceRate: person.terms.pieceRate } : {}),
        allowances: inputs.allowances.map((a) => ({
          label: a.label,
          amount: a.amount,
          ...(a.prorateWithBase !== undefined
            ? { prorateWithBase: a.prorateWithBase }
            : a.calcBasis === 'per_worked_day'
              ? { prorateWithBase: false }
              : {}),
        })),
        otherRegularPay: inputs.otherRegularPay,
      },
      {
        month,
        currency,
        standardWorkingDays: workingDays,
        unpaidLeaveDays: inputs.unpaidLeaveDays,
        daysNotEmployed: inputs.daysNotEmployed,
        ...(inputs.workedHours !== null ? { workedHours: inputs.workedHours } : {}),
        ...(inputs.pieceCount !== null ? { pieceCount: inputs.pieceCount } : {}),
        overtime: inputs.overtime,
        bonus: fmt(bonusTotal),
        ...(inputs.offboardingLeavePayout !== undefined ? { offboardingLeavePayout: inputs.offboardingLeavePayout } : {}),
        ...(inputs.offboardingSeverance !== undefined ? { offboardingSeverance: inputs.offboardingSeverance } : {}),
        expenseReimbursement: inputs.expenseReimbursement,
        deductions,
      },
      globalRules,
    );

    const retroPayBreakdown = fmt(
      money(c.breakdown.pay.bonus)
        .minus(money(regularBonus))
        .minus(money(kpiCommissionBreakdown))
        .minus(money(attendanceBonusBreakdown)),
    );
    const hasRetroPay = money(retroPayBreakdown).greaterThan(0);
    const hasKpiCommission = money(kpiCommissionBreakdown).greaterThan(0);
    const hasAttendanceBonus = money(attendanceBonusBreakdown).greaterThan(0);
    const baseBreakdown: Record<string, unknown> =
      hasRetroPay || hasKpiCommission || hasAttendanceBonus
        ? {
            ...c.breakdown,
            pay: {
              ...c.breakdown.pay,
              bonus: regularBonus,
              ...(hasRetroPay ? { retroPay: retroPayBreakdown } : {}),
              ...(hasKpiCommission ? { kpiCommission: kpiCommissionBreakdown } : {}),
              ...(hasAttendanceBonus ? { attendanceBonus: attendanceBonusBreakdown } : {}),
            },
          }
        : { ...c.breakdown };
    if (c.appliedDeductionRules.length > 0) {
      baseBreakdown.appliedDeductionRules = c.appliedDeductionRules;
    }

    return {
      status: 'calculated',
      gross: c.gross,
      employee_insurance: '0',
      employer_insurance: '0',
      union_fee: '0',
      taxable_income: c.taxableIncome,
      pit: c.pit,
      net: c.net,
      employer_cost: c.employerCost,
      breakdown: JSON.stringify(baseBreakdown),
      checks: '[]',
      rules_used: '[]',
      refusal: null,
    };
  } catch (error) {
    if (!(error instanceof PayrollRefusedError)) throw error;
    return {
      status: 'refused',
      gross: null,
      employee_insurance: null,
      employer_insurance: null,
      union_fee: null,
      taxable_income: null,
      pit: null,
      net: null,
      employer_cost: null,
      breakdown: null,
      checks: '[]',
      rules_used: '[]',
      refusal: error.message.slice(0, 500),
    };
  }
}

// The calculator's answer as the columns of a line, or its refusal in words. Only a refusal the calculator names is caught: any other error is a bug and surfaces.
export function figuresOf(
  person: Person,
  inputs: HrPayrollInputs,
  month: string,
  workingDays: string,
  options?: FiguresOfOptions,
): LineFigures {
  if (options?.localizationPack === 'global') {
    return globalFiguresOf(
      person,
      inputs,
      month,
      workingDays,
      options.currency ?? 'USD',
      options.globalRules ?? [],
    );
  }
  try {
    const c = calculationOf(person, inputs, month, workingDays);
    const start = monthStart(month);
    const capRule = ruleInForce(PAYROLL_RULES, 'overtime_caps', 'default', start);
    if (!capRule) throw new PayrollRefusedError('no_rule_in_force', `no overtime_caps rule for default in force on ${start}`);
    const totalOt = sum(inputs.overtime.map((o) => o.hours));
    const otCheck: HrCheck = {
      id: 'overtime_cap',
      ok: totalOt.lessThanOrEqualTo(capRule.value.monthlyHours),
      actual: toMoney(totalOt),
      limit: capRule.value.monthlyHours,
    };
    const checks: HrCheck[] = [...c.checks, otCheck];
    const rulesUsed = totalOt.greaterThan(0) && !c.rulesUsed.some((r) => r.id === capRule.id)
      ? [
          ...c.rulesUsed,
          { id: capRule.id, kind: capRule.kind, key: capRule.key, effectiveFrom: capRule.effectiveFrom, status: capRule.status },
        ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      : c.rulesUsed;
    // Keep statutory BHXH/PIT calculation untouched (retroPay, KPI/commission, and Chuyen can attendance bonus fold into PIT-taxable bonus outside BHXH base until accountant #61/#2535 confirms),
    // while storing dedicated retroPay, kpiCommission, and attendanceBonus breakdown lines rounded to integer VND matching calculator.ts so payslips and branch cost reports display them separately.
    const regularBonus = toMoney(money(inputs.bonus).toDecimalPlaces(0));
    const kpiCommissionBreakdown = toMoney(money(inputs.kpiCommission ?? '0').toDecimalPlaces(0));
    const attendanceBonusBreakdown = toMoney(money(inputs.attendanceBonus ?? '0').toDecimalPlaces(0));
    const retroPayBreakdown = toMoney(
      money(c.breakdown.pay.bonus)
        .minus(money(regularBonus))
        .minus(money(kpiCommissionBreakdown))
        .minus(money(attendanceBonusBreakdown)),
    );
    const hasRetroPay = money(retroPayBreakdown).greaterThan(0);
    const hasKpiCommission = money(kpiCommissionBreakdown).greaterThan(0);
    const hasAttendanceBonus = money(attendanceBonusBreakdown).greaterThan(0);
    const storedBreakdown: PayrollBreakdown =
      hasRetroPay || hasKpiCommission || hasAttendanceBonus
        ? {
            ...c.breakdown,
            pay: {
              ...c.breakdown.pay,
              bonus: regularBonus,
              ...(hasRetroPay ? { retroPay: retroPayBreakdown } : {}),
              ...(hasKpiCommission ? { kpiCommission: kpiCommissionBreakdown } : {}),
              ...(hasAttendanceBonus ? { attendanceBonus: attendanceBonusBreakdown } : {}),
            },
          }
        : c.breakdown;
    return {
      status: 'calculated',
      gross: c.gross,
      employee_insurance: c.employeeInsurance,
      employer_insurance: c.employerInsurance,
      union_fee: c.unionFee,
      taxable_income: c.taxableIncome,
      pit: c.pit,
      net: c.net,
      employer_cost: c.employerCost,
      breakdown: JSON.stringify(storedBreakdown),
      checks: JSON.stringify(checks),
      rules_used: JSON.stringify(rulesUsed),
      refusal: null,
    };
  } catch (error) {
    if (!(error instanceof PayrollRefusedError)) throw error;
    return {
      status: 'refused',
      gross: null,
      employee_insurance: null,
      employer_insurance: null,
      union_fee: null,
      taxable_income: null,
      pit: null,
      net: null,
      employer_cost: null,
      breakdown: null,
      checks: '[]',
      rules_used: '[]',
      refusal: error.message.slice(0, 500),
    };
  }
}

export interface DueScheduledPayChangesResult {
  count: number;
  employeeIds: string[];
}

const moneyEqualNullable = (a: string | null, b: string | null): boolean =>
  a === null || b === null ? a === b : money(a).equals(money(b));

/**
 * Matches `rowHasPayChange` in `job-pay-changes.ts`: true when a lifecycle change modifies pay basis or any pay rate.
 */
function scheduledRowHasPayChange(row: {
  previous_pay_basis: string | null;
  new_pay_basis: string | null;
  previous_base_wage: string | null;
  new_base_wage: string | null;
  previous_hourly_rate: string | null;
  new_hourly_rate: string | null;
  previous_piece_rate: string | null;
  new_piece_rate: string | null;
  allowance_changes: unknown | null;
}): boolean {
  if (Array.isArray(row.allowance_changes) && row.allowance_changes.length > 0) return true;
  if (row.new_pay_basis !== null && row.new_pay_basis !== row.previous_pay_basis) return true;
  if (row.new_base_wage !== null && !moneyEqualNullable(row.previous_base_wage, row.new_base_wage)) return true;
  if (row.new_hourly_rate !== null && !moneyEqualNullable(row.previous_hourly_rate, row.new_hourly_rate)) return true;
  if (row.new_piece_rate !== null && !moneyEqualNullable(row.previous_piece_rate, row.new_piece_rate)) return true;
  return false;
}

/**
 * Counts approved-but-unapplied scheduled pay or allowance changes whose effective date affects `month`
 * (`effective_on <= YYYY-MM-01`, matching `termsInForceForMonth` and `resolvePayrollEffectiveMonth`),
 * scoped to active, non-erased employees eligible for the month so ended employees cannot permanently block runs.
 */
export async function loadDueScheduledPayChangesForMonth(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  month: string,
): Promise<DueScheduledPayChangesResult> {
  const start = monthStart(month);
  const rows = await ctx.trx
    .selectFrom('ludy_hr.employee_lifecycle_change as c')
    .innerJoin('ludy_hr.payroll_employee as e', (j) =>
      j.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
    )
    .leftJoin('ludy_hr.contract_addendum as a', (j) =>
      j.onRef('a.org_id', '=', 'c.org_id').onRef('a.id', '=', 'c.contract_addendum_id'),
    )
    .select([
      'c.employee_id',
      'c.previous_pay_basis',
      'c.new_pay_basis',
      'c.previous_base_wage',
      'c.new_base_wage',
      'c.previous_hourly_rate',
      'c.new_hourly_rate',
      'c.previous_piece_rate',
      'c.new_piece_rate',
      'c.allowance_changes',
    ])
    .where('c.org_id', '=', ctx.orgId)
    .where('c.legal_entity_id', '=', legalEntityId)
    .where('c.status', '=', 'scheduled')
    .where('c.effective_on', '<=', start)
    .where((eb) =>
      eb.or([
        eb('c.allowance_changes', 'is not', null),
        eb.and([
          eb('c.applied_employment_id', 'is', null),
          eb('a.synced_employment_id', 'is', null),
        ]),
      ]),
    )
    .where('e.erased_at', 'is', null)
    .where((eb) =>
      eb.or([
        eb('e.ended_on', 'is', null),
        eb.and([eb('e.ended_on', '>=', start), sql<boolean>`c.effective_on <= e.ended_on`]),
      ]),
    )
    .where(legalEntityScopeSql('c.legal_entity_id'))
    .execute();

  const payRows = rows.filter(scheduledRowHasPayChange);
  return {
    count: payRows.length,
    employeeIds: [...new Set(payRows.map((row) => row.employee_id))],
  };
}

// The people a month pays and the terms and dependents each has on it, read in the user's context (the people tables are owner and admin only in the database).
export async function peopleOf(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  month: string,
  employeeId?: string,
): Promise<Person[]> {
  const start = monthStart(month);
  const end = monthEnd(month);
  let empQuery = ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'ended_on', 'erased_at', 'is_foreign', 'work_permit_exempt', 'work_permit_expires_on'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId);
  if (employeeId !== undefined) empQuery = empQuery.where('id', '=', employeeId);
  const employees = await empQuery.orderBy('id').execute();
  const paid = employees.filter((e) => e.erased_at === null && (e.ended_on === null || iso(e.ended_on) >= start));
  if (paid.length === 0) return [];
  const ids = paid.map((e) => e.id);
  const terms = await ctx.trx
    .selectFrom('ludy_hr.payroll_employment')
    .select(['id', 'employee_id', 'effective_from', 'contract_type', 'region', 'base_wage', 'pay_basis', 'hourly_rate', 'piece_rate', 'tax_resident', 'term_months'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', 'in', ids)
    .orderBy('effective_from', 'asc')
    .execute();
  const dependents = await ctx.trx
    .selectFrom('ludy_hr.payroll_dependent')
    .select(['employee_id', 'registered_on', 'ended_on'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', 'in', ids)
    .execute();
  const people: Person[] = [];
  for (const e of paid) {
    const rows = terms.filter((t) => t.employee_id === e.id);
    // The terms in force on the first day; a person hired during the month has only the first row, which starts inside it.
    const inForce = termsInForceForMonth(rows, month);
    if (!inForce) continue;
    const count = dependents.filter((d) => d.employee_id === e.id && iso(d.registered_on) <= end && (d.ended_on === null || iso(d.ended_on) >= start)).length;
    people.push({
      employeeId: e.id,
      endedOn: e.ended_on == null ? null : iso(e.ended_on),
      isForeign: Boolean(e.is_foreign),
      workPermitExempt: Boolean(e.work_permit_exempt),
      workPermitExpiresOn: e.work_permit_expires_on == null ? null : iso(e.work_permit_expires_on),
      terms: {
        id: inForce.id,
        effectiveFrom: iso(inForce.effective_from),
        contractType: inForce.contract_type,
        region: inForce.region,
        baseWage: inForce.base_wage,
        payBasis: inForce.pay_basis ?? 'monthly',
        hourlyRate: inForce.hourly_rate ?? null,
        pieceRate: inForce.piece_rate ?? null,
        taxResident: inForce.tax_resident ?? true,
        termMonths: inForce.term_months ?? null,
      },
      dependents: count,
    });
  }
  return people;
}

export const parseInputs = (value: unknown): HrPayrollInputs => zHrPayrollInputs.parse(value ?? {});

export function formatSyncBhxhDays(raw: string): string {
  const exact = money(raw);
  const normalized = exact.toDecimalPlaces(2).toFixed();
  if (exact.isNegative() || exact.greaterThan('99.99') || !/^\d{1,2}(\.\d{1,2})?$/.test(normalized)) {
    throw new DomainError(
      'HR_LEAVE_DAYS_OUT_OF_RANGE',
      422,
      'Số ngày nghỉ hưởng BHXH đồng bộ sang bảng lương chỉ hỗ trợ tối đa 2 chữ số thập phân (0 - 99,99 ngày)',
    );
  }
  return normalized;
}

export interface BhxhLeaveSummary {
  sicknessBhxhDays?: string;
  maternityBhxhDays?: string;
}

export async function loadBhxhLeaveByEmployee(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  employeeIds: readonly string[],
  month: string,
): Promise<Map<string, BhxhLeaveSummary>> {
  const result = new Map<string, BhxhLeaveSummary>();
  if (employeeIds.length === 0) return result;
  const rows = await ctx.trx
    .selectFrom('ludy_hr.payroll_leave_entry')
    .select(['employee_id', 'kind', 'days'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', 'in', [...employeeIds])
    .where('month', '=', month)
    .where('kind', 'in', ['sickness_bhxh', 'maternity_bhxh'])
    .where('approved', '=', true)
    .execute();
  for (const row of rows) {
    const formatted = formatSyncBhxhDays(row.days);
    const current = result.get(row.employee_id) ?? {};
    if (row.kind === 'sickness_bhxh') current.sicknessBhxhDays = formatted;
    else if (row.kind === 'maternity_bhxh') current.maternityBhxhDays = formatted;
    result.set(row.employee_id, current);
  }
  return result;
}

type PayrollOvertimeEntry = { dayKind: HrOvertimeDayKind; night: boolean; hours: string };

const OVERTIME_DAY_KIND_BY_TYPE: Record<HrOvertimeDayType, HrOvertimeDayKind> = {
  weekday: 'normal_day',
  weekend: 'weekly_rest_day',
  holiday: 'holiday',
};

const DAY_KIND_ORDER: Record<HrOvertimeDayKind, number> = {
  normal_day: 0,
  weekly_rest_day: 1,
  holiday: 2,
};

const MAX_OVERTIME_ENTRY_HOURS = money('999.99');

export async function lockOvertimeRun(
  trx: QueryContext['trx'],
  orgId: string,
  legalEntityId: string,
  month: string,
): Promise<void> {
  const key = `hr_ot_run:${orgId.toLowerCase()}:${legalEntityId.toLowerCase()}:${month}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

export function splitOvertimeHours(total: Decimal): string[] {
  const normalized = total.toDecimalPlaces(2);
  if (normalized.isNegative()) {
    throw new DomainError('HR_OVERTIME_HOURS_OUT_OF_RANGE', 422, 'Tổng số giờ làm thêm trong tháng không được âm');
  }
  if (normalized.isZero()) return ['0'];
  const chunks: string[] = [];
  let remaining = normalized;
  while (remaining.greaterThan(MAX_OVERTIME_ENTRY_HOURS)) {
    chunks.push('999.99');
    remaining = remaining.minus(MAX_OVERTIME_ENTRY_HOURS);
  }
  if (remaining.greaterThan(0)) {
    const text = remaining.toDecimalPlaces(2).toFixed();
    chunks.push(text.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1'));
  }
  return chunks;
}

export function sameOvertimeEntries(a: readonly PayrollOvertimeEntry[], b: readonly PayrollOvertimeEntry[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((entry, idx) => {
    const other = b[idx];
    return (
      other !== undefined &&
      entry.dayKind === other.dayKind &&
      entry.night === other.night &&
      money(entry.hours).equals(money(other.hours))
    );
  });
}

function shouldSyncLineOvertimeFromRequests(
  overtimeFromRequests: boolean | null | undefined,
  currentOvertime: HrPayrollInputs['overtime'],
): boolean {
  // Legacy lines created before Stage 5B have overtimeFromRequests == null; preserve non-empty manual/imported OT.
  return overtimeFromRequests === true || (overtimeFromRequests == null && currentOvertime.length === 0);
}

function syncOvertimePatch(
  parsed: HrPayrollInputs,
  approvedOt: readonly PayrollOvertimeEntry[],
): { overtime: HrPayrollInputs['overtime']; overtimeFromRequests: boolean | null } | null {
  if (!shouldSyncLineOvertimeFromRequests(parsed.overtimeFromRequests, parsed.overtime)) {
    return null;
  }
  const nextFromRequests = approvedOt.length > 0 ? true : null;
  if (sameOvertimeEntries(parsed.overtime, approvedOt) && parsed.overtimeFromRequests === nextFromRequests) {
    return null;
  }
  return { overtime: [...approvedOt], overtimeFromRequests: nextFromRequests };
}

export async function loadApprovedOvertimeByEmployee(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  employeeIds: readonly string[],
  month: string,
): Promise<Map<string, PayrollOvertimeEntry[]>> {
  const result = new Map<string, PayrollOvertimeEntry[]>();
  if (employeeIds.length === 0) return result;
  const rows = await ctx.trx
    .selectFrom('ludy_hr.overtime_request')
    .select(['employee_id', 'day_type', 'is_night', 'hours'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', 'in', [...employeeIds])
    .where('month', '=', month)
    .where('status', '=', 'approved')
    .where('credit_to_comp_off', '=', false)
    .execute();
  const bucketsByEmp = new Map<string, Map<string, { dayKind: HrOvertimeDayKind; night: boolean; hours: Decimal }>>();
  for (const row of rows) {
    const dayKind = OVERTIME_DAY_KIND_BY_TYPE[row.day_type];
    const night = row.is_night;
    let empBuckets = bucketsByEmp.get(row.employee_id);
    if (!empBuckets) {
      empBuckets = new Map();
      bucketsByEmp.set(row.employee_id, empBuckets);
    }
    const key = `${dayKind}:${night ? '1' : '0'}`;
    const current = empBuckets.get(key);
    if (current) {
      current.hours = current.hours.plus(money(row.hours));
    } else {
      empBuckets.set(key, { dayKind, night, hours: money(row.hours) });
    }
  }
  for (const [employeeId, buckets] of bucketsByEmp) {
    const sortedBuckets = [...buckets.values()].sort(
      (a, b) => DAY_KIND_ORDER[a.dayKind] - DAY_KIND_ORDER[b.dayKind] || Number(a.night) - Number(b.night),
    );
    const entries: PayrollOvertimeEntry[] = [];
    for (const item of sortedBuckets) {
      for (const hours of splitOvertimeHours(item.hours)) {
        entries.push({ dayKind: item.dayKind, night: item.night, hours });
      }
    }
    result.set(employeeId, entries);
  }
  return result;
}

// What recurs from last month's line, and nothing else (the plan's 6.3): the allowances, other regular pay, the voluntary pension, the commitment form, whether insured, the term of a
// fixed-term contract and the withholding request. The rest of a month's inputs starts empty.
function recurringOf(previous: unknown): HrPayrollInputs {
  const old = parseInputs(previous) as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const key of HR_RECURRING_INPUTS) kept[key] = old[key];
  return zHrPayrollInputs.parse(kept);
}

export interface Stage6bApprovedSummary {
  advance: string;
  advanceIds: string[];
  installmentIds: string[];
  retroPay: string;
  retroIds: string[];
  expenseReimbursement: string;
  tripExpenseIds: string[];
  staffExpenseIds: string[];
  offsetDeduction: string;
  offsetIds: string[];
}

const formatStage6bAmount = (d: ReturnType<typeof money>): string => d.toDecimalPlaces(4).toFixed();

function shouldSyncLineFlag(fromRequests: boolean | null | undefined, currentValue: string): boolean {
  return fromRequests === true || (fromRequests == null && money(currentValue).isZero());
}

export async function loadApprovedStage6bByEmployee(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  employeeIds: readonly string[],
  legalEntityId: string,
  month: string,
): Promise<Map<string, Stage6bApprovedSummary>> {
  const result = new Map<string, Stage6bApprovedSummary>();
  if (employeeIds.length === 0) return result;
  const ensure = (empId: string) => {
    let entry = result.get(empId);
    if (!entry) {
      entry = {
        advance: '0',
        advanceIds: [],
        installmentIds: [],
        retroPay: '0',
        retroIds: [],
        expenseReimbursement: '0',
        tripExpenseIds: [],
        staffExpenseIds: [],
        offsetDeduction: '0',
        offsetIds: [],
      };
      result.set(empId, entry);
    }
    return entry;
  };
  const instRows = await ctx.trx
    .selectFrom('ludy_hr.salary_advance_installment as i')
    .innerJoin('ludy_hr.salary_advance_request as r', (j) =>
      j.onRef('r.org_id', '=', 'i.org_id').onRef('r.id', '=', 'i.request_id'),
    )
    .select(['i.id as installment_id', 'i.request_id', 'i.employee_id', 'i.installment_no', 'i.amount'])
    .where('i.org_id', '=', ctx.orgId)
    .where('i.legal_entity_id', '=', legalEntityId)
    .where('i.month', '=', month)
    .where('i.status', 'in', ['scheduled', 'deducted'])
    .where('r.status', '=', 'approved')
    .where('i.employee_id', 'in', [...employeeIds])
    .execute();
  for (const row of instRows) {
    const entry = ensure(row.employee_id);
    entry.advance = formatStage6bAmount(money(entry.advance).plus(row.amount));
    entry.installmentIds.push(row.installment_id);
    if (row.installment_no === 1 && !entry.advanceIds.includes(row.request_id)) {
      entry.advanceIds.push(row.request_id);
    }
  }
  const legacyAdvRows = await ctx.trx
    .selectFrom('ludy_hr.salary_advance_request as r')
    .select(['r.id', 'r.employee_id', 'r.amount'])
    .where('r.org_id', '=', ctx.orgId)
    .where('r.legal_entity_id', '=', legalEntityId)
    .where('r.month', '=', month)
    .where('r.status', '=', 'approved')
    .where('r.employee_id', 'in', [...employeeIds])
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM ludy_hr.salary_advance_installment i
       WHERE i.org_id = r.org_id AND i.request_id = r.id
    )`)
    .execute();
  for (const row of legacyAdvRows) {
    const entry = ensure(row.employee_id);
    entry.advance = formatStage6bAmount(money(entry.advance).plus(row.amount));
    if (!entry.advanceIds.includes(row.id)) {
      entry.advanceIds.push(row.id);
    }
  }
  const adjRows = await ctx.trx
    .selectFrom('ludy_hr.payroll_adjustment_item')
    .select(['id', 'employee_id', 'kind', 'amount'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('month', '=', month)
    .where('status', '=', 'approved')
    .where('employee_id', 'in', [...employeeIds])
    .execute();
  for (const row of adjRows) {
    const entry = ensure(row.employee_id);
    if (row.kind === 'retro_pay') {
      entry.retroPay = formatStage6bAmount(money(entry.retroPay).plus(row.amount));
      entry.retroIds.push(row.id);
    } else {
      entry.offsetDeduction = formatStage6bAmount(money(entry.offsetDeduction).plus(row.amount));
      entry.offsetIds.push(row.id);
    }
  }
  const expRows = await ctx.trx
    .selectFrom('ludy_hr.business_trip_expense')
    .select(['id', 'employee_id', 'amount'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('settlement_mode', '=', 'payroll')
    .where('settlement_month', '=', month)
    .where('status', '=', 'approved')
    .where('employee_id', 'in', [...employeeIds])
    .execute();
  for (const row of expRows) {
    const entry = ensure(row.employee_id);
    entry.expenseReimbursement = formatStage6bAmount(money(entry.expenseReimbursement).plus(row.amount));
    entry.tripExpenseIds.push(row.id);
  }
  const staffExpRows = await ctx.trx
    .selectFrom('ludy_hr.staff_expense_claim')
    .select(['id', 'employee_id', 'amount'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('settlement_mode', '=', 'payroll_reimbursement')
    .where('settlement_month', '=', month)
    .where('status', '=', 'approved')
    .where('employee_id', 'in', [...employeeIds])
    .execute();
  for (const row of staffExpRows) {
    const entry = ensure(row.employee_id);
    entry.expenseReimbursement = formatStage6bAmount(money(entry.expenseReimbursement).plus(row.amount));
    entry.staffExpenseIds.push(row.id);
  }
  return result;
}

export interface Stage6bSyncPatchResult {
  patch: Partial<HrPayrollInputs>;
  advanceIds: string[];
  installmentIds: string[];
  adjustmentIds: string[];
  tripExpenseIds: string[];
  staffExpenseIds: string[];
  changed: boolean;
  syncedFields: HrStage6bManualOverrideField[];
  skippedManualOverrideFields: HrStage6bManualOverrideField[];
  manualOverrides: HrStage6bManualOverride[];
}

export function syncStage6bPatch(
  parsed: HrPayrollInputs,
  approved: Stage6bApprovedSummary | undefined,
  options?: { resetManualOverrides?: boolean },
): Stage6bSyncPatchResult {
  const patch: Partial<HrPayrollInputs> = {};
  const advanceIds: string[] = [];
  const installmentIds: string[] = [];
  const adjustmentIds: string[] = [];
  const tripExpenseIds: string[] = [];
  const staffExpenseIds: string[] = [];
  const syncedFields: HrStage6bManualOverrideField[] = [];
  const skippedManualOverrideFields: HrStage6bManualOverrideField[] = [];
  const manualOverrides: HrStage6bManualOverride[] = [];
  const reset = options?.resetManualOverrides === true;
  let changed = false;

  const hasApprovedAdv = Boolean(approved && (approved.advanceIds.length > 0 || approved.installmentIds.length > 0));
  const targetAdv = approved?.advance ?? '0';
  if (shouldSyncLineFlag(parsed.advanceFromRequests, parsed.advance) || (reset && hasApprovedAdv)) {
    const nextFrom: boolean | null = hasApprovedAdv ? true : null;
    if (!money(parsed.advance).equals(targetAdv) || parsed.advanceFromRequests !== nextFrom) {
      patch.advance = targetAdv;
      patch.advanceFromRequests = nextFrom;
      changed = true;
    }
    if (approved && hasApprovedAdv) {
      advanceIds.push(...approved.advanceIds);
      installmentIds.push(...approved.installmentIds);
      syncedFields.push('advance');
    }
  } else if (hasApprovedAdv) {
    skippedManualOverrideFields.push('advance');
    manualOverrides.push({
      field: 'advance',
      lineAmount: formatStage6bAmount(money(parsed.advance)),
      approvedAmount: targetAdv,
    });
  }

  const hasApprovedRetro = Boolean(approved && approved.retroIds.length > 0);
  const targetRetro = approved?.retroPay ?? '0';
  if (shouldSyncLineFlag(parsed.retroPayFromAdjustments, parsed.retroPay) || (reset && hasApprovedRetro)) {
    const nextFrom: boolean | null = hasApprovedRetro ? true : null;
    if (!money(parsed.retroPay).equals(targetRetro) || parsed.retroPayFromAdjustments !== nextFrom) {
      patch.retroPay = targetRetro;
      patch.retroPayFromAdjustments = nextFrom;
      changed = true;
    }
    if (approved && hasApprovedRetro) {
      adjustmentIds.push(...approved.retroIds);
      syncedFields.push('retroPay');
    }
  } else if (hasApprovedRetro) {
    skippedManualOverrideFields.push('retroPay');
    manualOverrides.push({
      field: 'retroPay',
      lineAmount: formatStage6bAmount(money(parsed.retroPay)),
      approvedAmount: targetRetro,
    });
  }

  const hasApprovedReimb = Boolean(
    approved && (approved.tripExpenseIds.length > 0 || approved.staffExpenseIds.length > 0),
  );
  const targetReimb = approved?.expenseReimbursement ?? '0';
  if (
    shouldSyncLineFlag(parsed.expenseReimbursementFromExpenses, parsed.expenseReimbursement) ||
    (reset && hasApprovedReimb)
  ) {
    const nextFrom: boolean | null = hasApprovedReimb ? true : null;
    if (
      !money(parsed.expenseReimbursement).equals(targetReimb) ||
      parsed.expenseReimbursementFromExpenses !== nextFrom
    ) {
      patch.expenseReimbursement = targetReimb;
      patch.expenseReimbursementFromExpenses = nextFrom;
      changed = true;
    }
    if (approved && hasApprovedReimb) {
      tripExpenseIds.push(...approved.tripExpenseIds);
      staffExpenseIds.push(...approved.staffExpenseIds);
      syncedFields.push('expenseReimbursement');
    }
  } else if (hasApprovedReimb) {
    skippedManualOverrideFields.push('expenseReimbursement');
    manualOverrides.push({
      field: 'expenseReimbursement',
      lineAmount: formatStage6bAmount(money(parsed.expenseReimbursement)),
      approvedAmount: targetReimb,
    });
  }

  const hasApprovedOffset = Boolean(approved && approved.offsetIds.length > 0);
  const targetOffset = approved?.offsetDeduction ?? '0';
  if (shouldSyncLineFlag(parsed.offsetFromAdjustments, parsed.offsetDeduction) || (reset && hasApprovedOffset)) {
    const nextFrom: boolean | null = hasApprovedOffset ? true : null;
    if (!money(parsed.offsetDeduction).equals(targetOffset) || parsed.offsetFromAdjustments !== nextFrom) {
      patch.offsetDeduction = targetOffset;
      patch.offsetFromAdjustments = nextFrom;
      changed = true;
    }
    if (approved && hasApprovedOffset) {
      adjustmentIds.push(...approved.offsetIds);
      syncedFields.push('offsetDeduction');
    }
  } else if (hasApprovedOffset) {
    skippedManualOverrideFields.push('offsetDeduction');
    manualOverrides.push({
      field: 'offsetDeduction',
      lineAmount: formatStage6bAmount(money(parsed.offsetDeduction)),
      approvedAmount: targetOffset,
    });
  }

  return {
    patch,
    advanceIds,
    installmentIds,
    adjustmentIds,
    tripExpenseIds,
    staffExpenseIds,
    changed,
    syncedFields,
    skippedManualOverrideFields,
    manualOverrides,
  };
}

async function linkSyncedStage6bRun(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  runId: string,
  advanceIds: readonly string[],
  adjustmentIds: readonly string[],
  tripExpenseIds: readonly string[] = [],
  installmentIds: readonly string[] = [],
  staffExpenseIds: readonly string[] = [],
): Promise<void> {
  if (advanceIds.length > 0) {
    await ctx.trx
      .updateTable('ludy_hr.salary_advance_request')
      .set({ payroll_run_id: runId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [...advanceIds])
      .where('status', '=', 'approved')
      .where((eb) => eb.or([eb('payroll_run_id', 'is', null), eb('payroll_run_id', '!=', runId)]))
      .execute();
  }
  if (installmentIds.length > 0) {
    await ctx.trx
      .updateTable('ludy_hr.salary_advance_installment')
      .set({ payroll_run_id: runId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [...installmentIds])
      .where('status', '=', 'scheduled')
      .where((eb) => eb.or([eb('payroll_run_id', 'is', null), eb('payroll_run_id', '!=', runId)]))
      .execute();
  }
  if (adjustmentIds.length > 0) {
    await ctx.trx
      .updateTable('ludy_hr.payroll_adjustment_item')
      .set({ payroll_run_id: runId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [...adjustmentIds])
      .where('status', '=', 'approved')
      .where((eb) => eb.or([eb('payroll_run_id', 'is', null), eb('payroll_run_id', '!=', runId)]))
      .execute();
  }
  if (tripExpenseIds.length > 0) {
    await ctx.trx
      .updateTable('ludy_hr.business_trip_expense')
      .set({ payroll_run_id: runId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [...tripExpenseIds])
      .where('status', '=', 'approved')
      .where('settlement_mode', '=', 'payroll')
      .where((eb) => eb.or([eb('payroll_run_id', 'is', null), eb('payroll_run_id', '!=', runId)]))
      .execute();
  }
  if (staffExpenseIds.length > 0) {
    await ctx.trx
      .updateTable('ludy_hr.staff_expense_claim')
      .set({ payroll_run_id: runId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [...staffExpenseIds])
      .where('status', '=', 'approved')
      .where('settlement_mode', '=', 'payroll_reimbursement')
      .where((eb) => eb.or([eb('payroll_run_id', 'is', null), eb('payroll_run_id', '!=', runId)]))
      .execute();
  }
}

async function unlinkStage6bRunForEmployees(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  runId: string,
  employeeIds: readonly string[],
  options: {
    clearAdvances: boolean;
    adjustmentKinds: readonly ('retro_pay' | 'offset_deduction')[];
    clearTripExpenses?: boolean;
  },
): Promise<void> {
  if (employeeIds.length === 0) return;
  if (options.clearAdvances) {
    await ctx.trx
      .updateTable('ludy_hr.salary_advance_installment')
      .set({ payroll_run_id: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('payroll_run_id', '=', runId)
      .where('employee_id', 'in', [...employeeIds])
      .where('status', '=', 'scheduled')
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.salary_advance_request')
      .set({ payroll_run_id: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('payroll_run_id', '=', runId)
      .where('employee_id', 'in', [...employeeIds])
      .execute();
  }
  if (options.adjustmentKinds.length > 0) {
    await ctx.trx
      .updateTable('ludy_hr.payroll_adjustment_item')
      .set({ payroll_run_id: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('payroll_run_id', '=', runId)
      .where('employee_id', 'in', [...employeeIds])
      .where('kind', 'in', [...options.adjustmentKinds])
      .execute();
  }
  if (options.clearTripExpenses) {
    await ctx.trx
      .updateTable('ludy_hr.business_trip_expense')
      .set({ payroll_run_id: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('payroll_run_id', '=', runId)
      .where('employee_id', 'in', [...employeeIds])
      .where('settlement_mode', '=', 'payroll')
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.staff_expense_claim')
      .set({ payroll_run_id: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('payroll_run_id', '=', runId)
      .where('employee_id', 'in', [...employeeIds])
      .where('settlement_mode', '=', 'payroll_reimbursement')
      .execute();
  }
}

export interface Stage8cApprovedKpiSummary {
  kpiCommission: string;
  entryIds: string[];
  commissionLineIds?: string[];
  commissionPayableVnd?: string;
  commissionCarryoverClawbackVnd?: string;
}

export const normalizeStage8cInputMoney = (raw: string): string => {
  const d = money(raw).toDecimalPlaces(4);
  return d.isInteger() ? d.toFixed(0) : d.toFixed();
};

export function sameAllowanceEntries(
  a: HrPayrollInputs['allowances'],
  b: HrPayrollInputs['allowances'],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, idx) => {
    const other = b[idx];
    if (!other) return false;
    const sameExempt =
      item.exemptAmount === undefined
        ? other.exemptAmount === undefined
        : other.exemptAmount !== undefined && money(item.exemptAmount).equals(money(other.exemptAmount));
    return (
      item.label === other.label &&
      item.type === other.type &&
      item.namedInContract === other.namedInContract &&
      item.code === other.code &&
      (item.calcBasis ?? 'flat_monthly') === (other.calcBasis ?? 'flat_monthly') &&
      (item.prorateWithBase ?? true) === (other.prorateWithBase ?? true) &&
      money(item.amount).equals(money(other.amount)) &&
      sameExempt
    );
  });
}

export function effectiveWorkedDaysForAllowances(
  standardWorkingDays: string,
  inputs: {
    attendanceWorkedDays?: string | null | undefined;
    unpaidLeaveDays?: string | undefined;
    daysNotEmployed?: string | undefined;
    sicknessBhxhDays?: string | undefined;
    maternityBhxhDays?: string | undefined;
  },
): string {
  if (inputs.attendanceWorkedDays !== undefined && inputs.attendanceWorkedDays !== null) {
    const att = money(inputs.attendanceWorkedDays);
    return att.isNegative() ? '0' : att.toFixed();
  }
  const worked = money(standardWorkingDays)
    .minus(inputs.unpaidLeaveDays ?? '0')
    .minus(inputs.daysNotEmployed ?? '0')
    .minus(inputs.sicknessBhxhDays ?? '0')
    .minus(inputs.maternityBhxhDays ?? '0');
  return worked.isNegative() ? '0' : worked.toFixed();
}

export async function loadActiveRecurringAllowancesByEmployee(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  employeeIds: readonly string[],
  legalEntityId: string,
  month: string,
  options: {
    defaultWorkingDays?: string;
    workedDaysByEmployee?: ReadonlyMap<string, string>;
    currency?: string;
  } = {},
): Promise<Map<string, HrPayrollInputs['allowances']>> {
  const result = new Map<string, HrPayrollInputs['allowances']>();
  if (employeeIds.length === 0) return result;
  const start = monthStart(month);
  const end = monthEnd(month);
  const defaultWorkingDays = options.defaultWorkingDays ?? HR_DEFAULT_WORKING_DAYS;
  const minorUnits = options.currency ? payrollCurrencyMinorUnits(options.currency) : 0;
  const rows = await ctx.trx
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
    .where('legal_entity_id', '=', legalEntityId)
    .where('employee_id', 'in', [...employeeIds])
    .where('active', '=', true)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  for (const row of rows) {
    if (row.effective_from !== null && iso(row.effective_from) > end) continue;
    if (row.effective_to !== null && iso(row.effective_to) < start) continue;
    const list = result.get(row.employee_id) ?? [];
    if (list.length >= 20) continue;
    if (row.calc_basis === 'per_worked_day') {
      const workedDays = options.workedDaysByEmployee?.get(row.employee_id) ?? defaultWorkingDays;
      const calc = calculatePerWorkedDayAllowance({
        code: row.code,
        dailyRate: row.amount,
        dailyTaxExemptRate: row.tax_exempt_amount,
        workedDays,
        prorateCapDays: row.prorate_cap_days,
        month,
        minorUnits,
      });
      list.push({
        label: row.label,
        amount: calc.amount,
        type: row.code === 'lunch' ? 'meal_cash' : 'other',
        namedInContract: row.named_in_contract,
        code: row.code,
        exemptAmount: calc.taxExemptAmount,
        calcBasis: 'per_worked_day',
        prorateWithBase: false,
      });
    } else {
      list.push({
        label: row.label,
        amount: normalizeStage8cInputMoney(row.amount),
        type: row.code === 'lunch' ? 'meal_cash' : 'other',
        namedInContract: row.named_in_contract,
        code: row.code,
        exemptAmount: normalizeStage8cInputMoney(row.tax_exempt_amount),
      });
    }
    result.set(row.employee_id, list);
  }
  return result;
}

export async function loadApprovedKpiByEmployee(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  employeeIds: readonly string[],
  legalEntityId: string,
  month: string,
  options?: { commissionRunId?: string; currency?: string },
): Promise<Map<string, Stage8cApprovedKpiSummary>> {
  const result = new Map<string, Stage8cApprovedKpiSummary>();
  if (employeeIds.length === 0) return result;
  const rows = await ctx.trx
    .selectFrom('ludy_hr.kpi_commission_entry')
    .select(['id', 'employee_id', 'amount'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('period_month', '=', month)
    .where('status', '=', 'approved')
    .where('employee_id', 'in', [...employeeIds])
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  for (const row of rows) {
    const current = result.get(row.employee_id) ?? { kpiCommission: '0', entryIds: [] };
    current.kpiCommission = normalizeStage8cInputMoney(money(current.kpiCommission).plus(row.amount).toFixed());
    current.entryIds.push(row.id);
    result.set(row.employee_id, current);
  }

  // Stage 39C (#10856): sales commissions are strictly VND-only (`sales-commission.ts`), so skip folding
  // VND commission statements into non-VND runs to prevent currency unit confusion.
  if (options?.currency !== undefined && options.currency !== 'VND') {
    return result;
  }
  let commissionQuery = ctx.trx
    .selectFrom('ludy_hr.commission_statement_line')
    .select(['id', 'employee_id', 'commission_amount_vnd'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('period_month', '=', month)
    .where('status', '=', 'approved')
    .where('employee_id', 'in', [...employeeIds]);
  if (options?.commissionRunId) {
    commissionQuery = commissionQuery.where('payroll_run_id', '=', options.commissionRunId);
  } else {
    commissionQuery = commissionQuery.where('payroll_run_id', 'is not', null);
  }
  const commissionRows = await commissionQuery
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const commissionByEmployee = new Map<string, Array<{ id: string; commissionAmountVnd: string }>>();
  for (const row of commissionRows) {
    const list = commissionByEmployee.get(row.employee_id) ?? [];
    list.push({ id: row.id, commissionAmountVnd: row.commission_amount_vnd });
    commissionByEmployee.set(row.employee_id, list);
  }

  for (const [empId, lines] of commissionByEmployee.entries()) {
    const net = calculateNetPayrollCommission(lines);
    const current = result.get(empId) ?? { kpiCommission: '0', entryIds: [] };
    current.kpiCommission = normalizeStage8cInputMoney(
      money(current.kpiCommission).plus(net.payableCommissionVnd).toFixed(),
    );
    current.commissionLineIds = lines.map((l) => l.id);
    current.commissionPayableVnd = net.payableCommissionVnd;
    current.commissionCarryoverClawbackVnd = net.carryoverClawbackVnd;
    result.set(empId, current);
  }

  return result;
}

export interface Stage8cSyncPatchResult {
  nextInputs: HrPayrollInputs;
  changed: boolean;
  kpiEntryIds: string[];
  syncedAllowances: boolean;
  syncedKpi: boolean;
  skippedManualOverride: boolean;
}

export function syncStage8cInputs(
  parsed: HrPayrollInputs,
  catalogAllowances: HrPayrollInputs['allowances'] | undefined,
  approvedKpi: Stage8cApprovedKpiSummary | undefined,
  options?: { resetManualOverrides?: boolean },
): Stage8cSyncPatchResult {
  const reset = options?.resetManualOverrides === true;
  const next: Record<string, unknown> = { ...parsed };
  let changed = false;
  let syncedAllowances = false;
  let syncedKpi = false;
  let skippedManualOverride = false;
  const kpiEntryIds: string[] = [];

  const targetAllowances = catalogAllowances ?? [];
  const hasCatalog = targetAllowances.length > 0;
  const canSyncAllowances =
    parsed.allowancesFromCatalog === true ||
    (parsed.allowancesFromCatalog == null && parsed.allowances.length === 0) ||
    (reset && hasCatalog);

  if (canSyncAllowances) {
    if (hasCatalog) {
      if (!sameAllowanceEntries(parsed.allowances, targetAllowances) || parsed.allowancesFromCatalog !== true) {
        next.allowances = targetAllowances;
        next.allowancesFromCatalog = true;
        changed = true;
      }
      syncedAllowances = true;
    } else if (parsed.allowancesFromCatalog === true) {
      next.allowances = [];
      delete next.allowancesFromCatalog;
      changed = true;
      syncedAllowances = true;
    }
  } else if (hasCatalog) {
    skippedManualOverride = true;
  }

  const hasApprovedKpi = Boolean(
    approvedKpi &&
      (approvedKpi.entryIds.length > 0 || (approvedKpi.commissionLineIds?.length ?? 0) > 0),
  );
  const currentKpi = parsed.kpiCommission ?? '0';
  const targetKpi = approvedKpi?.kpiCommission ?? '0';
  const canSyncKpi =
    parsed.kpiCommissionFromEntries === true ||
    (parsed.kpiCommissionFromEntries == null && money(currentKpi).isZero()) ||
    (reset && hasApprovedKpi);

  if (canSyncKpi) {
    if (hasApprovedKpi && approvedKpi) {
      if (!money(currentKpi).equals(targetKpi) || parsed.kpiCommissionFromEntries !== true) {
        next.kpiCommission = targetKpi;
        next.kpiCommissionFromEntries = true;
        changed = true;
      }
      kpiEntryIds.push(...approvedKpi.entryIds);
      syncedKpi = true;
    } else if (parsed.kpiCommissionFromEntries === true) {
      delete next.kpiCommission;
      delete next.kpiCommissionFromEntries;
      changed = true;
      syncedKpi = true;
    }
  } else if (hasApprovedKpi) {
    skippedManualOverride = true;
  }

  return {
    nextInputs: changed ? zHrPayrollInputs.parse(next) : parsed,
    changed,
    kpiEntryIds,
    syncedAllowances,
    syncedKpi,
    skippedManualOverride,
  };
}

async function linkSyncedStage8cRun(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  runId: string,
  kpiEntryIds: readonly string[],
): Promise<void> {
  if (kpiEntryIds.length === 0) return;
  await ctx.trx
    .updateTable('ludy_hr.kpi_commission_entry')
    .set({ payroll_run_id: runId, updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', [...kpiEntryIds])
    .where('status', '=', 'approved')
    .where((eb) => eb.or([eb('payroll_run_id', 'is', null), eb('payroll_run_id', '!=', runId)]))
    .execute();
}

async function unlinkStage8cRunForEmployees(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  runId: string,
  employeeIds: readonly string[],
): Promise<void> {
  if (employeeIds.length === 0) return;
  await ctx.trx
    .updateTable('ludy_hr.kpi_commission_entry')
    .set({ payroll_run_id: null, updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('payroll_run_id', '=', runId)
    .where('employee_id', 'in', [...employeeIds])
    .execute();
}

export function initialInputsFor(
  person: Person,
  previous?: { employment_id: string | null; inputs: unknown },
  bhxh?: BhxhLeaveSummary,
  overtime?: readonly PayrollOvertimeEntry[],
  stage6b?: Stage6bApprovedSummary,
  catalogAllowances?: HrPayrollInputs['allowances'],
  approvedKpi?: Stage8cApprovedKpiSummary,
): HrPayrollInputs {
  const previousParsed = previous === undefined ? undefined : parseInputs(previous.inputs);
  const base = previous === undefined ? parseInputs({}) : recurringOf(previous.inputs);
  const overtimeList = overtime ? [...overtime] : [];
  const useCatalog =
    catalogAllowances !== undefined &&
    catalogAllowances.length > 0 &&
    (previousParsed === undefined || previousParsed.allowancesFromCatalog === true || base.allowances.length === 0);
  const clearStaleCatalog =
    (catalogAllowances === undefined || catalogAllowances.length === 0) && previousParsed?.allowancesFromCatalog === true;
  const hasKpi = Boolean(
    approvedKpi &&
      (approvedKpi.entryIds.length > 0 || (approvedKpi.commissionLineIds?.length ?? 0) > 0),
  );
  const hasStage6bRetro = Boolean(stage6b && stage6b.retroIds.length > 0);
  const hasStage8aReimb = Boolean(
    stage6b && (stage6b.tripExpenseIds.length > 0 || stage6b.staffExpenseIds.length > 0),
  );
  const inputs: HrPayrollInputs = {
    ...base,
    ...(useCatalog
      ? { allowances: catalogAllowances, allowancesFromCatalog: true }
      : clearStaleCatalog
        ? { allowances: [] }
        : {}),
    ...(hasKpi && approvedKpi ? { kpiCommission: approvedKpi.kpiCommission, kpiCommissionFromEntries: true } : {}),
    unpaidLeaveFromLedger: false,
    sicknessBhxhDays: bhxh?.sicknessBhxhDays ?? '0',
    sicknessBhxhFromLedger: bhxh?.sicknessBhxhDays !== undefined ? true : null,
    maternityBhxhDays: bhxh?.maternityBhxhDays ?? '0',
    maternityBhxhFromLedger: bhxh?.maternityBhxhDays !== undefined ? true : null,
    overtime: overtimeList,
    overtimeFromRequests: overtimeList.length > 0 ? true : null,
    advance: stage6b?.advance ?? '0',
    advanceFromRequests:
      stage6b && (stage6b.advanceIds.length > 0 || stage6b.installmentIds.length > 0) ? true : null,
    retroPay: stage6b?.retroPay ?? '0',
    retroPayFromAdjustments: hasStage6bRetro ? true : null,
    expenseReimbursement: stage6b?.expenseReimbursement ?? '0',
    expenseReimbursementFromExpenses: hasStage8aReimb ? true : null,
    offsetDeduction: stage6b?.offsetDeduction ?? '0',
    offsetFromAdjustments: stage6b && stage6b.offsetIds.length > 0 ? true : null,
  };
  if (
    person.terms.termMonths !== null &&
    (previous === undefined || previous.employment_id !== person.terms.id || inputs.contractTermMonths === null)
  ) {
    return { ...inputs, contractTermMonths: person.terms.termMonths };
  }
  return inputs;
}

export async function loadRunMeta(ctx: Ctx, runId: string) {
  const run = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', runId)
    .executeTakeFirst();
  if (!run) throw runNotFound();
  return run;
}

export async function loadRun(ctx: Ctx, runId: string) {
  const run = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month', 'status', 'working_days', 'currency', 'localization_pack', 'created_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', runId)
    .forUpdate()
    .executeTakeFirst();
  if (!run) throw runNotFound();
  return run;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

export async function readTenantPayrollPack(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<{ base_currency: string; localization_pack: 'vn' | 'global' }> {
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['base_currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return tenant ?? { base_currency: 'VND', localization_pack: 'vn' };
}

export interface OpenDraftPayrollRunCoreResult {
  runId: string;
  legalEntityId: string;
  month: string;
  lines: number;
  people: readonly { employeeId: string }[];
  copiedFromLastMonth: number;
}

export async function openDraftPayrollRunCore(
  ctx: Ctx,
  input: {
    month: string;
    legalEntityId?: string | undefined;
    workingDays?: string | undefined;
    skipLock?: boolean | undefined;
  },
): Promise<OpenDraftPayrollRunCoreResult> {
  const userId = userOf(ctx.actor);
  const tenant = await readTenantPayrollPack(ctx);
  const entity = input.legalEntityId
    ? await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('id').where('org_id', '=', ctx.orgId).where('id', '=', input.legalEntityId).executeTakeFirst()
    : await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('id').where('org_id', '=', ctx.orgId).where('is_default', '=', true).executeTakeFirst();
  if (!entity) throw new DomainError('HR_LEGAL_ENTITY_REQUIRED', 422, 'Hãy chọn pháp nhân của bảng lương');
  if (!input.skipLock) {
    await lockOvertimeRun(ctx.trx, ctx.orgId, entity.id, input.month);
  }
  const exists = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity.id)
    .where('month', '=', input.month)
    .executeTakeFirst();
  if (exists) throw new DomainError('HR_RUN_EXISTS', 409, `Đã có bảng lương tháng ${input.month}`, { runId: exists.id });
  const workingDays = input.workingDays ?? HR_DEFAULT_WORKING_DAYS;
  const run = await ctx.trx
    .insertInto('ludy_hr.payroll_run')
    .values({
      org_id: ctx.orgId,
      legal_entity_id: entity.id,
      month: input.month,
      working_days: workingDays,
      currency: tenant.base_currency,
      localization_pack: tenant.localization_pack,
      created_by: userId,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const people = await peopleOf(ctx, entity.id, input.month);
  // Last month's pay lines of the same entity, currency, and localization pack, for what recurs.
  const before = await ctx.trx
    .selectFrom('ludy_hr.payroll_line as l')
    .innerJoin('ludy_hr.payroll_run as r', (join) => join.onRef('r.org_id', '=', 'l.org_id').onRef('r.id', '=', 'l.run_id'))
    .select(['l.employee_id', 'l.employment_id', 'l.inputs'])
    .where('l.org_id', '=', ctx.orgId)
    .where('r.legal_entity_id', '=', entity.id)
    .where('r.month', '=', previousMonth(input.month))
    .where('r.currency', '=', tenant.base_currency)
    .where('r.localization_pack', '=', tenant.localization_pack)
    .where('l.kind', '=', 'pay')
    .execute();
  const lastInputs = new Map(before.map((b) => [b.employee_id, { employment_id: b.employment_id, inputs: b.inputs }]));
  const personIds = people.map((p) => p.employeeId);
  const bhxhByEmployee =
    tenant.localization_pack === 'global'
      ? new Map<string, { sicknessBhxhDays?: string; maternityBhxhDays?: string }>()
      : await loadBhxhLeaveByEmployee(ctx, personIds, input.month);
  const overtimeByEmployee = await loadApprovedOvertimeByEmployee(ctx, personIds, input.month);
  const stage6bByEmployee = await loadApprovedStage6bByEmployee(ctx, personIds, entity.id, input.month);
  const openWorkedDaysByEmployee = new Map<string, string>(
    personIds.map((empId) => {
      const bhxh = bhxhByEmployee.get(empId);
      return [
        empId,
        effectiveWorkedDaysForAllowances(workingDays, {
          sicknessBhxhDays: bhxh?.sicknessBhxhDays,
          maternityBhxhDays: bhxh?.maternityBhxhDays,
        }),
      ];
    }),
  );
  const catalogAllowancesByEmployee = await loadActiveRecurringAllowancesByEmployee(ctx, personIds, entity.id, input.month, {
    defaultWorkingDays: workingDays,
    workedDaysByEmployee: openWorkedDaysByEmployee,
    currency: tenant.base_currency,
  });
  const approvedKpiByEmployee = await loadApprovedKpiByEmployee(ctx, personIds, entity.id, input.month, {
    currency: tenant.base_currency,
  });
  const globalRules = await loadGlobalRulesForRun(
    ctx,
    { legal_entity_id: entity.id, localization_pack: tenant.localization_pack },
    personIds,
  );
  const linkedAdvIds: string[] = [];
  const linkedAdvInstIds: string[] = [];
  const linkedAdjIds: string[] = [];
  const linkedTripExpIds: string[] = [];
  const linkedStaffExpIds: string[] = [];
  const linkedKpiIds: string[] = [];
  for (const person of people) {
    const stage6b = stage6bByEmployee.get(person.employeeId);
    const approvedKpi = approvedKpiByEmployee.get(person.employeeId);
    const inputs = initialInputsFor(
      person,
      lastInputs.get(person.employeeId),
      bhxhByEmployee.get(person.employeeId),
      overtimeByEmployee.get(person.employeeId),
      stage6b,
      catalogAllowancesByEmployee.get(person.employeeId),
      approvedKpi,
    );
    if (stage6b) {
      linkedAdvIds.push(...stage6b.advanceIds);
      linkedAdvInstIds.push(...stage6b.installmentIds);
      linkedAdjIds.push(...stage6b.retroIds, ...stage6b.offsetIds);
      linkedTripExpIds.push(...stage6b.tripExpenseIds);
      linkedStaffExpIds.push(...stage6b.staffExpenseIds);
    }
    if (approvedKpi) {
      linkedKpiIds.push(...approvedKpi.entryIds);
    }
    const f = figuresOf(person, inputs, input.month, workingDays, {
      localizationPack: tenant.localization_pack,
      currency: tenant.base_currency,
      globalRules: rulesForEmployee(globalRules, person.employeeId),
    });
    await ctx.trx
      .insertInto('ludy_hr.payroll_line')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: entity.id,
        run_id: run.id,
        employee_id: person.employeeId,
        employment_id: person.terms.id,
        kind: 'pay',
        inputs: JSON.stringify(inputs),
        ...f,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();
  }
  await linkSyncedStage6bRun(ctx, run.id, linkedAdvIds, linkedAdjIds, linkedTripExpIds, linkedAdvInstIds, linkedStaffExpIds);
  await linkSyncedStage8cRun(ctx, run.id, linkedKpiIds);
  return {
    runId: run.id,
    legalEntityId: entity.id,
    month: input.month,
    lines: people.length,
    people,
    copiedFromLastMonth: people.filter((p) => lastInputs.has(p.employeeId)).length,
  };
}

export const runOpen = defineCommand({
  name: 'hr.payroll.run.open',
  input: zHrRunOpen,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['id', 'legal_entity_id', 'month', 'status', 'working_days', 'currency', 'localization_pack', 'created_by', 'created_at', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [
      'legal_entity_id', 'run_id', 'employee_id', 'employment_id', 'kind', 'status', 'inputs', 'gross', 'employee_insurance', 'employer_insurance', 'union_fee', 'taxable_income', 'pit', 'net',
      'employer_cost', 'breakdown', 'checks', 'rules_used', 'refusal', 'created_by', 'created_at', 'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_request', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_installment', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_adjustment_item', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_expense', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['payroll_run_id', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrRunWritten> => {
    const { people, ...opened } = await openDraftPayrollRunCore(ctx, input);
    ctx.audit({ runId: opened.runId, month: opened.month, lines: people.length, copiedFromLastMonth: opened.copiedFromLastMonth });
    return { runId: opened.runId, lines: people.length };
  },
});

export interface RecalculateDraftPayrollRunCoreResult {
  runId: string;
  lines: number;
  recalculated: number;
  added: number;
  removed: number;
  workingDaysChanged: boolean;
  skippedManualOverrideLines: number;
}

export async function recalculateDraftPayrollRunCore(
  ctx: Ctx,
  input: { runId: string; workingDays?: string | undefined; skipLock?: boolean | undefined },
): Promise<RecalculateDraftPayrollRunCoreResult> {
  const userId = userOf(ctx.actor);
  if (!input.skipLock) {
    const meta = await loadRunMeta(ctx, input.runId);
    await lockOvertimeRun(ctx.trx, ctx.orgId, meta.legal_entity_id, meta.month);
  }
  const run = await loadRun(ctx, input.runId);
  if (run.status !== 'draft') throw notDraft();
  const workingDays = input.workingDays ?? run.working_days;
  if (workingDays !== run.working_days) {
    await ctx.trx.updateTable('ludy_hr.payroll_run').set({ working_days: workingDays, updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', run.id).execute();
  }
  const people = await peopleOf(ctx, run.legal_entity_id, run.month);
  const lines = await ctx.trx
    .selectFrom('ludy_hr.payroll_line')
    .select(['id', 'employee_id', 'employment_id', 'inputs'])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', run.id)
    .where('kind', '=', 'pay')
    .execute();
  const byEmployee = new Map(lines.map((l) => [l.employee_id, l]));
  const newlyPaidIds = people.filter((p) => !byEmployee.has(p.employeeId)).map((p) => p.employeeId);
  const personIds = people.map((p) => p.employeeId);
  const bhxhByEmployee =
    run.localization_pack === 'global'
      ? new Map<string, { sicknessBhxhDays?: string; maternityBhxhDays?: string }>()
      : await loadBhxhLeaveByEmployee(ctx, newlyPaidIds, run.month);
  const overtimeByEmployee = await loadApprovedOvertimeByEmployee(ctx, personIds, run.month);
  const stage6bByEmployee = await loadApprovedStage6bByEmployee(ctx, personIds, run.legal_entity_id, run.month);
  const recalcWorkedDaysByEmployee = new Map<string, string>(
    personIds.map((empId) => {
      const existingLine = byEmployee.get(empId);
      if (existingLine) {
        return [empId, effectiveWorkedDaysForAllowances(workingDays, parseInputs(existingLine.inputs))];
      }
      const bhxh = bhxhByEmployee.get(empId);
      return [
        empId,
        effectiveWorkedDaysForAllowances(workingDays, {
          sicknessBhxhDays: bhxh?.sicknessBhxhDays,
          maternityBhxhDays: bhxh?.maternityBhxhDays,
        }),
      ];
    }),
  );
  const catalogAllowancesByEmployee = await loadActiveRecurringAllowancesByEmployee(ctx, personIds, run.legal_entity_id, run.month, {
    defaultWorkingDays: workingDays,
    workedDaysByEmployee: recalcWorkedDaysByEmployee,
    currency: run.currency,
  });
  const approvedKpiByEmployee = await loadApprovedKpiByEmployee(ctx, personIds, run.legal_entity_id, run.month, {
    commissionRunId: run.id,
    currency: run.currency,
  });
  const globalRules = await loadGlobalRulesForRun(ctx, run, personIds);
  const linkedAdvIds: string[] = [];
  const linkedAdvInstIds: string[] = [];
  const linkedAdjIds: string[] = [];
  const linkedTripExpIds: string[] = [];
  const linkedStaffExpIds: string[] = [];
  const linkedKpiIds: string[] = [];
  let added = 0;
  let skippedManualOverrideLines = 0;
  for (const person of people) {
    const existing = byEmployee.get(person.employeeId);
    const approvedOt = overtimeByEmployee.get(person.employeeId) ?? [];
    const approvedStage6b = stage6bByEmployee.get(person.employeeId);
    const catalogAllowances = catalogAllowancesByEmployee.get(person.employeeId);
    const approvedKpi = approvedKpiByEmployee.get(person.employeeId);
    if (existing) {
      const parsed = parseInputs(existing.inputs);
      let nextInputs =
        person.terms.termMonths !== null && existing.employment_id !== person.terms.id
          ? { ...parsed, contractTermMonths: person.terms.termMonths }
          : parsed;
      const patch = syncOvertimePatch(parsed, approvedOt);
      if (patch) {
        nextInputs = { ...nextInputs, ...patch };
      }
      const s6b = syncStage6bPatch(nextInputs, approvedStage6b);
      if (s6b.changed) {
        nextInputs = { ...nextInputs, ...s6b.patch };
      }
      const s8c = syncStage8cInputs(nextInputs, catalogAllowances, approvedKpi);
      if (s8c.changed) {
        nextInputs = s8c.nextInputs;
      }
      if (s6b.skippedManualOverrideFields.length > 0 || s8c.skippedManualOverride) {
        skippedManualOverrideLines += 1;
      }
      linkedAdvIds.push(...s6b.advanceIds);
      linkedAdvInstIds.push(...s6b.installmentIds);
      linkedAdjIds.push(...s6b.adjustmentIds);
      linkedTripExpIds.push(...s6b.tripExpenseIds);
      linkedStaffExpIds.push(...s6b.staffExpenseIds);
      linkedKpiIds.push(...s8c.kpiEntryIds);
      const f = figuresOf(person, nextInputs, run.month, workingDays, {
        localizationPack: run.localization_pack,
        currency: run.currency,
        globalRules: rulesForEmployee(globalRules, person.employeeId),
      });
      await ctx.trx
        .updateTable('ludy_hr.payroll_line')
        .set({
          employment_id: person.terms.id,
          ...(nextInputs !== parsed ? { inputs: JSON.stringify(nextInputs) } : {}),
          ...f,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } else {
      const freshInputs = initialInputsFor(
        person,
        undefined,
        bhxhByEmployee.get(person.employeeId),
        approvedOt,
        approvedStage6b,
        catalogAllowances,
        approvedKpi,
      );
      if (approvedStage6b) {
        linkedAdvIds.push(...approvedStage6b.advanceIds);
        linkedAdvInstIds.push(...approvedStage6b.installmentIds);
        linkedAdjIds.push(...approvedStage6b.retroIds, ...approvedStage6b.offsetIds);
        linkedTripExpIds.push(...approvedStage6b.tripExpenseIds);
        linkedStaffExpIds.push(...approvedStage6b.staffExpenseIds);
      }
      if (approvedKpi) {
        linkedKpiIds.push(...approvedKpi.entryIds);
      }
      const f = figuresOf(person, freshInputs, run.month, workingDays, {
        localizationPack: run.localization_pack,
        currency: run.currency,
        globalRules: rulesForEmployee(globalRules, person.employeeId),
      });
      await ctx.trx
        .insertInto('ludy_hr.payroll_line')
        .values({ org_id: ctx.orgId, legal_entity_id: run.legal_entity_id, run_id: run.id, employee_id: person.employeeId, employment_id: person.terms.id, kind: 'pay', inputs: JSON.stringify(freshInputs), ...f, created_by: userId, created_at: ctx.now, updated_at: ctx.now })
        .execute();
      added += 1;
    }
  }
  await linkSyncedStage6bRun(ctx, run.id, linkedAdvIds, linkedAdjIds, linkedTripExpIds, linkedAdvInstIds, linkedStaffExpIds);
  await linkSyncedStage8cRun(ctx, run.id, linkedKpiIds);
  const paidNow = new Set(people.map((p) => p.employeeId));
  const gone = lines.filter((l) => !paidNow.has(l.employee_id));
  if (gone.length > 0) {
    await ctx.trx
      .deleteFrom('ludy_hr.payroll_line')
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', run.id)
      .where('kind', '=', 'pay')
      .where(
        'id',
        'in',
        gone.map((l) => l.id),
      )
      .execute();
    const goneEmpIds = [...new Set(gone.map((l) => l.employee_id))];
    await unlinkStage6bRunForEmployees(
      ctx,
      run.id,
      goneEmpIds,
      { clearAdvances: true, adjustmentKinds: ['retro_pay', 'offset_deduction'], clearTripExpenses: true },
    );
    await unlinkStage8cRunForEmployees(ctx, run.id, goneEmpIds);
  }
  return {
    runId: run.id,
    lines: people.length,
    recalculated: people.length - added,
    added,
    removed: gone.length,
    workingDaysChanged: workingDays !== run.working_days,
    skippedManualOverrideLines,
  };
}

export const runRecalculate = defineCommand({
  name: 'hr.payroll.run.recalculate',
  input: zHrRunRecalculate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: runTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['working_days', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [
      'legal_entity_id', 'run_id', 'employee_id', 'employment_id', 'kind', 'status', 'inputs', 'gross', 'employee_insurance', 'employer_insurance', 'union_fee', 'taxable_income', 'pit', 'net',
      'employer_cost', 'breakdown', 'checks', 'rules_used', 'refusal', 'created_by', 'created_at', 'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_request', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_installment', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_adjustment_item', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_expense', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['payroll_run_id', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrRunWritten> => {
    const res = await recalculateDraftPayrollRunCore(ctx, input);
    ctx.audit({
      runId: res.runId,
      recalculated: res.recalculated,
      added: res.added,
      removed: res.removed,
      workingDaysChanged: res.workingDaysChanged,
      ...(res.skippedManualOverrideLines > 0 ? { skippedManualOverrideLines: res.skippedManualOverrideLines } : {}),
    });
    return {
      runId: res.runId,
      lines: res.lines,
      ...(res.skippedManualOverrideLines > 0 ? { skippedManualOverrideLines: res.skippedManualOverrideLines } : {}),
    };
  },
});

export const LINE_UPDATE_COLUMNS = [
  'employment_id', 'status', 'inputs', 'gross', 'employee_insurance', 'employer_insurance', 'union_fee', 'taxable_income', 'pit', 'net', 'employer_cost', 'breakdown', 'checks', 'rules_used', 'refusal', 'updated_at',
] as const;

async function updatePayLine(ctx: CommandContext, lineId: string, employmentId: string, inputs: HrPayrollInputs, figures: LineFigures): Promise<void> {
  await ctx.trx
    .updateTable('ludy_hr.payroll_line')
    .set({ employment_id: employmentId, inputs: JSON.stringify(inputs), ...figures, updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', lineId)
    .execute();
}

export const lineInputsSet = defineCommand({
  name: 'hr.payroll.line.inputs.set',
  input: zHrLineInputsSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { lineId: string }) => ({ type: 'hr.payroll_line', id: input.lineId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_request', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_installment', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_adjustment_item', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_expense', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['payroll_run_id', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrRunWritten> => {
    userOf(ctx.actor);
    // The run is locked before the line, as every other command does, so two requests cannot wait on each other.
    const found = await ctx.trx.selectFrom('ludy_hr.payroll_line').select(['run_id']).where('org_id', '=', ctx.orgId).where('id', '=', input.lineId).executeTakeFirst();
    if (!found) throw lineNotFound();
    const run = await loadRun(ctx, found.run_id);
    const line = await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select(['id', 'run_id', 'employee_id', 'kind', 'inputs'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.lineId)
      .forUpdate()
      .executeTakeFirst();
    if (!line) throw lineNotFound();
    if (line.kind !== 'pay') throw new DomainError('HR_LINE_NOT_PAY', 422, 'Dòng điều chỉnh không có số liệu nhập');
    if (run.status !== 'draft') throw notDraft();
    const person = (await peopleOf(ctx, run.legal_entity_id, run.month)).find((p) => p.employeeId === line.employee_id);
    if (!person) throw new DomainError('HR_EMPLOYEE_NOT_PAID', 409, 'Nhân viên này không có lương trong tháng này');
    const existing = parseInputs(line.inputs);
    const leaveCategory = input.inputs.leaveCategory ?? existing.leaveCategory;
    const standardAnnualDays =
      input.inputs.standardAnnualDays === undefined ? existing.standardAnnualDays : input.inputs.standardAnnualDays;
    if (standardAnnualDays !== null && !leaveBaselineMeetsCategoryFloor(leaveCategory, standardAnnualDays)) {
      throw new DomainError(
        'HR_LEAVE_BASELINE_INVALID',
        422,
        'Số ngày phép năm chuẩn không được thấp hơn mức tối thiểu theo Bộ luật Lao động 2019 cho nhóm công việc này',
      );
    }
    const existingFromLedger =
      existing.unpaidLeaveFromLedger !== null
        ? existing.unpaidLeaveFromLedger
        : existing.unpaidLeaveDays !== '0' &&
          (await resolveLegacySyncedLineIds(ctx, run.id, run.month, run.created_at, [{ lineId: line.id, employeeId: line.employee_id }])).has(line.id);
    const unpaidLeaveDays = input.inputs.unpaidLeaveDays ?? existing.unpaidLeaveDays;
    const unpaidLeaveEdited =
      input.inputs.unpaidLeaveDays !== undefined &&
      input.inputs.unpaidLeaveDays !== existing.unpaidLeaveDays;
    const unpaidLeaveFromLedger = unpaidLeaveEdited
      ? false
      : (input.inputs.unpaidLeaveFromLedger ?? existingFromLedger);
    const unpaidLeaveManualOverride = unpaidLeaveEdited
      ? true
      : unpaidLeaveFromLedger === true
        ? undefined
        : (input.inputs.unpaidLeaveManualOverride ?? existing.unpaidLeaveManualOverride);
    const workedHours = input.inputs.workedHours === undefined ? existing.workedHours : input.inputs.workedHours;
    const pieceCount = input.inputs.pieceCount === undefined ? existing.pieceCount : input.inputs.pieceCount;
    const contractTermMonths =
      input.inputs.contractTermMonths === undefined ? existing.contractTermMonths : input.inputs.contractTermMonths;
    const sicknessBhxhDays = input.inputs.sicknessBhxhDays ?? existing.sicknessBhxhDays;
    const maternityBhxhDays = input.inputs.maternityBhxhDays ?? existing.maternityBhxhDays;
    const sicknessBhxhFromLedger =
      input.inputs.sicknessBhxhDays === undefined || input.inputs.sicknessBhxhDays === existing.sicknessBhxhDays
        ? (input.inputs.sicknessBhxhFromLedger === undefined
            ? existing.sicknessBhxhFromLedger
            : input.inputs.sicknessBhxhFromLedger)
        : false;
    const maternityBhxhFromLedger =
      input.inputs.maternityBhxhDays === undefined || input.inputs.maternityBhxhDays === existing.maternityBhxhDays
        ? (input.inputs.maternityBhxhFromLedger === undefined
            ? existing.maternityBhxhFromLedger
            : input.inputs.maternityBhxhFromLedger)
        : false;
    const overtime = input.inputs.overtime === undefined ? existing.overtime : input.inputs.overtime;
    const overtimeFromRequests =
      input.inputs.overtime === undefined || sameOvertimeEntries(input.inputs.overtime, existing.overtime)
        ? existing.overtimeFromRequests
        : false;
    const advance = input.inputs.advance === undefined ? existing.advance : input.inputs.advance;
    const advanceFromRequests =
      input.inputs.advance === undefined || money(input.inputs.advance).equals(existing.advance)
        ? existing.advanceFromRequests
        : false;
    const retroPay = input.inputs.retroPay === undefined ? existing.retroPay : input.inputs.retroPay;
    const retroPayFromAdjustments =
      input.inputs.retroPay === undefined || money(input.inputs.retroPay).equals(existing.retroPay)
        ? existing.retroPayFromAdjustments
        : false;
    const expenseReimbursement =
      input.inputs.expenseReimbursement === undefined ? existing.expenseReimbursement : input.inputs.expenseReimbursement;
    const expenseReimbursementFromExpenses =
      input.inputs.expenseReimbursement === undefined ||
      money(input.inputs.expenseReimbursement).equals(existing.expenseReimbursement)
        ? existing.expenseReimbursementFromExpenses
        : false;
    const offsetDeduction = input.inputs.offsetDeduction === undefined ? existing.offsetDeduction : input.inputs.offsetDeduction;
    const offsetFromAdjustments =
      input.inputs.offsetDeduction === undefined || money(input.inputs.offsetDeduction).equals(existing.offsetDeduction)
        ? existing.offsetFromAdjustments
        : false;
    const allowancesFromCatalog = sameAllowanceEntries(input.inputs.allowances, existing.allowances)
      ? (input.inputs.allowancesFromCatalog === undefined ? existing.allowancesFromCatalog : input.inputs.allowancesFromCatalog)
      : false;
    const kpiCommission = input.inputs.kpiCommission === undefined ? existing.kpiCommission : input.inputs.kpiCommission;
    const kpiCommissionFromEntries =
      input.inputs.kpiCommission === undefined || money(input.inputs.kpiCommission).equals(existing.kpiCommission ?? '0')
        ? (input.inputs.kpiCommissionFromEntries === undefined ? existing.kpiCommissionFromEntries : input.inputs.kpiCommissionFromEntries)
        : false;
    const attendanceBonus = input.inputs.attendanceBonus === undefined ? existing.attendanceBonus : input.inputs.attendanceBonus;
    const attendanceBonusFromPolicy =
      input.inputs.attendanceBonus === undefined || money(input.inputs.attendanceBonus).equals(existing.attendanceBonus ?? '0')
        ? (input.inputs.attendanceBonusFromPolicy === undefined ? existing.attendanceBonusFromPolicy : input.inputs.attendanceBonusFromPolicy)
        : false;
    const offboardingLeavePayout =
      input.inputs.offboardingLeavePayout === undefined
        ? existing.offboardingLeavePayout
        : input.inputs.offboardingLeavePayout;
    const offboardingSeverance =
      input.inputs.offboardingSeverance === undefined
        ? existing.offboardingSeverance
        : input.inputs.offboardingSeverance;
    const attendanceWorkedDays =
      input.inputs.attendanceWorkedDays === undefined
        ? existing.attendanceWorkedDays
        : input.inputs.attendanceWorkedDays;
    let nextAllowances = input.inputs.allowances;
    const leaveDaysChanged =
      unpaidLeaveDays !== existing.unpaidLeaveDays ||
      input.inputs.daysNotEmployed !== existing.daysNotEmployed ||
      sicknessBhxhDays !== existing.sicknessBhxhDays ||
      maternityBhxhDays !== existing.maternityBhxhDays;
    if (
      allowancesFromCatalog === true &&
      leaveDaysChanged &&
      existing.allowances.some((a) => a.calcBasis === 'per_worked_day')
    ) {
      const workedDays = effectiveWorkedDaysForAllowances(run.working_days, {
        attendanceWorkedDays,
        unpaidLeaveDays,
        daysNotEmployed: input.inputs.daysNotEmployed,
        sicknessBhxhDays,
        maternityBhxhDays,
      });
      const refreshed = await loadActiveRecurringAllowancesByEmployee(
        ctx,
        [line.employee_id],
        run.legal_entity_id,
        run.month,
        {
          defaultWorkingDays: run.working_days,
          workedDaysByEmployee: new Map([[line.employee_id, workedDays]]),
          currency: run.currency,
        },
      );
      nextAllowances = refreshed.get(line.employee_id) ?? [];
    }
    const nextInputs = zHrPayrollInputs.parse({
      ...input.inputs,
      allowances: nextAllowances,
      ...(attendanceWorkedDays !== undefined ? { attendanceWorkedDays } : {}),
      overtime,
      contractTermMonths,
      leaveCategory,
      standardAnnualDays,
      unpaidLeaveDays,
      unpaidLeaveFromLedger,
      ...(unpaidLeaveManualOverride !== undefined ? { unpaidLeaveManualOverride } : {}),
      workedHours,
      pieceCount,
      sicknessBhxhDays,
      sicknessBhxhFromLedger,
      maternityBhxhDays,
      maternityBhxhFromLedger,
      overtimeFromRequests,
      advance,
      advanceFromRequests,
      retroPay,
      retroPayFromAdjustments,
      expenseReimbursement,
      expenseReimbursementFromExpenses,
      offsetDeduction,
      offsetFromAdjustments,
      ...(allowancesFromCatalog !== undefined ? { allowancesFromCatalog } : {}),
      ...(kpiCommission !== undefined ? { kpiCommission } : {}),
      ...(kpiCommissionFromEntries !== undefined ? { kpiCommissionFromEntries } : {}),
      ...(attendanceBonus !== undefined ? { attendanceBonus } : {}),
      ...(attendanceBonusFromPolicy !== undefined ? { attendanceBonusFromPolicy } : {}),
      ...(offboardingLeavePayout !== undefined ? { offboardingLeavePayout } : {}),
      ...(offboardingSeverance !== undefined ? { offboardingSeverance } : {}),
    });
    if (kpiCommissionFromEntries === false) {
      // Synced Stage 39C commission statements are immutable once stamped with payroll_run_id;
      // refuse manual kpiCommission overrides on an employee with synced statements so payroll
      // can never silently diverge from synced statements or corrupt Art. 102 carryovers.
      const syncedCommission = await ctx.trx
        .selectFrom('ludy_hr.commission_statement_line')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', run.legal_entity_id)
        .where('employee_id', '=', line.employee_id)
        .where('payroll_run_id', '=', run.id)
        .where('status', '=', 'approved')
        .limit(1)
        .executeTakeFirst();
      if (syncedCommission) {
        throw new DomainError(
          'HR_COMMISSION_PAYROLL_NOT_SYNCED',
          409,
          'Nhân viên đã có dòng hoa hồng đồng bộ vào bảng lương này; hãy lập dòng điều chỉnh hoa hồng và đồng bộ lại thay vì ghi đè thủ công KPI/hoa hồng',
        );
      }
    }
    const globalRules = await loadGlobalRulesForRun(ctx, run, [line.employee_id]);
    const f = figuresOf(person, nextInputs, run.month, run.working_days, {
      localizationPack: run.localization_pack,
      currency: run.currency,
      globalRules: rulesForEmployee(globalRules, line.employee_id),
    });
    await updatePayLine(ctx, line.id, person.terms.id, nextInputs, f);
    const adjustmentKindsToClear: ('retro_pay' | 'offset_deduction')[] = [];
    if (retroPayFromAdjustments === false) adjustmentKindsToClear.push('retro_pay');
    if (offsetFromAdjustments === false) adjustmentKindsToClear.push('offset_deduction');
    if (
      advanceFromRequests === false ||
      adjustmentKindsToClear.length > 0 ||
      expenseReimbursementFromExpenses === false
    ) {
      await unlinkStage6bRunForEmployees(ctx, run.id, [line.employee_id], {
        clearAdvances: advanceFromRequests === false,
        adjustmentKinds: adjustmentKindsToClear,
        clearTripExpenses: expenseReimbursementFromExpenses === false,
      });
    }
    if (kpiCommissionFromEntries === false) {
      await unlinkStage8cRunForEmployees(ctx, run.id, [line.employee_id]);
    }
    ctx.audit({ runId: run.id, lineId: line.id, inputKeys: auditValue(LINE, 'inputs', Object.keys(input.inputs).length), refused: f.status === 'refused' });
    return { runId: run.id, lineId: line.id };
  },
});

export async function lockDraftLines(ctx: Ctx, runId: string, lineIds?: readonly string[]) {
  const run = await loadRun(ctx, runId);
  if (run.status !== 'draft') throw notDraft();
  if (lineIds !== undefined && lineIds.length === 0) {
    return { payRun: run, locked: [], byLineId: new Map<string, { id: string; employee_id: string; employment_id: string | null; kind: 'pay' | 'adjustment'; inputs: unknown }>(), people: new Map<string, Person>() };
  }
  const locked = await ctx.trx
    .selectFrom('ludy_hr.payroll_line')
    .select(['id', 'employee_id', 'employment_id', 'kind', 'inputs'])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', run.id)
    .$if(lineIds !== undefined, (q) => q.where('id', 'in', [...(lineIds as readonly string[])]))
    .$if(lineIds === undefined, (q) => q.where('kind', '=', 'pay'))
    .orderBy('id')
    .forUpdate()
    .execute();
  const byLineId = new Map(locked.map((l) => [l.id, l]));
  const people = new Map((await peopleOf(ctx, run.legal_entity_id, run.month)).map((p) => [p.employeeId, p]));
  return { payRun: run, locked, byLineId, people };
}

export function resolveDraftLineTarget(
  byLineId: ReadonlyMap<string, { id: string; employee_id: string; employment_id: string | null; kind: 'pay' | 'adjustment'; inputs: unknown }>,
  people: ReadonlyMap<string, Person>,
  lineId: string,
) {
  const line = byLineId.get(lineId);
  if (!line) throw lineNotFound();
  if (line.kind !== 'pay') throw new DomainError('HR_LINE_NOT_PAY', 422, 'Dòng điều chỉnh không có số liệu nhập');
  const person = people.get(line.employee_id);
  if (!person) throw new DomainError('HR_EMPLOYEE_NOT_PAID', 409, 'Nhân viên này không có lương trong tháng này');
  return { line, person, existing: parseInputs(line.inputs) };
}

export async function applyBatchLineUpdates(
  ctx: Ctx,
  runId: string,
  updates: readonly { lineId: string; employmentId: string; inputs: HrPayrollInputs; figures: LineFigures }[],
): Promise<void> {
  for (const u of updates) {
    await updatePayLine(ctx, u.lineId, u.employmentId, u.inputs, u.figures);
  }
  await ctx.trx.updateTable('ludy_hr.payroll_run').set({ updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', runId).execute();
}

export const runImportTimekeeping = defineCommand({
  name: 'hr.payroll.run.import_timekeeping',
  input: zHrRunImportTimekeeping,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { runId: string }) => ({ type: 'hr.payroll_run', id: input.runId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrRunWritten> => {
    userOf(ctx.actor);
    const { payRun, byLineId, people } = await lockDraftLines(ctx, input.runId, input.rows.map((r) => r.lineId));
    const resolvedRows = input.rows.map((row) => ({
      row,
      ...resolveDraftLineTarget(byLineId, people, row.lineId),
    }));
    // Refresh per_worked_day catalog allowances in one batched query when unpaidLeaveDays or daysNotEmployed change.
    const perDayRefreshWorkedDays = new Map<string, string>();
    const perDayRefreshEmpIds: string[] = [];
    for (const { row, line, existing } of resolvedRows) {
      if (
        existing.allowancesFromCatalog === true &&
        existing.allowances.some((a) => a.calcBasis === 'per_worked_day') &&
        (row.unpaidLeaveDays !== existing.unpaidLeaveDays || row.daysNotEmployed !== existing.daysNotEmployed)
      ) {
        perDayRefreshEmpIds.push(line.employee_id);
        perDayRefreshWorkedDays.set(
          line.employee_id,
          effectiveWorkedDaysForAllowances(payRun.working_days, {
            attendanceWorkedDays: existing.attendanceWorkedDays,
            unpaidLeaveDays: row.unpaidLeaveDays,
            daysNotEmployed: row.daysNotEmployed,
            sicknessBhxhDays: existing.sicknessBhxhDays,
            maternityBhxhDays: existing.maternityBhxhDays,
          }),
        );
      }
    }
    const refreshedAllowances =
      perDayRefreshEmpIds.length > 0
        ? await loadActiveRecurringAllowancesByEmployee(
            ctx,
            [...new Set(perDayRefreshEmpIds)],
            payRun.legal_entity_id,
            payRun.month,
            {
              defaultWorkingDays: payRun.working_days,
              workedDaysByEmployee: perDayRefreshWorkedDays,
              currency: payRun.currency,
            },
          )
        : new Map<string, HrPayrollInputs['allowances']>();

    const globalRules = await loadGlobalRulesForRun(
      ctx,
      payRun,
      resolvedRows.map(({ line }) => line.employee_id),
    );
    const updates = resolvedRows.map(({ row, line, person, existing }) => {
      const nextAllowances = perDayRefreshWorkedDays.has(line.employee_id)
        ? (refreshedAllowances.get(line.employee_id) ?? [])
        : existing.allowances;
      const merged: HrPayrollInputs = {
        ...existing,
        allowances: nextAllowances,
        unpaidLeaveDays: row.unpaidLeaveDays,
        unpaidLeaveFromLedger: false,
        unpaidLeaveManualOverride: true,
        daysNotEmployed: row.daysNotEmployed,
        nightHours: row.nightHours,
        overtime: row.overtime,
        overtimeFromRequests: sameOvertimeEntries(row.overtime, existing.overtime) ? existing.overtimeFromRequests : false,
      };
      return {
        lineId: line.id,
        employmentId: person.terms.id,
        inputs: merged,
        figures: figuresOf(person, merged, payRun.month, payRun.working_days, {
          localizationPack: payRun.localization_pack,
          currency: payRun.currency,
          globalRules: rulesForEmployee(globalRules, person.employeeId),
        }),
      };
    });
    await applyBatchLineUpdates(ctx, payRun.id, updates);
    ctx.audit({ updatedLines: input.rows.length });
    return { runId: payRun.id, lines: input.rows.length };
  },
});

export const runApplyThirteenthMonth = defineCommand({
  name: 'hr.payroll.run.apply_thirteenth_month',
  input: zHrRunApplyThirteenthMonth,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: runTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrRunWritten> => {
    userOf(ctx.actor);
    const { payRun, byLineId, people } = await lockDraftLines(ctx, input.runId, input.rows.map((r) => r.lineId));
    const globalRules = await loadGlobalRulesForRun(
      ctx,
      payRun,
      [...people.keys()],
    );
    const thirteenthMinorUnits = payrollCurrencyMinorUnits(payRun.currency);
    const updates = input.rows.map((row) => {
      const { line, person, existing } = resolveDraftLineTarget(byLineId, people, row.lineId);
      const thirteenth = calculateThirteenthMonthSalary({
        baseWage: person.terms.baseWage,
        workedMonths: row.workedMonths,
        minorUnits: thirteenthMinorUnits,
      });
      const nextBonus =
        input.mode === 'add'
          ? thirteenthMinorUnits > 0
            ? formatPayrollAmount(money(existing.bonus).plus(money(thirteenth.amount)), thirteenthMinorUnits)
            : toMoney(money(existing.bonus).plus(money(thirteenth.amount)))
          : thirteenth.amount;
      const merged = zHrPayrollInputs.parse({ ...existing, bonus: nextBonus });
      return {
        lineId: line.id,
        employmentId: person.terms.id,
        inputs: merged,
        figures: figuresOf(person, merged, payRun.month, payRun.working_days, {
          localizationPack: payRun.localization_pack,
          currency: payRun.currency,
          globalRules: rulesForEmployee(globalRules, person.employeeId),
        }),
      };
    });
    await applyBatchLineUpdates(ctx, payRun.id, updates);
    ctx.audit({ year: input.year, mode: input.mode, updatedLines: input.rows.length });
    return { runId: payRun.id, lines: input.rows.length };
  },
});

export function formatSyncUnpaidDays(raw: string): string {
  const exact = money(raw);
  const normalized = exact.toFixed();
  if (exact.isNegative() || exact.greaterThan('99.9') || !/^\d{1,2}(\.\d)?$/.test(normalized)) {
    throw new DomainError(
      'HR_LEAVE_DAYS_OUT_OF_RANGE',
      422,
      'Số ngày nghỉ không lương đồng bộ sang bảng lương chỉ hỗ trợ tối đa 1 chữ số thập phân (0 - 99,9 ngày)',
    );
  }
  return normalized;
}

async function resolveLegacySyncedLineIds(
  ctx: Ctx,
  runId: string,
  runMonth: string,
  runCreatedAt: Date,
  candidates: readonly { lineId: string; employeeId: string }[],
): Promise<ReadonlySet<string>> {
  if (candidates.length === 0) return new Set();
  const since = new Date(runCreatedAt.getTime() - 60_000);
  const lastSync = await ctx.trx
    .selectFrom('ludy_kernel.audit_event')
    .select(['occurred_at'])
    .where('org_id', '=', ctx.orgId)
    .where('occurred_at', '>=', since)
    .where('outcome', '=', 'ok')
    .where('command', '=', 'hr.payroll.run.sync_leave')
    .where('target_id', '=', runId)
    .orderBy('occurred_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!lastSync) return new Set();

  const employeeIds = [...new Set(candidates.map((c) => c.employeeId))];
  const lineIds = candidates.map((c) => c.lineId);
  const leaveWritten = await ctx.trx
    .selectFrom('ludy_kernel.audit_event')
    .select(['target_id'])
    .where('org_id', '=', ctx.orgId)
    .where('outcome', '=', 'ok')
    .where('command', '=', 'hr.payroll.leave.set')
    .where('target_id', 'in', employeeIds)
    .where('occurred_at', '<=', lastSync.occurred_at)
    .where(sql<boolean>`detail ->> 'month' = ${runMonth}`)
    .where(sql<boolean>`detail ->> 'kind' = 'unpaid_leave'`)
    .where(sql<boolean>`COALESCE(detail ->> 'cleared', 'false') <> 'true'`)
    .execute();
  const employeesWithPriorLeave = new Set(leaveWritten.flatMap((r) => (r.target_id ? [r.target_id] : [])));
  if (employeesWithPriorLeave.size === 0) return new Set();

  const editedAfterSync = await ctx.trx
    .selectFrom('ludy_kernel.audit_event')
    .select(['target_id'])
    .where('org_id', '=', ctx.orgId)
    .where('occurred_at', '>', lastSync.occurred_at)
    .where('outcome', '=', 'ok')
    .where('command', '=', 'hr.payroll.line.inputs.set')
    .where('target_id', 'in', lineIds)
    .execute();
  const editedLineIds = new Set(editedAfterSync.flatMap((r) => (r.target_id ? [r.target_id] : [])));

  const syncedLineIds = new Set<string>();
  for (const c of candidates) {
    if (employeesWithPriorLeave.has(c.employeeId) && !editedLineIds.has(c.lineId)) {
      syncedLineIds.add(c.lineId);
    }
  }
  return syncedLineIds;
}

/** Resolves the target BHXH leave days and provenance flag for draft payroll sync, preserving manual overrides. */
function resolveBhxhTarget(
  ledgerDays: string | undefined,
  currentDays: string,
  currentFromLedger: boolean | null,
): { days: string; fromLedger: boolean | null } {
  if (currentFromLedger === false) {
    return { days: currentDays, fromLedger: false };
  }
  if (ledgerDays !== undefined) {
    return { days: ledgerDays, fromLedger: true };
  }
  if (currentFromLedger === true) {
    return { days: '0', fromLedger: null };
  }
  return { days: currentDays, fromLedger: currentFromLedger };
}

export interface GuidedSyncStepCoreResult {
  runId: string;
  month: string;
  updatedLines: number;
  skippedManualOverrides: number;
  hasSourceEntries: boolean;
}

export async function syncLeaveForDraftRunCore(
  ctx: Ctx,
  runId: string,
  options?: { skipLock?: boolean | undefined; preserveManualOverrides?: boolean | undefined },
): Promise<GuidedSyncStepCoreResult> {
  if (!options?.skipLock) {
    const meta = await loadRunMeta(ctx, runId);
    await lockOvertimeRun(ctx.trx, ctx.orgId, meta.legal_entity_id, meta.month);
  }
  const { payRun, locked, byLineId, people } = await lockDraftLines(ctx, runId);
  const paidEmployeeIds = [...new Set(locked.filter((l) => people.has(l.employee_id)).map((l) => l.employee_id))];
  const entries =
    paidEmployeeIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_leave_entry')
          .select(['employee_id', 'kind', 'days', 'approved'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', paidEmployeeIds)
          .where('month', '=', payRun.month)
          .where('kind', 'in', ['unpaid_leave', 'sickness_bhxh', 'maternity_bhxh'])
          .execute();
  const unpaidByEmployee = new Map<string, string>();
  const sicknessByEmployee = new Map<string, string>();
  const maternityByEmployee = new Map<string, string>();
  for (const e of entries) {
    if (e.kind === 'unpaid_leave') {
      unpaidByEmployee.set(e.employee_id, formatSyncUnpaidDays(e.days));
    } else if (payRun.localization_pack !== 'global' && e.approved && e.kind === 'sickness_bhxh') {
      sicknessByEmployee.set(e.employee_id, formatSyncBhxhDays(e.days));
    } else if (payRun.localization_pack !== 'global' && e.approved && e.kind === 'maternity_bhxh') {
      maternityByEmployee.set(e.employee_id, formatSyncBhxhDays(e.days));
    }
  }
  const legacyCandidates = locked
    .filter((r) => {
      if (!people.has(r.employee_id) || unpaidByEmployee.has(r.employee_id)) return false;
      const parsed = parseInputs(r.inputs);
      return parsed.unpaidLeaveFromLedger === null && parsed.unpaidLeaveDays !== '0';
    })
    .map((r) => ({ lineId: r.id, employeeId: r.employee_id }));
  const legacySyncedLineIds = await resolveLegacySyncedLineIds(
    ctx,
    payRun.id,
    payRun.month,
    payRun.created_at,
    legacyCandidates,
  );
  const pendingChanges: Array<{
    line: {
      id: string;
      employee_id: string;
      employment_id: string | null;
      kind: 'pay' | 'adjustment';
      inputs: unknown;
    };
    person: Person;
    existing: HrPayrollInputs;
    nextUnpaidDays: string;
    nextFromLedger: boolean | null;
    clearUnpaidManualOverride: boolean;
    nextSickness: { days: string; fromLedger: boolean | null };
    nextMaternity: { days: string; fromLedger: boolean | null };
    needsPerDayRefresh: boolean;
  }> = [];
  const perDayRefreshWorkedDays = new Map<string, string>();
  const perDayRefreshEmpIds: string[] = [];
  let skippedManualOverrides = 0;

  for (const row of locked) {
    if (!people.has(row.employee_id)) continue;
    const { line, person, existing } = resolveDraftLineTarget(byLineId, people, row.id);
    const ledgerUnpaidDays = unpaidByEmployee.get(line.employee_id);
    const cameFromLedger = existing.unpaidLeaveFromLedger === true || legacySyncedLineIds.has(line.id);
    let nextUnpaidDays: string = existing.unpaidLeaveDays;
    let nextFromLedger: boolean | null = existing.unpaidLeaveFromLedger;
    let needsUnpaidStamp = false;
    let manualOverrideSkipped = false;
    // Untouched and pre-deploy lines hold `unpaidLeaveFromLedger: false, '0'` without `unpaidLeaveManualOverride`.
    // Only explicit manual edits (`unpaidLeaveManualOverride: true`, including `'0'`) or legacy non-zero edits are preserved.
    const hasManualUnpaidOverride =
      options?.preserveManualOverrides === true &&
      ledgerUnpaidDays !== undefined &&
      existing.unpaidLeaveFromLedger === false &&
      (existing.unpaidLeaveManualOverride === true || !money(existing.unpaidLeaveDays).isZero()) &&
      !money(existing.unpaidLeaveDays).equals(money(ledgerUnpaidDays));
    if (hasManualUnpaidOverride) {
      manualOverrideSkipped = true;
    } else if (ledgerUnpaidDays !== undefined) {
      nextUnpaidDays = ledgerUnpaidDays;
      nextFromLedger = true;
    } else if (cameFromLedger) {
      nextUnpaidDays = '0';
      nextFromLedger = false;
    } else if (existing.unpaidLeaveFromLedger === null && existing.unpaidLeaveDays !== '0') {
      nextFromLedger = false;
      needsUnpaidStamp = true;
    }
    const ledgerSickness = sicknessByEmployee.get(line.employee_id);
    // BHXH flags default to `null` for untouched lines, so `false` (including `'0'`) is always a manual override.
    const hasManualSicknessOverride =
      options?.preserveManualOverrides === true &&
      ledgerSickness !== undefined &&
      existing.sicknessBhxhFromLedger === false &&
      !money(existing.sicknessBhxhDays).equals(money(ledgerSickness));
    const nextSickness = hasManualSicknessOverride
      ? { days: existing.sicknessBhxhDays, fromLedger: existing.sicknessBhxhFromLedger }
      : resolveBhxhTarget(
          ledgerSickness,
          existing.sicknessBhxhDays,
          existing.sicknessBhxhFromLedger,
        );
    if (hasManualSicknessOverride) manualOverrideSkipped = true;

    const ledgerMaternity = maternityByEmployee.get(line.employee_id);
    const hasManualMaternityOverride =
      options?.preserveManualOverrides === true &&
      ledgerMaternity !== undefined &&
      existing.maternityBhxhFromLedger === false &&
      !money(existing.maternityBhxhDays).equals(money(ledgerMaternity));
    const nextMaternity = hasManualMaternityOverride
      ? { days: existing.maternityBhxhDays, fromLedger: existing.maternityBhxhFromLedger }
      : resolveBhxhTarget(
          ledgerMaternity,
          existing.maternityBhxhDays,
          existing.maternityBhxhFromLedger,
        );
    if (hasManualMaternityOverride) manualOverrideSkipped = true;
    if (manualOverrideSkipped) skippedManualOverrides += 1;

    const unpaidChanged = existing.unpaidLeaveDays !== nextUnpaidDays || (!hasManualUnpaidOverride && ledgerUnpaidDays !== undefined && existing.unpaidLeaveFromLedger !== nextFromLedger) || (cameFromLedger && existing.unpaidLeaveFromLedger !== nextFromLedger);
    const bhxhChanged =
      existing.sicknessBhxhDays !== nextSickness.days ||
      existing.sicknessBhxhFromLedger !== nextSickness.fromLedger ||
      existing.maternityBhxhDays !== nextMaternity.days ||
      existing.maternityBhxhFromLedger !== nextMaternity.fromLedger;
    if (!unpaidChanged && !bhxhChanged) {
      if (needsUnpaidStamp) {
        const stamped = zHrPayrollInputs.parse({ ...existing, unpaidLeaveFromLedger: false });
        await ctx.trx
          .updateTable('ludy_hr.payroll_line')
          .set({ inputs: JSON.stringify(stamped), updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', line.id)
          .execute();
      }
      continue;
    }
    const needsPerDayRefresh =
      existing.allowancesFromCatalog === true &&
      existing.allowances.some((a) => a.calcBasis === 'per_worked_day');
    if (needsPerDayRefresh) {
      perDayRefreshEmpIds.push(line.employee_id);
      perDayRefreshWorkedDays.set(
        line.employee_id,
        effectiveWorkedDaysForAllowances(payRun.working_days, {
          attendanceWorkedDays: existing.attendanceWorkedDays,
          unpaidLeaveDays: nextUnpaidDays,
          daysNotEmployed: existing.daysNotEmployed,
          sicknessBhxhDays: nextSickness.days,
          maternityBhxhDays: nextMaternity.days,
        }),
      );
    }
    const clearUnpaidManualOverride =
      !hasManualUnpaidOverride && (ledgerUnpaidDays !== undefined || cameFromLedger);
    pendingChanges.push({
      line,
      person,
      existing,
      nextUnpaidDays,
      nextFromLedger,
      clearUnpaidManualOverride,
      nextSickness,
      nextMaternity,
      needsPerDayRefresh,
    });
  }

  const refreshedAllowances =
    perDayRefreshEmpIds.length > 0
      ? await loadActiveRecurringAllowancesByEmployee(
          ctx,
          [...new Set(perDayRefreshEmpIds)],
          payRun.legal_entity_id,
          payRun.month,
          {
            defaultWorkingDays: payRun.working_days,
            workedDaysByEmployee: perDayRefreshWorkedDays,
            currency: payRun.currency,
          },
        )
      : new Map<string, HrPayrollInputs['allowances']>();

  const globalRules = await loadGlobalRulesForRun(
    ctx,
    payRun,
    pendingChanges.map((c) => c.person.employeeId),
  );
  const updates: { lineId: string; employmentId: string; inputs: HrPayrollInputs; figures: LineFigures }[] = [];
  for (const change of pendingChanges) {
    const syncedAllowances = change.needsPerDayRefresh
      ? (refreshedAllowances.get(change.line.employee_id) ?? [])
      : change.existing.allowances;
    const mergedRaw: Record<string, unknown> = {
      ...change.existing,
      allowances: syncedAllowances,
      unpaidLeaveDays: change.nextUnpaidDays,
      unpaidLeaveFromLedger: change.nextFromLedger,
      sicknessBhxhDays: change.nextSickness.days,
      sicknessBhxhFromLedger: change.nextSickness.fromLedger,
      maternityBhxhDays: change.nextMaternity.days,
      maternityBhxhFromLedger: change.nextMaternity.fromLedger,
    };
    if (change.clearUnpaidManualOverride) {
      delete mergedRaw.unpaidLeaveManualOverride;
    }
    const merged = zHrPayrollInputs.parse(mergedRaw);
    updates.push({
      lineId: change.line.id,
      employmentId: change.person.terms.id,
      inputs: merged,
      figures: figuresOf(change.person, merged, payRun.month, payRun.working_days, {
        localizationPack: payRun.localization_pack,
        currency: payRun.currency,
        globalRules: rulesForEmployee(globalRules, change.person.employeeId),
      }),
    });
  }
  await applyBatchLineUpdates(ctx, payRun.id, updates);
  const hasSourceEntries =
    unpaidByEmployee.size > 0 || sicknessByEmployee.size > 0 || maternityByEmployee.size > 0;
  return {
    runId: payRun.id,
    month: payRun.month,
    updatedLines: updates.length,
    skippedManualOverrides,
    hasSourceEntries,
  };
}

export async function syncOvertimeForDraftRunCore(
  ctx: Ctx,
  runId: string,
  options?: { skipLock?: boolean | undefined },
): Promise<GuidedSyncStepCoreResult> {
  if (!options?.skipLock) {
    const meta = await loadRunMeta(ctx, runId);
    await lockOvertimeRun(ctx.trx, ctx.orgId, meta.legal_entity_id, meta.month);
  }
  const { payRun, locked, byLineId, people } = await lockDraftLines(ctx, runId);
  const paidEmployeeIds = [...new Set(locked.filter((l) => people.has(l.employee_id)).map((l) => l.employee_id))];
  const overtimeByEmployee = await loadApprovedOvertimeByEmployee(ctx, paidEmployeeIds, payRun.month);
  const globalRules = await loadGlobalRulesForRun(ctx, payRun, paidEmployeeIds);
  const updates: { lineId: string; employmentId: string; inputs: HrPayrollInputs; figures: LineFigures }[] = [];
  let skippedManualOverrides = 0;
  for (const row of locked) {
    if (!people.has(row.employee_id)) continue;
    const { line, person, existing } = resolveDraftLineTarget(byLineId, people, row.id);
    const approvedOt = overtimeByEmployee.get(line.employee_id) ?? [];
    if (
      approvedOt.length > 0 &&
      !shouldSyncLineOvertimeFromRequests(existing.overtimeFromRequests, existing.overtime)
    ) {
      skippedManualOverrides += 1;
      continue;
    }
    const patch = syncOvertimePatch(existing, approvedOt);
    if (!patch) continue;
    const contractTermPatch =
      person.terms.termMonths !== null && line.employment_id !== person.terms.id
        ? { contractTermMonths: person.terms.termMonths }
        : {};
    const merged = zHrPayrollInputs.parse({
      ...existing,
      ...contractTermPatch,
      ...patch,
    });
    updates.push({
      lineId: line.id,
      employmentId: person.terms.id,
      inputs: merged,
      figures: figuresOf(person, merged, payRun.month, payRun.working_days, {
        localizationPack: payRun.localization_pack,
        currency: payRun.currency,
        globalRules: rulesForEmployee(globalRules, person.employeeId),
      }),
    });
  }
  await applyBatchLineUpdates(ctx, payRun.id, updates);
  return {
    runId: payRun.id,
    month: payRun.month,
    updatedLines: updates.length,
    skippedManualOverrides,
    hasSourceEntries: overtimeByEmployee.size > 0,
  };
}

export const runSyncLeave = defineCommand({
  name: 'hr.payroll.run.sync_leave',
  input: zHrRunRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: runTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrRunWritten> => {
    userOf(ctx.actor);
    const res = await syncLeaveForDraftRunCore(ctx, input.runId);
    ctx.audit({ month: res.month, updatedLines: res.updatedLines });
    return { runId: res.runId, lines: res.updatedLines };
  },
});

export const runSyncOvertime = defineCommand({
  name: 'hr.payroll.run.sync_overtime',
  input: zHrRunRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: runTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrRunWritten> => {
    userOf(ctx.actor);
    const res = await syncOvertimeForDraftRunCore(ctx, input.runId);
    ctx.audit({ month: res.month, updatedLines: res.updatedLines });
    return { runId: res.runId, lines: res.updatedLines };
  },
});

function deductCompOffOvertimeFromLine(
  currentOvertime: readonly PayrollOvertimeEntry[],
  deduction: { dayType: 'weekend' | 'holiday'; isNight: boolean; hours: string },
): PayrollOvertimeEntry[] {
  const targetDayKind = OVERTIME_DAY_KIND_BY_TYPE[deduction.dayType];
  let remaining = money(deduction.hours);
  if (!remaining.greaterThan(0)) return [...currentOvertime];

  const working = currentOvertime.map((e) => ({ ...e, hoursDec: money(e.hours) }));
  // Deduct matching (dayKind, night) first, then overflow within the same dayKind if shift-night buckets differ.
  for (const passNight of [deduction.isNight, !deduction.isNight]) {
    if (!remaining.greaterThan(0)) break;
    for (const entry of working) {
      if (!remaining.greaterThan(0)) break;
      if (entry.dayKind !== targetDayKind || entry.night !== passNight || !entry.hoursDec.greaterThan(0)) continue;
      const sub = entry.hoursDec.lt(remaining) ? entry.hoursDec : remaining;
      entry.hoursDec = entry.hoursDec.minus(sub);
      remaining = remaining.minus(sub);
    }
  }

  const next: PayrollOvertimeEntry[] = [];
  for (const entry of working) {
    if (!entry.hoursDec.greaterThan(0)) continue;
    for (const chunk of splitOvertimeHours(entry.hoursDec)) {
      if (money(chunk).greaterThan(0)) {
        next.push({ dayKind: entry.dayKind, night: entry.night, hours: chunk });
      }
    }
  }
  return next;
}

export async function syncEmployeeDraftPayrollOvertime(
  ctx: Ctx,
  legalEntityId: string,
  month: string,
  employeeId: string,
  compOffDeduction?: { dayType: 'weekend' | 'holiday'; isNight: boolean; hours: string },
): Promise<boolean> {
  const payRun = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month', 'working_days', 'currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('month', '=', month)
    .where('status', '=', 'draft')
    .forUpdate()
    .executeTakeFirst();
  if (!payRun) return false;
  const line = await ctx.trx
    .selectFrom('ludy_hr.payroll_line')
    .select(['id', 'employee_id', 'employment_id', 'kind', 'inputs'])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', payRun.id)
    .where('employee_id', '=', employeeId)
    .where('kind', '=', 'pay')
    .forUpdate()
    .executeTakeFirst();
  if (!line) return false;
  const parsed = parseInputs(line.inputs);
  const people = await peopleOf(ctx, legalEntityId, month, employeeId);
  const person = people[0];
  if (!person) return false;

  let patch: { overtime: HrPayrollInputs['overtime']; overtimeFromRequests?: boolean | null } | null = null;
  if (shouldSyncLineOvertimeFromRequests(parsed.overtimeFromRequests, parsed.overtime)) {
    const overtimeByEmployee = await loadApprovedOvertimeByEmployee(ctx, [employeeId], month);
    patch = syncOvertimePatch(parsed, overtimeByEmployee.get(employeeId) ?? []);
  } else if (compOffDeduction) {
    const deducted = deductCompOffOvertimeFromLine(parsed.overtime, compOffDeduction);
    if (!sameOvertimeEntries(parsed.overtime, deducted)) {
      patch = { overtime: deducted };
    }
  }
  if (!patch) return false;
  const contractTermPatch =
    person.terms.termMonths !== null && line.employment_id !== person.terms.id
      ? { contractTermMonths: person.terms.termMonths }
      : {};
  const merged = zHrPayrollInputs.parse({
    ...parsed,
    ...contractTermPatch,
    ...patch,
  });
  const globalRules = await loadGlobalRulesForRun(ctx, payRun, [employeeId]);
  const f = figuresOf(person, merged, payRun.month, payRun.working_days, {
    localizationPack: payRun.localization_pack,
    currency: payRun.currency,
    globalRules: rulesForEmployee(globalRules, employeeId),
  });
  await applyBatchLineUpdates(ctx, payRun.id, [{ lineId: line.id, employmentId: person.terms.id, inputs: merged, figures: f }]);
  return true;
}

export async function syncEmployeeDraftPayrollLeave(
  ctx: Ctx,
  legalEntityId: string,
  month: string,
  employeeId: string,
  approvedKind?: 'unpaid_leave' | 'sickness_bhxh' | 'maternity_bhxh',
): Promise<boolean> {
  const payRun = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month', 'working_days', 'currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('month', '=', month)
    .where('status', '=', 'draft')
    .forUpdate()
    .executeTakeFirst();
  if (!payRun) return false;
  const line = await ctx.trx
    .selectFrom('ludy_hr.payroll_line')
    .select(['id', 'employee_id', 'employment_id', 'kind', 'inputs'])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', payRun.id)
    .where('employee_id', '=', employeeId)
    .where('kind', '=', 'pay')
    .forUpdate()
    .executeTakeFirst();
  if (!line) return false;

  const people = await peopleOf(ctx, legalEntityId, month, employeeId);
  const person = people[0];
  if (!person) return false;

  const entries = await ctx.trx
    .selectFrom('ludy_hr.payroll_leave_entry')
    .select(['kind', 'days', 'approved'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', employeeId)
    .where('month', '=', month)
    .where('kind', 'in', ['unpaid_leave', 'sickness_bhxh', 'maternity_bhxh'])
    .execute();

  let ledgerUnpaid: string | undefined;
  let ledgerSickness: string | undefined;
  let ledgerMaternity: string | undefined;
  for (const e of entries) {
    if (e.kind === 'unpaid_leave') ledgerUnpaid = formatSyncUnpaidDays(e.days);
    else if (payRun.localization_pack !== 'global' && e.approved && e.kind === 'sickness_bhxh') ledgerSickness = formatSyncBhxhDays(e.days);
    else if (payRun.localization_pack !== 'global' && e.approved && e.kind === 'maternity_bhxh') ledgerMaternity = formatSyncBhxhDays(e.days);
  }

  const resolveSyncedField = (
    ledgerDays: string | undefined,
    currentDays: string,
    currentFromLedger: boolean | null,
  ): { days: string; fromLedger: boolean | null } => {
    if (ledgerDays !== undefined) return { days: ledgerDays, fromLedger: true };
    if (currentFromLedger === true) return { days: '0', fromLedger: false };
    return { days: currentDays, fromLedger: currentFromLedger };
  };

  const existing = parseInputs(line.inputs);
  // Approving a non-unpaid leave request (e.g. sickness/maternity BHXH) must never undo an explicit manual unpaid-leave override.
  // Approving a new `unpaid_leave` request explicitly applies the newly approved unpaid-leave ledger total.
  const preserveUnpaidOverride =
    approvedKind !== 'unpaid_leave' &&
    existing.unpaidLeaveFromLedger === false &&
    (existing.unpaidLeaveManualOverride === true || !money(existing.unpaidLeaveDays).isZero());
  const nextUnpaid = preserveUnpaidOverride
    ? { days: existing.unpaidLeaveDays, fromLedger: existing.unpaidLeaveFromLedger }
    : resolveSyncedField(ledgerUnpaid, existing.unpaidLeaveDays, existing.unpaidLeaveFromLedger);
  const nextSickness = resolveBhxhTarget(ledgerSickness, existing.sicknessBhxhDays, existing.sicknessBhxhFromLedger);
  const nextMaternity = resolveBhxhTarget(ledgerMaternity, existing.maternityBhxhDays, existing.maternityBhxhFromLedger);

  if (
    nextUnpaid.days === existing.unpaidLeaveDays &&
    nextUnpaid.fromLedger === existing.unpaidLeaveFromLedger &&
    nextSickness.days === existing.sicknessBhxhDays &&
    nextSickness.fromLedger === existing.sicknessBhxhFromLedger &&
    nextMaternity.days === existing.maternityBhxhDays &&
    nextMaternity.fromLedger === existing.maternityBhxhFromLedger
  ) {
    return false;
  }

  const contractTermPatch =
    person.terms.termMonths !== null && line.employment_id !== person.terms.id
      ? { contractTermMonths: person.terms.termMonths }
      : {};
  let syncedAllowances = existing.allowances;
  if (
    existing.allowancesFromCatalog === true &&
    existing.allowances.some((a) => a.calcBasis === 'per_worked_day')
  ) {
    const workedDays = effectiveWorkedDaysForAllowances(payRun.working_days, {
      attendanceWorkedDays: existing.attendanceWorkedDays,
      unpaidLeaveDays: nextUnpaid.days,
      daysNotEmployed: existing.daysNotEmployed,
      sicknessBhxhDays: nextSickness.days,
      maternityBhxhDays: nextMaternity.days,
    });
    const refreshed = await loadActiveRecurringAllowancesByEmployee(
      ctx,
      [employeeId],
      legalEntityId,
      month,
      {
        defaultWorkingDays: payRun.working_days,
        workedDaysByEmployee: new Map([[employeeId, workedDays]]),
        currency: payRun.currency,
      },
    );
    syncedAllowances = refreshed.get(employeeId) ?? [];
  }
  const mergedRaw: Record<string, unknown> = {
    ...existing,
    ...contractTermPatch,
    allowances: syncedAllowances,
    unpaidLeaveDays: nextUnpaid.days,
    unpaidLeaveFromLedger: nextUnpaid.fromLedger,
    sicknessBhxhDays: nextSickness.days,
    sicknessBhxhFromLedger: nextSickness.fromLedger,
    maternityBhxhDays: nextMaternity.days,
    maternityBhxhFromLedger: nextMaternity.fromLedger,
  };
  if (!preserveUnpaidOverride && (ledgerUnpaid !== undefined || existing.unpaidLeaveFromLedger === true)) {
    delete mergedRaw.unpaidLeaveManualOverride;
  }
  const merged = zHrPayrollInputs.parse(mergedRaw);
  const globalRules = await loadGlobalRulesForRun(ctx, payRun, [employeeId]);
  const f = figuresOf(person, merged, payRun.month, payRun.working_days, {
    localizationPack: payRun.localization_pack,
    currency: payRun.currency,
    globalRules: rulesForEmployee(globalRules, employeeId),
  });
  await applyBatchLineUpdates(ctx, payRun.id, [{ lineId: line.id, employmentId: person.terms.id, inputs: merged, figures: f }]);
  return true;
}

export async function syncStage6bForDraftRunCore(
  ctx: Ctx,
  runId: string,
  options?: { resetManualOverridesForLineId?: string | undefined; skipLock?: boolean | undefined },
): Promise<GuidedSyncStepCoreResult> {
  if (!options?.skipLock) {
    const meta = await loadRunMeta(ctx, runId);
    await lockOvertimeRun(ctx.trx, ctx.orgId, meta.legal_entity_id, meta.month);
  }
  const { payRun, locked, byLineId, people } = await lockDraftLines(ctx, runId);
  if (options?.resetManualOverridesForLineId !== undefined) {
    const targetRow = byLineId.get(options.resetManualOverridesForLineId);
    if (!targetRow) throw lineNotFound();
    if (!people.has(targetRow.employee_id)) {
      throw new DomainError('HR_EMPLOYEE_NOT_PAID', 409, 'Nhân viên này không có lương trong tháng này');
    }
  }
  const paidEmployeeIds = [...new Set(locked.filter((l) => people.has(l.employee_id)).map((l) => l.employee_id))];
  const stage6bByEmployee = await loadApprovedStage6bByEmployee(ctx, paidEmployeeIds, payRun.legal_entity_id, payRun.month);
  const globalRules = await loadGlobalRulesForRun(ctx, payRun, paidEmployeeIds);
  const updates: { lineId: string; employmentId: string; inputs: HrPayrollInputs; figures: LineFigures }[] = [];
  const linkedAdvIds: string[] = [];
  const linkedAdvInstIds: string[] = [];
  const linkedAdjIds: string[] = [];
  const linkedTripExpIds: string[] = [];
  const linkedStaffExpIds: string[] = [];
  let skippedManualOverrides = 0;
  for (const row of locked) {
    if (!people.has(row.employee_id)) continue;
    const { line, person, existing } = resolveDraftLineTarget(byLineId, people, row.id);
    const resetManualOverrides = options?.resetManualOverridesForLineId === line.id;
    const s6b = syncStage6bPatch(existing, stage6bByEmployee.get(line.employee_id), { resetManualOverrides });
    linkedAdvIds.push(...s6b.advanceIds);
    linkedAdvInstIds.push(...s6b.installmentIds);
    linkedAdjIds.push(...s6b.adjustmentIds);
    linkedTripExpIds.push(...s6b.tripExpenseIds);
    linkedStaffExpIds.push(...s6b.staffExpenseIds);
    if (s6b.skippedManualOverrideFields.length > 0) {
      skippedManualOverrides += 1;
    }
    if (!s6b.changed) continue;
    const contractTermPatch =
      person.terms.termMonths !== null && line.employment_id !== person.terms.id
        ? { contractTermMonths: person.terms.termMonths }
        : {};
    const merged = zHrPayrollInputs.parse({
      ...existing,
      ...contractTermPatch,
      ...s6b.patch,
    });
    updates.push({
      lineId: line.id,
      employmentId: person.terms.id,
      inputs: merged,
      figures: figuresOf(person, merged, payRun.month, payRun.working_days, {
        localizationPack: payRun.localization_pack,
        currency: payRun.currency,
        globalRules: rulesForEmployee(globalRules, person.employeeId),
      }),
    });
  }
  await applyBatchLineUpdates(ctx, payRun.id, updates);
  await linkSyncedStage6bRun(ctx, payRun.id, linkedAdvIds, linkedAdjIds, linkedTripExpIds, linkedAdvInstIds, linkedStaffExpIds);
  return {
    runId: payRun.id,
    month: payRun.month,
    updatedLines: updates.length,
    skippedManualOverrides,
    hasSourceEntries: stage6bByEmployee.size > 0,
  };
}

export const runSyncStage6b = defineCommand({
  name: 'hr.payroll.run.sync_stage6b',
  input: zHrRunSyncStage6b,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: runTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_request', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_installment', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_adjustment_item', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_expense', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', ['payroll_run_id', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrRunWritten> => {
    userOf(ctx.actor);
    const res = await syncStage6bForDraftRunCore(ctx, input.runId, {
      resetManualOverridesForLineId: input.resetManualOverridesForLineId,
    });
    ctx.audit({
      month: res.month,
      updatedLines: res.updatedLines,
      ...(input.resetManualOverridesForLineId ? { resetManualOverridesForLineId: input.resetManualOverridesForLineId } : {}),
      ...(res.skippedManualOverrides > 0 ? { skippedManualOverrideLines: res.skippedManualOverrides } : {}),
    });
    return {
      runId: res.runId,
      lines: res.updatedLines,
      ...(res.skippedManualOverrides > 0 ? { skippedManualOverrideLines: res.skippedManualOverrides } : {}),
    };
  },
});

export interface SyncEmployeeStage6bResult {
  synced: boolean;
  syncedFields: HrStage6bManualOverrideField[];
  skippedFields: HrStage6bManualOverrideField[];
}

export async function syncEmployeeDraftPayrollStage6b(
  ctx: Ctx,
  legalEntityId: string,
  month: string,
  employeeId: string,
): Promise<SyncEmployeeStage6bResult> {
  const payRun = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month', 'working_days', 'currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('month', '=', month)
    .where('status', '=', 'draft')
    .forUpdate()
    .executeTakeFirst();
  if (!payRun) return { synced: false, syncedFields: [], skippedFields: [] };
  const line = await ctx.trx
    .selectFrom('ludy_hr.payroll_line')
    .select(['id', 'employment_id', 'inputs'])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', payRun.id)
    .where('employee_id', '=', employeeId)
    .where('kind', '=', 'pay')
    .forUpdate()
    .executeTakeFirst();
  if (!line) return { synced: false, syncedFields: [], skippedFields: [] };
  const people = await peopleOf(ctx, legalEntityId, month);
  const person = people.find((p) => p.employeeId === employeeId);
  if (!person) return { synced: false, syncedFields: [], skippedFields: [] };
  const parsed = parseInputs(line.inputs);
  const stage6bByEmployee = await loadApprovedStage6bByEmployee(ctx, [employeeId], legalEntityId, month);
  const s6b = syncStage6bPatch(parsed, stage6bByEmployee.get(employeeId));
  await linkSyncedStage6bRun(
    ctx,
    payRun.id,
    s6b.advanceIds,
    s6b.adjustmentIds,
    s6b.tripExpenseIds,
    s6b.installmentIds,
    s6b.staffExpenseIds,
  );
  if (!s6b.changed) {
    return {
      synced: s6b.syncedFields.length > 0,
      syncedFields: s6b.syncedFields,
      skippedFields: s6b.skippedManualOverrideFields,
    };
  }
  const contractTermPatch =
    person.terms.termMonths !== null && line.employment_id !== person.terms.id
      ? { contractTermMonths: person.terms.termMonths }
      : {};
  const merged = zHrPayrollInputs.parse({
    ...parsed,
    ...contractTermPatch,
    ...s6b.patch,
  });
  const globalRules = await loadGlobalRulesForRun(ctx, payRun, [employeeId]);
  const f = figuresOf(person, merged, payRun.month, payRun.working_days, {
    localizationPack: payRun.localization_pack,
    currency: payRun.currency,
    globalRules: rulesForEmployee(globalRules, employeeId),
  });
  await applyBatchLineUpdates(ctx, payRun.id, [{ lineId: line.id, employmentId: person.terms.id, inputs: merged, figures: f }]);
  return {
    synced: true,
    syncedFields: s6b.syncedFields,
    skippedFields: s6b.skippedManualOverrideFields,
  };
}

export async function syncStage8cForDraftRunCore(
  ctx: Ctx,
  runId: string,
  options?: { resetManualOverridesForLineId?: string | undefined; skipLock?: boolean | undefined },
): Promise<GuidedSyncStepCoreResult> {
  if (!options?.skipLock) {
    const meta = await loadRunMeta(ctx, runId);
    await lockOvertimeRun(ctx.trx, ctx.orgId, meta.legal_entity_id, meta.month);
  }
  const { payRun, locked, byLineId, people } = await lockDraftLines(ctx, runId);
  if (options?.resetManualOverridesForLineId !== undefined) {
    const targetRow = byLineId.get(options.resetManualOverridesForLineId);
    if (!targetRow) throw lineNotFound();
    if (!people.has(targetRow.employee_id)) {
      throw new DomainError('HR_EMPLOYEE_NOT_PAID', 409, 'Nhân viên này không có lương trong tháng này');
    }
  }
  const paidEmployeeIds = [...new Set(locked.filter((l) => people.has(l.employee_id)).map((l) => l.employee_id))];
  const syncWorkedDaysByEmployee = new Map<string, string>(
    locked
      .filter((l) => people.has(l.employee_id))
      .map((l) => [l.employee_id, effectiveWorkedDaysForAllowances(payRun.working_days, parseInputs(l.inputs))]),
  );
  const catalogByEmployee = await loadActiveRecurringAllowancesByEmployee(ctx, paidEmployeeIds, payRun.legal_entity_id, payRun.month, {
    defaultWorkingDays: payRun.working_days,
    workedDaysByEmployee: syncWorkedDaysByEmployee,
    currency: payRun.currency,
  });
  const kpiByEmployee = await loadApprovedKpiByEmployee(ctx, paidEmployeeIds, payRun.legal_entity_id, payRun.month, {
    commissionRunId: payRun.id,
    currency: payRun.currency,
  });
  const globalRules = await loadGlobalRulesForRun(ctx, payRun, paidEmployeeIds);
  const updates: { lineId: string; employmentId: string; inputs: HrPayrollInputs; figures: LineFigures }[] = [];
  const linkedKpiIds: string[] = [];
  let skippedManualOverrides = 0;
  for (const row of locked) {
    if (!people.has(row.employee_id)) continue;
    const { line, person, existing } = resolveDraftLineTarget(byLineId, people, row.id);
    const resetManualOverrides = options?.resetManualOverridesForLineId === line.id;
    const s8c = syncStage8cInputs(
      existing,
      catalogByEmployee.get(line.employee_id),
      kpiByEmployee.get(line.employee_id),
      { resetManualOverrides },
    );
    linkedKpiIds.push(...s8c.kpiEntryIds);
    if (s8c.skippedManualOverride) {
      skippedManualOverrides += 1;
    }
    if (!s8c.changed) continue;
    const contractTermPatch =
      person.terms.termMonths !== null && line.employment_id !== person.terms.id
        ? { contractTermMonths: person.terms.termMonths }
        : {};
    const merged = zHrPayrollInputs.parse({
      ...s8c.nextInputs,
      ...contractTermPatch,
    });
    updates.push({
      lineId: line.id,
      employmentId: person.terms.id,
      inputs: merged,
      figures: figuresOf(person, merged, payRun.month, payRun.working_days, {
        localizationPack: payRun.localization_pack,
        currency: payRun.currency,
        globalRules: rulesForEmployee(globalRules, person.employeeId),
      }),
    });
  }
  await applyBatchLineUpdates(ctx, payRun.id, updates);
  await linkSyncedStage8cRun(ctx, payRun.id, linkedKpiIds);
  return {
    runId: payRun.id,
    month: payRun.month,
    updatedLines: updates.length,
    skippedManualOverrides,
    hasSourceEntries: catalogByEmployee.size > 0 || kpiByEmployee.size > 0,
  };
}

export const runSyncStage8c = defineCommand({
  name: 'hr.payroll.run.sync_stage8c',
  input: zHrRunSyncStage8c,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: runTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['payroll_run_id', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrRunWritten> => {
    userOf(ctx.actor);
    const res = await syncStage8cForDraftRunCore(ctx, input.runId, {
      resetManualOverridesForLineId: input.resetManualOverridesForLineId,
    });
    ctx.audit({
      month: res.month,
      updatedLines: res.updatedLines,
      ...(input.resetManualOverridesForLineId ? { resetManualOverridesForLineId: input.resetManualOverridesForLineId } : {}),
      ...(res.skippedManualOverrides > 0 ? { skippedManualOverrideLines: res.skippedManualOverrides } : {}),
    });
    return {
      runId: res.runId,
      lines: res.updatedLines,
      ...(res.skippedManualOverrides > 0 ? { skippedManualOverrideLines: res.skippedManualOverrides } : {}),
    };
  },
});

export interface SyncEmployeeStage8cResult {
  synced: boolean;
  syncedAllowances: boolean;
  syncedKpi: boolean;
  skippedManualOverride: boolean;
}

export async function syncEmployeeDraftPayrollStage8c(
  ctx: Ctx,
  legalEntityId: string,
  month: string,
  employeeId: string,
): Promise<SyncEmployeeStage8cResult> {
  const payRun = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month', 'working_days', 'currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('month', '=', month)
    .where('status', '=', 'draft')
    .forUpdate()
    .executeTakeFirst();
  if (!payRun) return { synced: false, syncedAllowances: false, syncedKpi: false, skippedManualOverride: false };
  const line = await ctx.trx
    .selectFrom('ludy_hr.payroll_line')
    .select(['id', 'employment_id', 'inputs'])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', payRun.id)
    .where('employee_id', '=', employeeId)
    .where('kind', '=', 'pay')
    .forUpdate()
    .executeTakeFirst();
  if (!line) return { synced: false, syncedAllowances: false, syncedKpi: false, skippedManualOverride: false };
  const people = await peopleOf(ctx, legalEntityId, month);
  const person = people.find((p) => p.employeeId === employeeId);
  if (!person) return { synced: false, syncedAllowances: false, syncedKpi: false, skippedManualOverride: false };
  const parsed = parseInputs(line.inputs);
  const catalogByEmployee = await loadActiveRecurringAllowancesByEmployee(ctx, [employeeId], legalEntityId, month, {
    defaultWorkingDays: payRun.working_days,
    workedDaysByEmployee: new Map([[employeeId, effectiveWorkedDaysForAllowances(payRun.working_days, parsed)]]),
    currency: payRun.currency,
  });
  const kpiByEmployee = await loadApprovedKpiByEmployee(ctx, [employeeId], legalEntityId, month, {
    commissionRunId: payRun.id,
    currency: payRun.currency,
  });
  const s8c = syncStage8cInputs(parsed, catalogByEmployee.get(employeeId), kpiByEmployee.get(employeeId));
  await linkSyncedStage8cRun(ctx, payRun.id, s8c.kpiEntryIds);
  if (!s8c.changed) {
    return {
      synced: s8c.syncedAllowances || s8c.syncedKpi,
      syncedAllowances: s8c.syncedAllowances,
      syncedKpi: s8c.syncedKpi,
      skippedManualOverride: s8c.skippedManualOverride,
    };
  }
  const contractTermPatch =
    person.terms.termMonths !== null && line.employment_id !== person.terms.id
      ? { contractTermMonths: person.terms.termMonths }
      : {};
  const merged = zHrPayrollInputs.parse({
    ...s8c.nextInputs,
    ...contractTermPatch,
  });
  const globalRules = await loadGlobalRulesForRun(ctx, payRun, [employeeId]);
  const f = figuresOf(person, merged, payRun.month, payRun.working_days, {
    localizationPack: payRun.localization_pack,
    currency: payRun.currency,
    globalRules: rulesForEmployee(globalRules, employeeId),
  });
  await applyBatchLineUpdates(ctx, payRun.id, [{ lineId: line.id, employmentId: person.terms.id, inputs: merged, figures: f }]);
  return {
    synced: true,
    syncedAllowances: s8c.syncedAllowances,
    syncedKpi: s8c.syncedKpi,
    skippedManualOverride: s8c.skippedManualOverride,
  };
}

// Stage 39C S39C-2 (#10856): Single-shot idempotent sync of approved sales commission statements
// into an open draft payroll run under PIT-taxable / outside-BHXH kpiCommission, respecting
// VN Labor Code Art. 102 zero-VND floor and refusing approved/paid/closed runs.
// Caller MUST hold lockOvertimeRun(ctx.trx, ctx.orgId, legalEntityId, periodMonth) first.
export interface SyncDraftPayrollCommissionsCoreOutput {
  result: HrCommissionSyncPayrollResult;
  skippedManualOverrides: number;
  hasApprovedLines: boolean;
}

export async function syncDraftPayrollCommissionsForRunCore(
  ctx: Ctx,
  params: {
    legalEntityId: string;
    periodMonth: string;
    runId?: string | undefined;
    onManualOverride?: 'throw' | 'skip' | undefined;
  },
): Promise<SyncDraftPayrollCommissionsCoreOutput> {
  const { legalEntityId, periodMonth, runId } = params;
  const onManualOverride = params.onManualOverride ?? 'throw';

  const targetRun = runId
    ? await ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'legal_entity_id', 'month', 'status', 'working_days', 'currency'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', runId)
        .forUpdate()
        .executeTakeFirst()
    : await ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'legal_entity_id', 'month', 'status', 'working_days', 'currency'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('month', '=', periodMonth)
        .forUpdate()
        .executeTakeFirst();

  if (
    !targetRun ||
    targetRun.legal_entity_id !== legalEntityId ||
    targetRun.month !== periodMonth
  ) {
    throw new DomainError(
      'HR_RUN_NOT_FOUND',
      404,
      'Chưa mở kỳ lương nháp cho pháp nhân và tháng này để đồng bộ hoa hồng',
    );
  }
  if (targetRun.status !== 'draft') {
    throw new DomainError(
      'HR_RUN_NOT_DRAFT',
      409,
      'Kỳ lương đã duyệt, đã trả hoặc đã khóa nên không thể đồng bộ hoa hồng',
    );
  }
  if (targetRun.currency !== 'VND') {
    throw new DomainError(
      'HR_POSTING_REQUIRES_VND',
      422,
      'Sales commission payroll sync currently supports VND payroll runs only',
    );
  }

  const { payRun, locked, byLineId, people } = await lockDraftLines(ctx, targetRun.id);

  const approvedLines = await ctx.trx
    .selectFrom('ludy_hr.commission_statement_line')
    .select(['id', 'employee_id', 'commission_amount_vnd', 'payroll_run_id'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('period_month', '=', periodMonth)
    .where('status', '=', 'approved')
    .orderBy('employee_id', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();

  const payLineByEmployeeId = new Map<string, (typeof locked)[number]>();
  for (const row of locked) {
    if (people.has(row.employee_id)) {
      payLineByEmployeeId.set(row.employee_id, row);
    }
  }

  const unsyncedLines = approvedLines.filter((r) => r.payroll_run_id === null);
  const alreadySyncedLines = approvedLines.filter((r) => r.payroll_run_id === payRun.id);

  const eligibleUnsyncedIds: string[] = [];
  const skippedEmployeeIds = new Set<string>();
  const manualOverrideEmployeeIds = new Set<string>();
  for (const line of unsyncedLines) {
    const draftLine = payLineByEmployeeId.get(line.employee_id);
    if (!draftLine) {
      skippedEmployeeIds.add(line.employee_id);
      continue;
    }
    const existingInputs = parseInputs(draftLine.inputs);
    const isManualKpiOverride =
      existingInputs.kpiCommissionFromEntries === false ||
      (existingInputs.kpiCommissionFromEntries == null &&
        !money(existingInputs.kpiCommission ?? '0').isZero());
    if (isManualKpiOverride) {
      if (onManualOverride === 'skip') {
        manualOverrideEmployeeIds.add(line.employee_id);
        continue;
      }
      throw new DomainError(
        'HR_COMMISSION_PAYROLL_NOT_SYNCED',
        409,
        'Dòng lương nháp đang có giá trị hoa hồng nhập thủ công; hãy đặt lại về tự động trước khi đồng bộ hoa hồng',
      );
    }
    eligibleUnsyncedIds.push(line.id);
  }

  if (eligibleUnsyncedIds.length > 0) {
    await ctx.trx
      .updateTable('ludy_hr.commission_statement_line')
      .set({
        payroll_run_id: payRun.id,
        synced_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('period_month', '=', periodMonth)
      .where('status', '=', 'approved')
      .where('payroll_run_id', 'is', null)
      .where('id', 'in', eligibleUnsyncedIds)
      .execute();
  }

  const syncedLinesByEmployee = new Map<string, Array<{ commissionAmountVnd: string }>>();
  const eligibleSet = new Set(eligibleUnsyncedIds);
  for (const line of approvedLines) {
    if (line.payroll_run_id === payRun.id || eligibleSet.has(line.id)) {
      const bucket = syncedLinesByEmployee.get(line.employee_id) ?? [];
      bucket.push({ commissionAmountVnd: line.commission_amount_vnd });
      syncedLinesByEmployee.set(line.employee_id, bucket);
    }
  }

  const affectedEmployeeIds = [...syncedLinesByEmployee.keys()];
  const kpiByEmployee = await loadApprovedKpiByEmployee(
    ctx,
    affectedEmployeeIds,
    legalEntityId,
    periodMonth,
    { commissionRunId: payRun.id },
  );

  const globalRules = await loadGlobalRulesForRun(ctx, payRun, affectedEmployeeIds);
  const updates: { lineId: string; employmentId: string; inputs: HrPayrollInputs; figures: LineFigures }[] = [];
  const linkedKpiIds: string[] = [];

  for (const empId of affectedEmployeeIds) {
    const draftLine = payLineByEmployeeId.get(empId);
    if (!draftLine) continue;
    const { line, person, existing } = resolveDraftLineTarget(byLineId, people, draftLine.id);
    const isManualKpiOverride =
      existing.kpiCommissionFromEntries === false ||
      (existing.kpiCommissionFromEntries == null && !money(existing.kpiCommission ?? '0').isZero());
    if (isManualKpiOverride) {
      if (onManualOverride === 'skip') {
        manualOverrideEmployeeIds.add(empId);
        continue;
      }
      throw new DomainError(
        'HR_COMMISSION_PAYROLL_NOT_SYNCED',
        409,
        'Dòng lương nháp đang có giá trị hoa hồng nhập thủ công; hãy đặt lại về tự động trước khi đồng bộ hoa hồng',
      );
    }

    const approvedKpi = kpiByEmployee.get(empId);
    const targetKpi = approvedKpi?.kpiCommission ?? '0';
    const currentKpi = existing.kpiCommission ?? '0';
    if (approvedKpi && approvedKpi.entryIds.length > 0) {
      linkedKpiIds.push(...approvedKpi.entryIds);
    }
    if (!money(currentKpi).equals(targetKpi) || existing.kpiCommissionFromEntries !== true) {
      const contractTermPatch =
        person.terms.termMonths !== null && line.employment_id !== person.terms.id
          ? { contractTermMonths: person.terms.termMonths }
          : {};
      const merged = zHrPayrollInputs.parse({
        ...existing,
        kpiCommission: targetKpi,
        kpiCommissionFromEntries: true,
        ...contractTermPatch,
      });
      updates.push({
        lineId: line.id,
        employmentId: person.terms.id,
        inputs: merged,
        figures: figuresOf(person, merged, payRun.month, payRun.working_days, {
          localizationPack: payRun.localization_pack,
          currency: payRun.currency,
          globalRules: rulesForEmployee(globalRules, person.employeeId),
        }),
      });
    }
  }

  if (updates.length > 0) {
    await applyBatchLineUpdates(ctx, payRun.id, updates);
  }
  if (linkedKpiIds.length > 0) {
    await linkSyncedStage8cRun(ctx, payRun.id, linkedKpiIds);
  }

  let totalGross = money('0');
  let totalClawback = money('0');
  let totalPayable = money('0');
  let totalCarryover = money('0');
  const art102FlooredEmployees: HrCommissionArt102FloorEmployee[] = [];

  for (const [empId, lines] of syncedLinesByEmployee.entries()) {
    const net = calculateNetPayrollCommission(lines);
    totalGross = totalGross.plus(money(net.grossCommissionVnd));
    totalClawback = totalClawback.plus(money(net.totalClawbackVnd));
    totalPayable = totalPayable.plus(money(net.payableCommissionVnd));
    totalCarryover = totalCarryover.plus(money(net.carryoverClawbackVnd));
    if (net.art102FloorApplied) {
      art102FlooredEmployees.push({
        employeeId: empId,
        rawNetVnd: net.rawNetVnd,
        payableCommissionVnd: net.payableCommissionVnd,
        carryoverClawbackVnd: net.carryoverClawbackVnd,
      });
    }
  }

  const fmtInt = (d: Decimal): string => (d.isZero() ? '0' : d.toFixed(0));
  return {
    result: {
      runId: payRun.id,
      legalEntityId,
      periodMonth,
      syncedLineCount: eligibleUnsyncedIds.length,
      alreadySyncedCount: alreadySyncedLines.length,
      updatedEmployeeCount: updates.length,
      skippedEmployeeCount: skippedEmployeeIds.size,
      totalGrossCommissionVnd: fmtInt(totalGross),
      totalClawbackVnd: fmtInt(totalClawback),
      totalPayableCommissionVnd: fmtInt(totalPayable),
      totalCarryoverClawbackVnd: fmtInt(totalCarryover),
      art102FlooredEmployees,
    },
    skippedManualOverrides: manualOverrideEmployeeIds.size,
    hasApprovedLines: approvedLines.length > 0,
  };
}

export async function syncDraftPayrollCommissionsForRun(
  ctx: Ctx,
  params: {
    legalEntityId: string;
    periodMonth: string;
    runId?: string | undefined;
  },
): Promise<HrCommissionSyncPayrollResult> {
  const { result } = await syncDraftPayrollCommissionsForRunCore(ctx, params);
  return result;
}

// A signed correction of an approved month, carried in a draft run of a later month. The differences are typed; net and the employer's cost follow from them. A correction is never
// an edit of the approved line.
export const lineAdjust = defineCommand({
  name: 'hr.payroll.line.adjust',
  input: zHrLineAdjust,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: runTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [
      'legal_entity_id', 'run_id', 'employee_id', 'employment_id', 'kind', 'status', 'gross', 'employee_insurance', 'employer_insurance', 'union_fee', 'taxable_income', 'pit', 'net', 'employer_cost', 'breakdown', 'adjusts_run_id', 'note',
      'created_by', 'created_at', 'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrRunWritten> => {
    const userId = userOf(ctx.actor);
    const meta = await loadRunMeta(ctx, input.runId);
    await lockOvertimeRun(ctx.trx, ctx.orgId, meta.legal_entity_id, meta.month);
    const run = await loadRun(ctx, input.runId);
    if (run.status !== 'draft') throw notDraft();
    const target = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.adjustsRunId)
      .executeTakeFirst();
    if (!target) throw runNotFound();
    if (target.status === 'draft') throw new DomainError('HR_ADJUST_NOT_APPROVED', 409, 'Chỉ điều chỉnh được tháng đã duyệt; tháng chưa duyệt thì sửa thẳng');
    if (target.legal_entity_id !== run.legal_entity_id || target.month >= run.month) {
      throw new DomainError('HR_ADJUST_NOT_EARLIER', 422, 'Dòng điều chỉnh nằm ở bảng lương của một tháng sau tháng được sửa, cùng pháp nhân');
    }
    if (target.currency !== run.currency || target.localization_pack !== run.localization_pack) {
      throw new DomainError('HR_POSTING_CURRENCY_MISMATCH', 422, 'Adjustment run currency and localization pack must match the target payroll run');
    }
    const employee = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', run.legal_entity_id)
      .where('id', '=', input.employeeId)
      .executeTakeFirst();
    if (!employee) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    const paid = await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select(['id', 'employment_id'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', target.id)
      .where('employee_id', '=', input.employeeId)
      .where('kind', '=', 'pay')
      .executeTakeFirst();
    if (!paid) throw new DomainError('HR_ADJUST_NOT_PAID', 422, 'Nhân viên này không có dòng lương trong tháng được sửa');
    // The correction is booked to the cost department of the line it corrects: that line's terms are copied, and a line without them is refused rather than guessed at.
    if (!paid.employment_id) throw new DomainError('HR_ADJUST_NO_TERMS', 422, 'Dòng lương được sửa không có hợp đồng nên không biết bộ phận hạch toán; không lập được dòng điều chỉnh');
    // The split of the insurance across the funds is typed, signed, and adds up to the insurance totals: the entry is built from it, never from a guess.
    const seen = new Set<string>();
    let employeeSplit = money(0);
    let employerSplit = money(0);
    for (const f of input.funds) {
      if (seen.has(f.fund)) throw new DomainError('HR_ADJUST_FUNDS', 422, 'Mỗi quỹ bảo hiểm chỉ nhập một lần trong dòng điều chỉnh');
      seen.add(f.fund);
      employeeSplit = employeeSplit.plus(money(f.employee));
      employerSplit = employerSplit.plus(money(f.employer));
    }
    if (!employeeSplit.equals(money(input.employeeInsurance)) || !employerSplit.equals(money(input.employerInsurance))) {
      throw new DomainError('HR_ADJUST_FUNDS', 422, 'Số bảo hiểm chia theo từng quỹ phải bằng tổng bảo hiểm đã nhập (phần người lao động và phần doanh nghiệp)');
    }
    if (run.localization_pack === 'global') {
      if (
        !money(input.employeeInsurance).isZero() ||
        !money(input.employerInsurance).isZero() ||
        !money(input.unionFee).isZero() ||
        input.funds.length > 0
      ) {
        throw new DomainError(
          'HR_ADJUST_FUNDS',
          422,
          'Vietnam statutory insurance, funds, and union fee must be zero on Global Mode payroll adjustments',
        );
      }
      const minorUnits = payrollCurrencyMinorUnits(run.currency);
      for (const rawAmt of [input.gross, input.taxableIncome, input.pit]) {
        if (money(rawAmt).decimalPlaces() > minorUnits) {
          throw new DomainError(
            'HR_GLOBAL_DEDUCTION_AMOUNT_PRECISION',
            422,
            `Adjustment amounts for ${run.currency} support at most ${minorUnits} decimal place(s)`,
          );
        }
      }
    }
    const gross = money(input.gross);
    const net = gross.minus(money(input.employeeInsurance)).minus(money(input.pit));
    const employerCost = gross.plus(money(input.employerInsurance)).plus(money(input.unionFee));
    const fmtAdj = (v: Decimal) =>
      run.localization_pack === 'global' ? formatPayrollAmount(v, payrollCurrencyMinorUnits(run.currency)) : toMoney(v);
    const line = await ctx.trx
      .insertInto('ludy_hr.payroll_line')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: run.legal_entity_id,
        run_id: run.id,
        employee_id: input.employeeId,
        employment_id: paid.employment_id,
        kind: 'adjustment',
        status: 'calculated',
        gross: fmtAdj(gross),
        employee_insurance: fmtAdj(money(input.employeeInsurance)),
        employer_insurance: fmtAdj(money(input.employerInsurance)),
        union_fee: fmtAdj(money(input.unionFee)),
        taxable_income: fmtAdj(money(input.taxableIncome)),
        pit: fmtAdj(money(input.pit)),
        net: fmtAdj(net),
        employer_cost: fmtAdj(employerCost),
        // The same shape a pay line's breakdown holds, so the posting reads both alike: the split across the funds, and no deductions of the person's own (the net is gross less insurance and tax).
        breakdown: JSON.stringify({
          insurance: { funds: input.funds.map((f) => ({ fund: f.fund, employee: toMoney(money(f.employee)), employer: toMoney(money(f.employer)) })) },
          deductions: { advance: '0', damage: '0', other: '0' },
        }),
        adjusts_run_id: target.id,
        note: input.note,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({ runId: run.id, lineId: line.id, adjustsRunId: target.id, employeeId: input.employeeId, gross: auditValue(LINE, 'gross', input.gross) });
    return { runId: run.id, lineId: line.id };
  },
});

export interface StoredLine {
  id: string;
  employee_id: string;
  // The terms the figures were computed from (a `pay` line): what the posting reads the function of the person's work through.
  employment_id: string | null;
  kind: 'pay' | 'adjustment';
  status: 'calculated' | 'refused';
  inputs: unknown;
  gross: string | null;
  employee_insurance: string | null;
  employer_insurance: string | null;
  union_fee: string | null;
  taxable_income: string | null;
  pit: string | null;
  net: string | null;
  employer_cost: string | null;
  checks: unknown;
  rules_used: unknown;
  refusal: string | null;
}

export const LINE_COLUMNS = ['id', 'employee_id', 'employment_id', 'kind', 'status', 'inputs', 'gross', 'employee_insurance', 'employer_insurance', 'union_fee', 'taxable_income', 'pit', 'net', 'employer_cost', 'checks', 'rules_used', 'refusal'] as const;

export const figuresOfLine = (l: StoredLine): HrRunFigures | null =>
  l.status === 'refused' || l.gross === null
    ? null
    : {
        gross: l.gross,
        employeeInsurance: l.employee_insurance ?? '0',
        employerInsurance: l.employer_insurance ?? '0',
        unionFee: l.union_fee ?? '0',
        taxableIncome: l.taxable_income ?? '0',
        pit: l.pit ?? '0',
        net: l.net ?? '0',
        employerCost: l.employer_cost ?? '0',
      };

const zeroFigures = (): Record<keyof HrRunFigures, Decimal> => ({ gross: money(0), employeeInsurance: money(0), employerInsurance: money(0), unionFee: money(0), taxableIncome: money(0), pit: money(0), net: money(0), employerCost: money(0) });

export function totalsOf(lines: readonly StoredLine[]): HrRunFigures {
  const t = zeroFigures();
  for (const l of lines) {
    const f = figuresOfLine(l);
    if (!f) continue;
    for (const key of Object.keys(t) as (keyof HrRunFigures)[]) t[key] = t[key].plus(money(f[key]));
  }
  return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, toMoney(v)])) as unknown as HrRunFigures;
}

const refsOf = (value: unknown): RuleRef[] => (Array.isArray(value) ? (value as RuleRef[]) : []);
export const checksOf = (value: unknown): HrCheck[] => (Array.isArray(value) ? (value as HrCheck[]) : []);

function sameChecks(stored: readonly HrCheck[], fresh: readonly HrCheck[]): boolean {
  if (stored.length !== fresh.length) return false;
  const a = [...stored].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const b = [...fresh].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return a.every((c, i) => {
    const f = b[i];
    return f !== undefined && c.id === f.id && c.ok === f.ok && money(c.actual).equals(money(f.actual)) && money(c.limit).equals(money(f.limit));
  });
}

function sameRuleIds(stored: readonly RuleRef[], fresh: readonly RuleRef[]): boolean {
  if (stored.length !== fresh.length) return false;
  const a = stored.map((r) => r.id).sort();
  const b = fresh.map((r) => r.id).sort();
  return a.every((id, i) => id === b[i]);
}

interface CanonicalAppliedDeductionRule {
  ruleId: string;
  code: string;
  label: string;
  kind: string;
  calcMode: string;
  amount: Decimal;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareAppliedDeductionRules(a: CanonicalAppliedDeductionRule, b: CanonicalAppliedDeductionRule): number {
  return (
    compareLex(a.ruleId, b.ruleId) ||
    compareLex(a.code, b.code) ||
    compareLex(a.kind, b.kind) ||
    compareLex(a.calcMode, b.calcMode) ||
    compareLex(a.label, b.label) ||
    a.amount.comparedTo(b.amount)
  );
}

function parseAppliedDeductionRules(breakdown: unknown): CanonicalAppliedDeductionRule[] | null {
  if (breakdown === null || breakdown === undefined) return [];
  let parsed: unknown = breakdown;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const raw = (parsed as Record<string, unknown>).appliedDeductionRules;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const rules: CanonicalAppliedDeductionRule[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.ruleId !== 'string' ||
      typeof rec.code !== 'string' ||
      typeof rec.label !== 'string' ||
      typeof rec.kind !== 'string' ||
      typeof rec.calcMode !== 'string' ||
      typeof rec.amount !== 'string' ||
      rec.amount.trim() === ''
    ) {
      return null;
    }
    let amount: Decimal;
    try {
      amount = money(rec.amount);
    } catch {
      return null;
    }
    if (!amount.isFinite()) return null;
    rules.push({
      ruleId: rec.ruleId,
      code: rec.code,
      label: rec.label,
      kind: rec.kind,
      calcMode: rec.calcMode,
      amount,
    });
  }
  return rules.sort(compareAppliedDeductionRules);
}

function sameAppliedDeductionRules(storedBreakdown: unknown, freshBreakdown: unknown): boolean {
  const stored = parseAppliedDeductionRules(storedBreakdown);
  const fresh = parseAppliedDeductionRules(freshBreakdown);
  if (stored === null || fresh === null) return false;
  if (stored.length !== fresh.length) return false;
  return stored.every((s, i) => {
    const f = fresh[i];
    return (
      f !== undefined &&
      s.ruleId === f.ruleId &&
      s.code === f.code &&
      s.label === f.label &&
      s.kind === f.kind &&
      s.calcMode === f.calcMode &&
      s.amount.equals(f.amount)
    );
  });
}

function canonicalAppliedDeductionRulesKey(breakdown: unknown): readonly [string, string, string, string, string, string][] {
  const parsed = parseAppliedDeductionRules(breakdown);
  if (!parsed || parsed.length === 0) return [];
  return parsed.map((r) => [r.ruleId, r.code, r.label, r.kind, r.calcMode, r.amount.toFixed()]);
}

// The fingerprint of the figures a person looks at: the run's month and working days, and every line's identity, inputs, figures and rules. If any of it changes after the sheet was
// shown, an approval that names the old fingerprint is refused and the person looks again.
export function fingerprintOf(
  run: { id: string; month: string; working_days: string },
  lines: readonly (StoredLine & { breakdown?: unknown })[],
): string {
  const rows = [...lines]
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .map((l) => {
      const appliedRules = canonicalAppliedDeductionRulesKey(l.breakdown);
      return [
        l.id,
        l.employee_id,
        l.employment_id,
        l.kind,
        l.status,
        JSON.stringify(l.inputs),
        l.gross,
        l.employee_insurance,
        l.employer_insurance,
        l.union_fee,
        l.taxable_income,
        l.pit,
        l.net,
        l.employer_cost,
        l.refusal,
        refsOf(l.rules_used).map((r) => r.id),
        ...(appliedRules.length > 0 ? [appliedRules] : []),
      ];
    });
  return createHash('sha256').update(JSON.stringify({ run: [run.id, run.month, run.working_days], rows })).digest('hex');
}

const ruleView = (row: (typeof PAYROLL_RULES)[number]): HrRuleView => ({
  id: row.id,
  kind: row.kind,
  key: row.key,
  effectiveFrom: row.effectiveFrom,
  status: row.status,
  cite: row.source.cite,
  confidence: row.source.confidence,
});

// The rules the lines used, from the rule set as it is now (a row the accountant has since confirmed no longer blocks), and the ones still `commentary`.
export function rulesOfLines(lines: readonly StoredLine[]): { used: HrRuleView[]; blocking: HrRuleView[] } {
  const calculations = lines.filter((l) => l.kind === 'pay' && l.status === 'calculated').map((l) => ({ rulesUsed: refsOf(l.rules_used) }));
  const result = listRulesUsed(calculations, PAYROLL_RULES);
  return { used: result.used.map(ruleView), blocking: result.commentary.map(ruleView) };
}

export const failedChecks = (lines: readonly StoredLine[]): number => lines.filter((l) => checksOf(l.checks).some((c) => !c.ok)).length;

export async function computeDraftRunStalenessCore(
  ctx: ReadCtx,
  run: {
    id: string;
    legal_entity_id: string;
    month: string;
    working_days: string;
    currency: string;
    localization_pack: 'vn' | 'global';
  },
  lines: readonly (StoredLine & { breakdown: unknown })[],
): Promise<{ staleCount: number; paidEmployeeIds: string[] }> {
  const people = await peopleOf(ctx, run.legal_entity_id, run.month);
  const globalRules = await loadGlobalRulesForRun(
    ctx,
    run,
    people.map((p) => p.employeeId),
  );
  const payLines = new Map(lines.filter((l) => l.kind === 'pay').map((l) => [l.employee_id, l]));
  const stale = people.filter((person) => {
    const l = payLines.get(person.employeeId);
    if (!l) return true;
    if (l.employment_id !== person.terms.id) return true;
    const f = figuresOf(person, parseInputs(l.inputs), run.month, run.working_days, {
      localizationPack: run.localization_pack,
      currency: run.currency,
      globalRules: rulesForEmployee(globalRules, person.employeeId),
    });
    const same = (a: string | null, b: string | null) => (a === null || b === null ? a === b : money(a).equals(money(b)));
    const freshChecks = JSON.parse(f.checks) as HrCheck[];
    const freshRules = JSON.parse(f.rules_used) as RuleRef[];
    return !(
      f.status === l.status &&
      f.refusal === l.refusal &&
      same(f.gross, l.gross) &&
      same(f.employee_insurance, l.employee_insurance) &&
      same(f.employer_insurance, l.employer_insurance) &&
      same(f.union_fee, l.union_fee) &&
      same(f.taxable_income, l.taxable_income) &&
      same(f.pit, l.pit) &&
      same(f.net, l.net) &&
      same(f.employer_cost, l.employer_cost) &&
      sameChecks(checksOf(l.checks), freshChecks) &&
      sameRuleIds(refsOf(l.rules_used), freshRules) &&
      sameAppliedDeductionRules(l.breakdown, f.breakdown)
    );
  });
  const paidNow = new Set(people.map((p) => p.employeeId));
  const orphaned = [...payLines.keys()].filter((employeeId) => !paidNow.has(employeeId));
  return {
    staleCount: stale.length + orphaned.length,
    paidEmployeeIds: [...paidNow],
  };
}

export const runApprove = defineCommand({
  name: 'hr.payroll.run.approve',
  input: zHrRunApprove,
  // Approving freezes the month and is the gate to the posting: R3, a fresh second factor of a person (the runtime refuses an agent), owners and admins.
  risk: 'R3',
  sideEffect: 'irreversible',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: runTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['status', 'approved_by', 'approved_at', 'approval', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_installment', ['status', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_branch_allocation', [...BRANCH_ALLOCATION_WRITE_COLUMNS]),
  ],
  handler: async (ctx, input): Promise<HrRunWritten> => {
    const userId = userOf(ctx.actor);
    const meta = await loadRunMeta(ctx, input.runId);
    await lockOvertimeRun(ctx.trx, ctx.orgId, meta.legal_entity_id, meta.month);
    const run = await loadRun(ctx, input.runId);
    if (run.status !== 'draft') throw new DomainError('HR_RUN_NOT_DRAFT', 409, 'Bảng lương này đã được duyệt');
    const lines = (await ctx.trx.selectFrom('ludy_hr.payroll_line').select([...LINE_COLUMNS, 'breakdown']).where('org_id', '=', ctx.orgId).where('run_id', '=', run.id).execute()) as (StoredLine & { breakdown: unknown })[];
    if (lines.length === 0) throw new DomainError('HR_RUN_EMPTY', 422, 'Bảng lương chưa có dòng nào để duyệt');
    const refused = lines.filter((l) => l.status === 'refused').length;
    if (refused > 0) throw new DomainError('HR_RUN_HAS_REFUSED', 422, `${refused} dòng chưa tính được; sửa số liệu của các dòng đó rồi mới duyệt`, { refused });
    // Read due scheduled pay changes BEFORE `peopleOf` so a concurrent `apply_due` commit under READ COMMITTED
    // is guaranteed to trigger either `HR_PAYROLL_SCHEDULED_PAY_CHANGES_DUE` (if still scheduled here)
    // or `HR_RUN_STALE` (if already applied before this query, since `peopleOf` will see the new employment row).
    const dueScheduledPayChanges = await loadDueScheduledPayChangesForMonth(
      ctx,
      run.legal_entity_id,
      run.month,
    );
    // The lines must still be what the calculator gives for the people, terms, dependents and rules as they are now (and rest on the terms in force): a raise, a new function, a dependent or a hire added since the month was opened,
    // or a rule that moved, would otherwise be frozen into the month unseen. The person recalculates and looks again.
    const people = await peopleOf(ctx, run.legal_entity_id, run.month);
    const globalRules = await loadGlobalRulesForRun(
      ctx,
      run,
      people.map((p) => p.employeeId),
    );
    const payLines = new Map(lines.filter((l) => l.kind === 'pay').map((l) => [l.employee_id, l]));
    const stale = people.filter((person) => {
      const l = payLines.get(person.employeeId);
      if (!l) return true;
      // The line must rest on the terms in force for the month: a change that leaves the figures alone (a new function of the work, which picks the expense account of the posting) is still a change.
      if (l.employment_id !== person.terms.id) return true;
      const f = figuresOf(person, parseInputs(l.inputs), run.month, run.working_days, {
        localizationPack: run.localization_pack,
        currency: run.currency,
        globalRules: rulesForEmployee(globalRules, person.employeeId),
      });
      const same = (a: string | null, b: string | null) => (a === null || b === null ? a === b : money(a).equals(money(b)));
      const freshChecks = JSON.parse(f.checks) as HrCheck[];
      const freshRules = JSON.parse(f.rules_used) as RuleRef[];
      return !(
        f.status === l.status &&
        f.refusal === l.refusal &&
        same(f.gross, l.gross) &&
        same(f.employee_insurance, l.employee_insurance) &&
        same(f.employer_insurance, l.employer_insurance) &&
        same(f.union_fee, l.union_fee) &&
        same(f.taxable_income, l.taxable_income) &&
        same(f.pit, l.pit) &&
        same(f.net, l.net) &&
        same(f.employer_cost, l.employer_cost) &&
        sameChecks(checksOf(l.checks), freshChecks) &&
        sameRuleIds(refsOf(l.rules_used), freshRules) &&
        sameAppliedDeductionRules(l.breakdown, f.breakdown)
      );
    });
    // A pay line of a person no longer paid in this month (ended before it, erased, no terms in force) is stale too: approving would freeze pay for someone who is not paid.
    const paidNow = new Set(people.map((p) => p.employeeId));
    const orphaned = [...payLines.keys()].filter((employeeId) => !paidNow.has(employeeId));
    const staleCount = stale.length + orphaned.length;
    if (staleCount > 0) throw new DomainError('HR_RUN_STALE', 409, `${staleCount} dòng không còn khớp với hợp đồng, người phụ thuộc, nhân sự hoặc quy tắc hiện tại; hãy bấm tính lại cả bảng rồi xem lại`, { stale: staleCount });
    const { used, blocking } =
      run.localization_pack === 'global'
        ? { used: [] as HrRuleView[], blocking: [] as HrRuleView[] }
        : rulesOfLines(lines);
    // The gate: a rule still `commentary` (not yet read against its primary text by the accountant) blocks the month. The answer lists the rows with where each comes from.
    if (run.localization_pack !== 'global' && blocking.length > 0) {
      throw new DomainError('HR_RULES_COMMENTARY', 422, `Có ${blocking.length} quy tắc dùng trong bảng lương này chưa được kế toán xác nhận nên chưa duyệt được`, { rules: blocking });
    }
    const fingerprint = fingerprintOf(run, lines);
    if (fingerprint !== input.fingerprint) throw new DomainError('HR_RUN_CHANGED', 409, 'Số liệu đã thay đổi từ lúc bạn xem bảng lương; hãy xem lại rồi duyệt');
    const flagged = failedChecks(lines);
    if (flagged > 0 && !input.acceptFlags) {
      throw new DomainError('HR_FLAGS_NOT_ACCEPTED', 422, `${flagged} dòng có cảnh báo (lương tối thiểu, mức khấu trừ hoặc giới hạn làm thêm giờ); hãy xem và xác nhận đã xem`, { flagged });
    }
    const paidEmployeeIds = [...paidNow];
    const unsyncedCommissions =
      run.currency === 'VND' && paidEmployeeIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_hr.commission_statement_line')
            .select((eb) => eb.fn.count<string>('id').as('cnt'))
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', run.legal_entity_id)
            .where('period_month', '=', run.month)
            .where('employee_id', 'in', paidEmployeeIds)
            .where('status', '=', 'approved')
            .where('payroll_run_id', 'is', null)
            .executeTakeFirst()
        : undefined;
    const unsyncedCommissionCount = Number(unsyncedCommissions?.cnt ?? '0');
    if (unsyncedCommissionCount > 0) {
      throw new DomainError(
        'HR_COMMISSION_PAYROLL_NOT_SYNCED',
        409,
        `Còn ${unsyncedCommissionCount} dòng hoa hồng đã duyệt chưa được đồng bộ vào kỳ lương nháp; hãy đồng bộ hoa hồng trước khi duyệt bảng lương`,
        { unsyncedCommissionCount },
      );
    }
    if (dueScheduledPayChanges.count > 0) {
      throw new DomainError(
        'HR_PAYROLL_SCHEDULED_PAY_CHANGES_DUE',
        409,
        `Còn ${dueScheduledPayChanges.count} điều chỉnh lương đã hẹn ngày hiệu lực từ đầu kỳ lương ${run.month} trở về trước nhưng chưa được áp dụng; hãy áp dụng (hoặc hủy nếu kỳ hiệu lực cũ đã chốt) các thay đổi lương đến hạn rồi tính lại bảng lương trước khi duyệt`,
        { scheduledPayChangesDue: dueScheduledPayChanges.count },
      );
    }
    const totals = totalsOf(lines);
    // Stage 39A (#10360): materialize draft branch payroll cost allocations while status is still 'draft',
    // then transition run status to 'approved' and freeze allocations atomically in the same transaction.
    await materializeDraftBranchAllocations(ctx, {
      id: run.id,
      legal_entity_id: run.legal_entity_id,
      month: run.month,
    });
    await ctx.trx
      .updateTable('ludy_hr.payroll_run')
      .set({
        status: 'approved',
        approved_by: userId,
        approved_at: ctx.now,
        approval: JSON.stringify({ fingerprint, totals, rules: used, flaggedLines: flagged, flagsAccepted: input.acceptFlags, lines: lines.length }),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', run.id)
      .execute();
    await freezeBranchAllocations(ctx, run.id);
    await ctx.trx
      .updateTable('ludy_hr.salary_advance_installment')
      .set({ status: 'deducted', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('payroll_run_id', '=', run.id)
      .where('status', '=', 'scheduled')
      .execute();
    await ctx.emit('hr.payslip.published', {
      runId: run.id,
      legalEntityId: run.legal_entity_id,
    });
    ctx.audit({ runId: run.id, month: run.month, lines: lines.length, rules: used.length, flaggedLines: flagged, approval: auditValue(RUN, 'approval', totals) });
    return { runId: run.id, lines: lines.length };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Queries: every one sensitive (the audit row of the read is committed before it starts).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

const totalsFromStore = (value: unknown): HrRunFigures | null => (value !== null && typeof value === 'object' && 'totals' in value ? ((value as { totals: HrRunFigures }).totals) : null);

export const runList = defineQuery({
  name: 'hr.payroll.run.list',
  input: zHrRunList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrRunSummary[]> => {
    const runs = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'working_days', 'currency', 'localization_pack', 'approved_at'])
      .where('org_id', '=', ctx.orgId)
      .$if(input.legalEntityId !== undefined, (q) => q.where('legal_entity_id', '=', input.legalEntityId as string))
      .orderBy('month', 'desc')
      .orderBy('id')
      .limit(input.limit)
      .execute();
    if (runs.length === 0) return [];
    const lines = (await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select([...LINE_COLUMNS, 'run_id'])
      .where('org_id', '=', ctx.orgId)
      .where(
        'run_id',
        'in',
        runs.map((r) => r.id),
      )
      .execute()) as (StoredLine & { run_id: string })[];
    return runs.map((r) => {
      const own = lines.filter((l) => l.run_id === r.id);
      return {
        id: r.id,
        legalEntityId: r.legal_entity_id,
        month: r.month,
        status: r.status,
        workingDays: r.working_days,
        currency: r.currency,
        localizationPack: r.localization_pack,
        lines: own.filter((l) => l.kind === 'pay').length,
        refused: own.filter((l) => l.status === 'refused').length,
        totals: totalsOf(own),
        approvedAt: r.approved_at === null ? null : new Date(r.approved_at).toISOString(),
      };
    });
  },
});

export async function employerName(ctx: ReadCtx, legalEntityId: string): Promise<string> {
  const row = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('name').where('org_id', '=', ctx.orgId).where('id', '=', legalEntityId).executeTakeFirst();
  return row?.name ?? '';
}

export const runSheet = defineQuery({
  name: 'hr.payroll.run.sheet',
  input: zHrRunRef,
  access: MANAGERS,
  sensitive: true,
  target: runTarget,
  handler: async (ctx, input): Promise<HrRunSheet> => {
    const run = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'working_days', 'currency', 'localization_pack', 'approved_at', 'approval'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!run) throw runNotFound();
    const lines = (await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select([...LINE_COLUMNS, 'breakdown', 'note', 'adjusts_run_id'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', run.id)
      .orderBy('kind')
      .orderBy('id')
      .execute()) as (StoredLine & { breakdown: unknown; note: string | null; adjusts_run_id: string | null; employment_id: string | null })[];
    const employeeIds = [...new Set(lines.map((l) => l.employee_id))];
    const employees = employeeIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_employee')
          .select(['id', 'display_name', 'ended_on', 'erased_at', 'is_foreign', 'work_permit_exempt', 'work_permit_expires_on'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', employeeIds)
          .execute();
    const firstTerms = employeeIds.length === 0
      ? []
      : await ctx.trx.selectFrom('ludy_hr.payroll_employment').select(['id', 'employee_id', 'effective_from', 'contract_type', 'contract_end_on', 'probation_end_on']).where('org_id', '=', ctx.orgId).where('employee_id', 'in', employeeIds).execute();
    const adjusted = [...new Set(lines.flatMap((l) => (l.adjusts_run_id ? [l.adjusts_run_id] : [])))];
    const adjustedRuns = adjusted.length === 0 ? [] : await ctx.trx.selectFrom('ludy_hr.payroll_run').select(['id', 'month']).where('org_id', '=', ctx.orgId).where('id', 'in', adjusted).execute();
    const leaveYear = run.month.slice(0, 4);
    const leaveRows = employeeIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_leave_entry')
          .select(['employee_id', 'month', 'kind', 'days', 'approved'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', employeeIds)
          .where('month', '>=', `${leaveYear}-01`)
          .where('month', '<=', run.month)
          .execute();
    const leaveByEmployee = new Map<string, LeaveEntry[]>();
    for (const row of leaveRows) {
      if (row.kind !== 'unpaid_leave' && !row.approved) continue;
      const list = leaveByEmployee.get(row.employee_id) ?? [];
      list.push({ kind: row.kind, month: row.month, days: row.days, approved: row.approved });
      leaveByEmployee.set(row.employee_id, list);
    }
    const draft = run.status === 'draft';
    const stage6bByEmployee =
      draft && employeeIds.length > 0
        ? await loadApprovedStage6bByEmployee(ctx, employeeIds, run.legal_entity_id, run.month)
        : new Map<string, Stage6bApprovedSummary>();
    const today = vietnamDay(new Date());
    const start = monthStart(run.month);
    const end = monthEnd(run.month);
    const inMonth = (day: Date | string | null | undefined): boolean => {
      if (!day) return false;
      const formatted = iso(day);
      return formatted >= start && formatted <= end;
    };
    const views: HrLineView[] = lines.map((l) => {
      const employee = employees.find((e) => e.id === l.employee_id);
      const checks = checksOf(l.checks);
      const own = firstTerms.filter((t) => t.employee_id === l.employee_id).sort((a, b) => (iso(a.effective_from) < iso(b.effective_from) ? -1 : 1));
      const used = own.find((t) => t.id === l.employment_id);
      const flags: HrLineFlag[] = [];
      let exceededAnnualDays: string | undefined;
      let stage6bManualOverrides: HrStage6bManualOverride[] | undefined;
      if (l.status === 'refused') flags.push('refused');
      if (checks.some((c) => c.id === 'minimum_wage' && !c.ok)) flags.push('check_minimum_wage');
      if (checks.some((c) => c.id === 'deduction_cap' && !c.ok)) flags.push('check_deduction_cap');
      if (checks.some((c) => c.id === 'overtime_cap' && !c.ok)) flags.push('check_overtime_cap');
      // The net pay under the month's minimum wage is flagged too: a deduction or unpaid days can take it there even when the base wage is above it.
      const minimum = checks.find((c) => c.id === 'minimum_wage');
      if (minimum && l.net !== null && money(l.net).lessThan(money(minimum.limit))) flags.push('net_below_minimum');
      if (l.kind === 'pay') {
        const first = own[0];
        if (first && iso(first.effective_from) > start && iso(first.effective_from) <= end) flags.push('new_hire');
        if (inMonth(employee?.ended_on) || inMonth(used?.contract_end_on)) flags.push('ends_this_month');
        if (inMonth(used?.probation_end_on)) flags.push('probation_ends_this_month');
        if (inMonth(employee?.ended_on) && first && employee?.ended_on && countCompletedCalendarMonths(iso(first.effective_from), iso(employee.ended_on)) >= 12) {
          flags.push('severance_check');
        }
        const breakdown = l.breakdown as { insurance?: { suspended?: string | null }; tax?: { mode?: string } } | null;
        if (breakdown?.insurance?.suspended === 'sickness_leave' || breakdown?.insurance?.suspended === 'maternity_leave') {
          flags.push('bhxh_suspended_regime');
        }
        if (breakdown?.tax?.mode === 'non_resident_flat') {
          flags.push('non_resident_flat_pit');
        }
        if (employee && employee.erased_at == null && employee.work_permit_expires_on != null) {
          const isEndedBeforePeriod = employee.ended_on != null && iso(employee.ended_on) < start;
          const isStillActiveToday = employee.ended_on == null || iso(employee.ended_on) >= today;
          const permitArgs = {
            status: isEndedBeforePeriod ? 'ended' : 'active',
            erased: false,
            isForeign: Boolean(employee.is_foreign),
            workPermitExempt: Boolean(employee.work_permit_exempt),
            workPermitExpiresOn: iso(employee.work_permit_expires_on),
          };
          if (
            (run.status === 'draft' && isStillActiveToday && workPermitAlertsFor(permitArgs, today, 30).length > 0) ||
            workPermitAlertsFor(permitArgs, end, 30).length > 0
          ) {
            flags.push('work_permit_expiring');
          }
        }
        const parsedLineInputs = parseInputs(l.inputs);
        if (draft) {
          const overrideCheck = syncStage6bPatch(parsedLineInputs, stage6bByEmployee.get(l.employee_id));
          if (overrideCheck.manualOverrides.length > 0) {
            flags.push('stage6b_manual_override');
            stage6bManualOverrides = overrideCheck.manualOverrides;
          }
        }
        if (used?.contract_type === 'fixed_term' && l.status === 'refused' && parsedLineInputs.contractTermMonths === null) {
          flags.push('fixed_term_months_missing');
        }
        if (first && run.localization_pack !== 'global') {
          try {
            const leaveBalance = computeAnnualLeaveBalance(
              {
                year: leaveYear,
                category: parsedLineInputs.leaveCategory,
                ...(parsedLineInputs.standardAnnualDays !== null
                  ? { standardAnnualDays: parsedLineInputs.standardAnnualDays }
                  : {}),
                hireDate: iso(first.effective_from),
                endedOn: employee?.ended_on ? iso(employee.ended_on) : null,
                asOfMonth: run.month,
                entries: leaveByEmployee.get(l.employee_id) ?? [],
              },
              PAYROLL_RULES,
            );
            if (money(leaveBalance.exceededAnnualDays).greaterThan(0)) {
              flags.push('annual_leave_exceeded');
              exceededAnnualDays = leaveBalance.exceededAnnualDays;
            }
          } catch (error) {
            if (!(error instanceof PayrollRefusedError)) throw error;
          }
        }
      }
      return {
        id: l.id,
        employeeId: l.employee_id,
        employeeName: employee?.display_name ?? '',
        kind: l.kind,
        status: l.status,
        refusal: l.refusal,
        inputs: (l.inputs ?? {}) as Record<string, unknown>,
        figures: figuresOfLine(l),
        breakdown: (l.breakdown ?? null) as Record<string, unknown> | null,
        checks,
        flags,
        ...(exceededAnnualDays !== undefined ? { exceededAnnualDays } : {}),
        ...(stage6bManualOverrides !== undefined ? { stage6bManualOverrides } : {}),
        note: l.note,
        adjustsMonth: l.adjusts_run_id ? (adjustedRuns.find((r) => r.id === l.adjusts_run_id)?.month ?? null) : null,
      };
    });
    const stored = run.approval as { rules?: HrRuleView[] } | null;
    const { used, blocking } =
      run.localization_pack === 'global'
        ? { used: [] as HrRuleView[], blocking: [] as HrRuleView[] }
        : draft
          ? rulesOfLines(lines)
          : { used: stored?.rules ?? [], blocking: [] as HrRuleView[] };
    const obstacles: HrRunSheet['obstacles'] = [];
    if (lines.length === 0) obstacles.push('no_lines');
    if (lines.some((l) => l.status === 'refused')) obstacles.push('refused_lines');
    if (run.localization_pack !== 'global' && blocking.length > 0) obstacles.push('rules_commentary');
    return {
      run: {
        id: run.id,
        legalEntityId: run.legal_entity_id,
        employerName: await employerName(ctx, run.legal_entity_id),
        month: run.month,
        status: run.status,
        workingDays: run.working_days,
        currency: run.currency,
        localizationPack: run.localization_pack,
        approvedAt: run.approved_at === null ? null : new Date(run.approved_at).toISOString(),
      },
      lines: views,
      totals: draft ? totalsOf(lines) : (totalsFromStore(run.approval) ?? totalsOf(lines)),
      rules: used,
      blocking,
      fingerprint: fingerprintOf(run, lines),
      approvable: draft && obstacles.length === 0,
      obstacles,
    };
  },
});

// A payslip of Labor Code Art. 95(3): the stored facts of one person's month and nothing recomputed. An adjustment line has no payslip (it is a correction in the books).
export const linePayslip = defineQuery({
  name: 'hr.payroll.line.payslip',
  input: zHrPayslipRef,
  access: MANAGERS,
  sensitive: true,
  target: (input: { lineId: string }) => ({ type: 'hr.payroll_line', id: input.lineId }),
  handler: async (ctx, input): Promise<HrPayslip> => {
    const line = await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select([...LINE_COLUMNS, 'run_id', 'breakdown'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.lineId)
      .executeTakeFirst();
    if (!line) throw lineNotFound();
    if (line.kind !== 'pay' || line.status !== 'calculated' || line.breakdown === null) throw new DomainError('HR_NO_PAYSLIP', 422, 'Dòng này chưa có phiếu lương (chưa tính được hoặc là dòng điều chỉnh)');
    const run = await ctx.trx.selectFrom('ludy_hr.payroll_run').select(['id', 'legal_entity_id', 'month', 'status', 'currency', 'localization_pack']).where('org_id', '=', ctx.orgId).where('id', '=', line.run_id).executeTakeFirstOrThrow();
    const employee = await ctx.trx.selectFrom('ludy_hr.payroll_employee').select('display_name').where('org_id', '=', ctx.orgId).where('id', '=', line.employee_id).executeTakeFirstOrThrow();
    const figures = figuresOfLine(line as StoredLine);
    if (!figures) throw new DomainError('HR_NO_PAYSLIP', 422, 'Dòng này chưa có phiếu lương');
    return {
      lineId: line.id,
      runId: run.id,
      month: run.month,
      status: run.status,
      currency: run.currency,
      localizationPack: run.localization_pack,
      employerName: await employerName(ctx, run.legal_entity_id),
      employeeName: employee.display_name,
      figures,
      breakdown: line.breakdown as Record<string, unknown>,
      inputs: (line.inputs ?? {}) as Record<string, unknown>,
    };
  },
});

export const runThirteenthMonthPreview = defineQuery({
  name: 'hr.payroll.run.thirteenth_month_preview',
  input: zHrRunThirteenthMonthPreview,
  access: MANAGERS,
  sensitive: true,
  target: runTarget,
  handler: async (ctx, input): Promise<HrThirteenthMonthPreviewResult> => {
    const run = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'currency'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!run) throw runNotFound();
    if (run.status !== 'draft') throw notDraft();
    const runMinorUnits = payrollCurrencyMinorUnits(run.currency);
    const defaultYear = run.month.endsWith('-01') ? Math.max(2020, Number(run.month.slice(0, 4)) - 1) : Number(run.month.slice(0, 4));
    const year = input.year ?? defaultYear;
    const minDaysForMonth = input.minDaysForMonth;
    const rulesUsed = [...calculateThirteenthMonthSalary({ baseWage: '0', workedMonths: 0, minorUnits: runMinorUnits }).rulesUsed];
    const lines = await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select(['id', 'employee_id', 'employment_id', 'inputs'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', run.id)
      .where('kind', '=', 'pay')
      .orderBy('id')
      .execute();
    if (lines.length === 0) {
      return { runId: run.id, currency: run.currency, year, minDaysForMonth, rows: [], totalAmount: '0', rulesUsed };
    }
    const people = new Map((await peopleOf(ctx, run.legal_entity_id, run.month)).map((p) => [p.employeeId, p]));
    const employeeIds = [...new Set(lines.map((l) => l.employee_id))];
    const employees = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'display_name', 'ended_on', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', employeeIds)
      .execute();
    const employeeMap = new Map(employees.map((e) => [e.id, e]));
    const employments = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(['id', 'employee_id', 'effective_from', 'base_wage'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', employeeIds)
      .orderBy('effective_from', 'asc')
      .execute();
    const firstTermByEmployee = new Map<string, string>();
    for (const term of employments) {
      if (!firstTermByEmployee.has(term.employee_id)) firstTermByEmployee.set(term.employee_id, iso(term.effective_from));
    }
    const overrides = new Map((input.rows ?? []).map((r) => [r.lineId, r.workedMonths]));
    const rows: HrThirteenthMonthPreviewRow[] = [];
    for (const line of lines) {
      const emp = employeeMap.get(line.employee_id);
      const person = people.get(line.employee_id);
      const hireDate = firstTermByEmployee.get(line.employee_id);
      if (!emp || emp.erased_at !== null || !person || !hireDate) continue;
      const endedOn = emp.ended_on === null ? null : iso(emp.ended_on);
      const override = overrides.get(line.id);
      const calc =
        override !== undefined
          ? calculateThirteenthMonthSalary({
              baseWage: person.terms.baseWage,
              workedMonths: override,
              minorUnits: runMinorUnits,
            })
          : calculateThirteenthMonthSalary({
              baseWage: person.terms.baseWage,
              year,
              hireDate,
              endDate: endedOn,
              minDaysForMonth,
              minorUnits: runMinorUnits,
            });
      const existingBonus =
        runMinorUnits > 0
          ? formatPayrollAmount(money(parseInputs(line.inputs).bonus), runMinorUnits)
          : toMoney(money(parseInputs(line.inputs).bonus));
      rows.push({
        lineId: line.id,
        employeeId: line.employee_id,
        employeeName: emp.display_name,
        baseWage: calc.baseWage,
        hireDate,
        endedOn,
        workedMonths: calc.workedMonths,
        amount: calc.amount,
        existingBonus,
      });
    }
    const rawTotal = sum(rows.map((r) => r.amount));
    const totalAmount = runMinorUnits > 0 ? formatPayrollAmount(rawTotal, runMinorUnits) : toMoney(rawTotal);
    return { runId: run.id, currency: run.currency, year, minDaysForMonth, rows, totalAmount, rulesUsed };
  },
});

// Lightweight non-sensitive access gate for the payroll coworker: checks session, per-org HR app enablement and owner/admin role without reading payroll tables or writing a sensitive-read audit row.
export const coworkerAccess = defineQuery({
  name: 'hr.payroll.coworker.access',
  input: zHrCoworkerAccess,
  access: MANAGERS,
  handler: async (ctx): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    return { ok: true };
  },
});

export const hrPayrollCommands = [runOpen, runRecalculate, lineInputsSet, runImportTimekeeping, runApplyThirteenthMonth, runSyncLeave, runSyncOvertime, runSyncStage6b, runSyncStage8c, lineAdjust, runApprove];
export const hrPayrollQueries = [runList, runSheet, linePayslip, runThirteenthMonthPreview, coworkerAccess];
