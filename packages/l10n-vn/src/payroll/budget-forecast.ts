// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39D S39D-1 (#11135, docs/plan/payroll.md section 41):
// Pure decimal.js Vietnam payroll budget, statutory employer burden (21.5% BHXH/BHYT/BHTN
// capped at 20x reference level & 20x regional minimum wage + 2% KPCD), 3/6/12-month
// cash-outflow projection (with 13th-month Tet accrual & cliff month), "+1 hire" what-if
// simulator, budget variance, and payroll-to-revenue ratio calculator.
import { money, type Money } from '../money.ts';
import { PayrollRefusedError, type RuleRef } from './calculator.ts';
import {
  REGIONS,
  ruleInForce,
  type InsuranceFund,
  type InsuranceWageBase,
  type PayrollRule,
  type Region,
  type RuleKind,
  type RuleRow,
  type WageBound,
} from './rule-types.ts';
import { INSURANCE_FUNDS, PAYROLL_RULES } from './rules/index.ts';

type Decimal = ReturnType<typeof money>;

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PERCENT_SCALE = money('100');
const MONTHS_PER_YEAR = money('12');
const NEAR_CAP_THRESHOLD_PCT = money('90');
const ZERO = money('0');

export const BUDGET_HORIZON_MONTHS = [3, 6, 12] as const;
export type BudgetHorizonMonths = (typeof BUDGET_HORIZON_MONTHS)[number];

export type BudgetVarianceStatus = 'within_budget' | 'near_cap' | 'over_budget' | 'no_budget';

export interface EmployerStatutoryBurdenInput {
  /** Pay month YYYY-MM; rules in force on `${month}-01` apply. */
  month: string;
  /** Monthly gross wage in VND (decimal string >= 0). */
  monthlyGrossVnd: Money;
  /** Regional minimum wage zone ('I'..'IV', defaults to 'I'). */
  region?: Region;
  /** Compulsory insurance applies (defaults to true; false for uninsured probation/short contracts). */
  insured?: boolean;
  /** Foreign worker status: exempt from BHTN under foreign_insurance rule (defaults to false). */
  isForeign?: boolean;
  /** Include 2% employer trade union fee KPCD (defaults to true). */
  includeUnionFee?: boolean;
}

export interface EmployerStatutoryBurden {
  month: string;
  region: Region;
  insured: boolean;
  isForeign: boolean;
  includeUnionFee: boolean;
  monthlyGrossVnd: Money;
  socialInsuranceBaseVnd: Money;
  unemploymentInsuranceBaseVnd: Money;
  bhxhEmployerVnd: Money;
  bhytEmployerVnd: Money;
  bhtnEmployerVnd: Money;
  employerInsuranceTotalVnd: Money;
  unionFeeEmployerVnd: Money;
  employerBurdenTotalVnd: Money;
  employerTotalCostVnd: Money;
  effectiveBurdenRatePct: string;
  rulesUsed: RuleRef[];
  hasCommentaryRules: boolean;
}

export interface ScheduledRaiseEvent {
  /** ISO date YYYY-MM-DD when the new monthly gross takes effect. */
  effectiveOn: string;
  /** New full monthly gross wage in VND (decimal string >= 0). */
  newMonthlyGrossVnd: Money;
}

export interface BudgetForecastActiveEmployee {
  id: string;
  monthlyGrossVnd: Money;
  region?: Region;
  insured?: boolean;
  isForeign?: boolean;
  /** Optional probation end date YYYY-MM-DD while still on probation wage. */
  probationEndOn?: string | null;
  /** Optional probation monthly gross in VND prior to probationEndOn. */
  probationMonthlyGrossVnd?: Money | null;
  /** Whether compulsory insurance applies during probation (defaults to false). */
  probationInsured?: boolean;
  /** Scheduled salary raises (contract addenda, post-probation steps). */
  scheduledRaises?: readonly ScheduledRaiseEvent[];
  /** Scheduled last working day YYYY-MM-DD; stops cost after that month (prorated in final month). */
  endedOn?: string | null;
}

export interface BudgetForecastCommittedOffer {
  id: string;
  /** Accepted offer start date YYYY-MM-DD. */
  startOn: string;
  /** Full post-probation monthly gross wage in VND. */
  monthlyGrossVnd: Money;
  region?: Region;
  /** Probation length in whole months (0..6, defaults to 0). */
  probationMonths?: number;
  /** Probation wage percent of full gross (VN Labor Code Art. 26: >= 85%, defaults to '85'). */
  probationWagePct?: string;
  /** Whether compulsory insurance applies during probation (defaults to false). */
  probationInsured?: boolean;
  /** Whether compulsory insurance applies after probation (defaults to true). */
  insured?: boolean;
  isForeign?: boolean;
}

export interface BudgetForecastPlannedHire {
  id: string;
  headcount: number;
  /** YYYY-MM when hiring starts; null means active from projection startMonth. */
  plannedStartMonth?: string | null;
  monthlyGrossVnd: Money;
  region?: Region;
  insured?: boolean;
  isForeign?: boolean;
}

export interface ProjectPayrollCashOutflowInput {
  startMonth: string;
  horizonMonths: BudgetHorizonMonths;
  activeEmployees: readonly BudgetForecastActiveEmployee[];
  committedOffers?: readonly BudgetForecastCommittedOffer[];
  plannedHires?: readonly BudgetForecastPlannedHire[];
  /** Accrue 1/12 of monthly gross per active/committed person each month for 13th-month Tet bonus (defaults to true). */
  includeTetAccrual?: boolean;
  /** Month YYYY-MM when the lump-sum Tet 13th-month payout cliff hits cash outflow (null = no cliff inside horizon). */
  tetPayoutMonth?: string | null;
  /** Months of gross paid at Tet cliff (defaults to '1'). */
  tetBonusMonths?: string;
  /** Include 2% employer KPCD union fee (defaults to true). */
  includeUnionFee?: boolean;
  /** Optional per-month budget cap map keyed by YYYY-MM. */
  monthlyBudgetCapByMonth?: Readonly<Record<string, Money>>;
  /** Optional fallback monthly budget cap when a month is not in monthlyBudgetCapByMonth. */
  defaultMonthlyBudgetCapVnd?: Money | null;
}

export interface PayrollCashOutflowMonth {
  month: string;
  activeHeadcount: number;
  committedOfferHeadcount: number;
  plannedHireHeadcount: number;
  totalHeadcount: number;
  activeGrossVnd: Money;
  activeEmployerBurdenVnd: Money;
  committedOfferGrossVnd: Money;
  committedOfferEmployerBurdenVnd: Money;
  plannedHireGrossVnd: Money;
  plannedHireEmployerBurdenVnd: Money;
  totalGrossVnd: Money;
  totalEmployerBurdenVnd: Money;
  tetAccrualVnd: Money;
  tetPayoutCliffVnd: Money;
  totalCashOutflowVnd: Money;
  totalAccruedCostVnd: Money;
  budgetCapVnd: Money | null;
  budgetVarianceVnd: Money | null;
  isTetPayoutMonth: boolean;
}

export interface PayrollCashOutflowTotals {
  totalGrossVnd: Money;
  totalEmployerBurdenVnd: Money;
  totalTetAccrualVnd: Money;
  totalTetPayoutCliffVnd: Money;
  totalCashOutflowVnd: Money;
  totalAccruedCostVnd: Money;
  peakMonth: string;
  peakCashOutflowVnd: Money;
}

export interface PayrollCashOutflowProjection {
  startMonth: string;
  horizonMonths: BudgetHorizonMonths;
  months: PayrollCashOutflowMonth[];
  totals: PayrollCashOutflowTotals;
  hasCommentaryRules: boolean;
}

export interface SimulateHireImpactInput {
  month: string;
  monthlyGrossVnd: Money;
  count?: number;
  region?: Region;
  insured?: boolean;
  isForeign?: boolean;
  includeUnionFee?: boolean;
  includeTetAccrual?: boolean;
  currentMonthlyPayrollCostVnd?: Money;
  monthlyBudgetCapVnd?: Money | null;
  currentMonthlyOtherBurnVnd?: Money;
  cashReserveVnd?: Money | null;
}

export interface HireImpactSimulation {
  count: number;
  perHireMonthlyGrossVnd: Money;
  perHireEmployerBurdenVnd: Money;
  perHireTetAccrualVnd: Money;
  perHireMonthlyCashCostVnd: Money;
  perHireMonthlyAccruedCostVnd: Money;
  incrementalMonthlyCashCostVnd: Money;
  incrementalMonthlyAccruedCostVnd: Money;
  incrementalAnnualCashCostVnd: Money;
  projectedMonthlyPayrollCostVnd: Money;
  monthlyBudgetCapVnd: Money | null;
  budgetVarianceBeforeVnd: Money | null;
  budgetVarianceAfterVnd: Money | null;
  exceedsBudget: boolean;
  runwayMonthsBefore: string | null;
  runwayMonthsAfter: string | null;
  runwayDeltaMonths: string | null;
  burdenBreakdown: EmployerStatutoryBurden;
}

export interface BudgetVarianceInput {
  budgetCapVnd: Money;
  actualPayrollVnd: Money;
  committedOffersVnd?: Money;
  plannedHiresVnd?: Money;
}

export interface BudgetVarianceResult {
  budgetCapVnd: Money;
  actualPayrollVnd: Money;
  committedOffersVnd: Money;
  plannedHiresVnd: Money;
  actualPlusCommittedVnd: Money;
  totalForecastVnd: Money;
  varianceVsActualVnd: Money;
  varianceVsCommittedVnd: Money;
  varianceVsForecastVnd: Money;
  utilizationActualPct: string | null;
  utilizationCommittedPct: string | null;
  utilizationForecastPct: string | null;
  status: BudgetVarianceStatus;
}

export interface PayrollRevenueRatioInput {
  payrollCostVnd: Money;
  revenueVnd: Money;
  targetPayrollPctOfRevenue?: string | null;
}

export interface PayrollRevenueRatioResult {
  payrollCostVnd: Money;
  revenueVnd: Money;
  payrollPctOfRevenue: string | null;
  targetPayrollPctOfRevenue: string | null;
  variancePctPoints: string | null;
  exceedsTarget: boolean;
}

function invalid(what: string): PayrollRefusedError {
  return new PayrollRefusedError('invalid_input', `invalid payroll budget input: ${what}`);
}

function parseNonNegative(name: string, value: string | undefined, required = false): Decimal {
  if (required && (value === undefined || value.trim() === '')) {
    throw invalid(`${name} is required`);
  }
  if (value === undefined || value.trim() === '') return ZERO;
  let parsed: Decimal;
  try {
    parsed = money(value);
  } catch {
    throw invalid(`${name} is not a decimal amount`);
  }
  if (parsed.isNegative()) throw invalid(`${name} must not be negative`);
  return parsed;
}

function dong(value: Decimal): Money {
  return value.toDecimalPlaces(0).toFixed(0);
}

function pct2(value: Decimal): string {
  return value.toDecimalPlaces(2).toFixed(2);
}

function validateMonth(name: string, value: string): void {
  if (!MONTH_RE.test(value)) {
    throw invalid(`${name} must be YYYY-MM`);
  }
}

function validateIsoDate(name: string, value: string): { year: number; month: number; day: number; monthKey: string } {
  if (!ISO_DATE_RE.test(value)) {
    throw invalid(`${name} must be YYYY-MM-DD`);
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw invalid(`${name} is not a valid calendar date`);
  }
  return { year, month, day, monthKey: value.slice(0, 7) };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function addMonthsToYm(ym: string, offset: number): string {
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(5, 7));
  const totalMonths = year * 12 + (month - 1) + offset;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

function monthDiff(fromYm: string, toYm: string): number {
  const y1 = Number(fromYm.slice(0, 4));
  const m1 = Number(fromYm.slice(5, 7));
  const y2 = Number(toYm.slice(0, 4));
  const m2 = Number(toYm.slice(5, 7));
  return (y2 - y1) * 12 + (m2 - m1);
}

function percentOfDong(base: Decimal, percent: string): Decimal {
  return base.times(money(percent)).div(PERCENT_SCALE).toDecimalPlaces(0);
}

function createRuleBook(rules: readonly PayrollRule[], month: string) {
  const onDate = `${month}-01`;
  const used = new Map<string, RuleRef>();
  return {
    get<K extends RuleKind>(kind: K, key: string): RuleRow<K>['value'] {
      const row = ruleInForce(rules, kind, key, onDate);
      if (row === undefined) {
        throw new PayrollRefusedError('no_rule_in_force', `no ${kind} rule for ${key} in force in ${month}`);
      }
      used.set(row.id, {
        id: row.id,
        kind: row.kind,
        key: row.key,
        effectiveFrom: row.effectiveFrom,
        status: row.status,
      });
      return row.value;
    },
    used: (): RuleRef[] =>
      [...used.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
}

/**
 * Computes Vietnam statutory employer payroll burden for one monthly gross wage in a given month:
 * - Employer BHXH (14% retirement/death + 3% sickness/maternity + 0.5% work accident = 17.5%)
 * - Employer BHYT (3%)
 * - Employer BHTN (1%, exempt for foreign workers)
 * - Employer Trade Union fee KPCD (2%, optional)
 * Every floor, cap (20x reference level for BHXH/BHYT/KPCD, 20x regional minimum wage for BHTN),
 * and fund rate is loaded from PAYROLL_RULES in force on `${month}-01`.
 */
export function calculateEmployerStatutoryBurden(
  input: EmployerStatutoryBurdenInput,
  rules: readonly PayrollRule[] = PAYROLL_RULES,
): EmployerStatutoryBurden {
  validateMonth('month', input.month);
  const region: Region = input.region ?? 'I';
  if (!REGIONS.includes(region)) throw invalid(`unknown region ${String(region)}`);
  const insured = input.insured ?? true;
  const isForeign = input.isForeign ?? false;
  const includeUnionFee = input.includeUnionFee ?? true;
  const gross = parseNonNegative('monthlyGrossVnd', input.monthlyGrossVnd, true).toDecimalPlaces(0);

  if (!insured || gross.isZero()) {
    return {
      month: input.month,
      region,
      insured,
      isForeign,
      includeUnionFee,
      monthlyGrossVnd: dong(gross),
      socialInsuranceBaseVnd: '0',
      unemploymentInsuranceBaseVnd: '0',
      bhxhEmployerVnd: '0',
      bhytEmployerVnd: '0',
      bhtnEmployerVnd: '0',
      employerInsuranceTotalVnd: '0',
      unionFeeEmployerVnd: '0',
      employerBurdenTotalVnd: '0',
      employerTotalCostVnd: dong(gross),
      effectiveBurdenRatePct: '0.00',
      rulesUsed: [],
      hasCommentaryRules: false,
    };
  }

  const book = createRuleBook(rules, input.month);
  const boundAmount = (bound: WageBound): Decimal =>
    bound.basis === 'reference_level'
      ? money(book.get('reference_level', 'default').amount).times(money(bound.multiple))
      : money(book.get('minimum_wage', region).monthly).times(money(bound.multiple));

  const wageByBase = new Map<InsuranceWageBase, Decimal>();
  const wageFor = (base: InsuranceWageBase): Decimal => {
    const cached = wageByBase.get(base);
    if (cached !== undefined) return cached;
    const rule = book.get('insurance_wage_bounds', base);
    const floor = boundAmount(rule.floor);
    const cap = boundAmount(rule.cap);
    const clamped = gross.lessThan(floor) ? floor : gross.greaterThan(cap) ? cap : gross;
    wageByBase.set(base, clamped);
    return clamped;
  };

  const exemptFunds = isForeign
    ? new Set<InsuranceFund>(book.get('foreign_insurance', 'default').exemptFunds)
    : new Set<InsuranceFund>();

  let bhxh = ZERO;
  let bhyt = ZERO;
  let bhtn = ZERO;

  for (const fund of INSURANCE_FUNDS) {
    if (exemptFunds.has(fund)) continue;
    const rate = book.get('insurance_rate', fund);
    const wage = wageFor(rate.wageBase);
    const employer = percentOfDong(wage, rate.employerPercent);
    if (fund === 'health') {
      bhyt = bhyt.plus(employer);
    } else if (fund === 'unemployment') {
      bhtn = bhtn.plus(employer);
    } else {
      bhxh = bhxh.plus(employer);
    }
  }

  const socialBase = wageFor('social');
  const unemploymentBase = exemptFunds.has('unemployment') ? ZERO : wageFor('unemployment');

  let unionFee = ZERO;
  if (includeUnionFee) {
    const unionRule = book.get('union_fee', 'employer');
    unionFee = percentOfDong(wageFor(unionRule.wageBase), unionRule.employerPercent);
  }

  const employerInsuranceTotal = bhxh.plus(bhyt).plus(bhtn);
  const employerBurdenTotal = employerInsuranceTotal.plus(unionFee);
  const employerTotalCost = gross.plus(employerBurdenTotal);
  const effectiveBurdenRatePct = pct2(employerBurdenTotal.times(PERCENT_SCALE).div(gross));
  const rulesUsed = book.used();

  return {
    month: input.month,
    region,
    insured,
    isForeign,
    includeUnionFee,
    monthlyGrossVnd: dong(gross),
    socialInsuranceBaseVnd: dong(socialBase),
    unemploymentInsuranceBaseVnd: dong(unemploymentBase),
    bhxhEmployerVnd: dong(bhxh),
    bhytEmployerVnd: dong(bhyt),
    bhtnEmployerVnd: dong(bhtn),
    employerInsuranceTotalVnd: dong(employerInsuranceTotal),
    unionFeeEmployerVnd: dong(unionFee),
    employerBurdenTotalVnd: dong(employerBurdenTotal),
    employerTotalCostVnd: dong(employerTotalCost),
    effectiveBurdenRatePct,
    rulesUsed,
    hasCommentaryRules: rulesUsed.some((r) => r.status === 'commentary'),
  };
}

/**
 * Projects monthly payroll cash outflow and accrued cost across a 3, 6, or 12-month horizon.
 * Incorporates active run-rate, scheduled raises, probation transitions, scheduled offboarding,
 * accepted offers, planned headcount hires, optional 1/12 Tet accrual, and Tet payout cliff month.
 */
export function projectPayrollCashOutflow(
  input: ProjectPayrollCashOutflowInput,
  rules: readonly PayrollRule[] = PAYROLL_RULES,
): PayrollCashOutflowProjection {
  validateMonth('startMonth', input.startMonth);
  if (!BUDGET_HORIZON_MONTHS.includes(input.horizonMonths)) {
    throw invalid('horizonMonths must be 3, 6, or 12');
  }
  const includeTetAccrual = input.includeTetAccrual ?? true;
  const includeUnionFee = input.includeUnionFee ?? true;
  const tetPayoutMonth = input.tetPayoutMonth ?? null;
  if (tetPayoutMonth !== null) validateMonth('tetPayoutMonth', tetPayoutMonth);
  const tetBonusMonths = parseNonNegative('tetBonusMonths', input.tetBonusMonths ?? '1');
  const defaultCap =
    input.defaultMonthlyBudgetCapVnd !== undefined && input.defaultMonthlyBudgetCapVnd !== null
      ? parseNonNegative('defaultMonthlyBudgetCapVnd', input.defaultMonthlyBudgetCapVnd).toDecimalPlaces(0)
      : null;

  // Validate per-month overrides upfront.
  const capByMonth = new Map<string, Decimal>();
  if (input.monthlyBudgetCapByMonth) {
    for (const [ym, cap] of Object.entries(input.monthlyBudgetCapByMonth)) {
      validateMonth(`monthlyBudgetCapByMonth[${ym}]`, ym);
      capByMonth.set(ym, parseNonNegative(`monthlyBudgetCapByMonth[${ym}]`, cap).toDecimalPlaces(0));
    }
  }

  // Pre-parse employees, offers, and planned hires.
  const employees = input.activeEmployees.map((emp) => {
    const baseGross = parseNonNegative(`activeEmployees[${emp.id}].monthlyGrossVnd`, emp.monthlyGrossVnd, true).toDecimalPlaces(0);
    const probationGross =
      emp.probationMonthlyGrossVnd !== undefined && emp.probationMonthlyGrossVnd !== null
        ? parseNonNegative(`activeEmployees[${emp.id}].probationMonthlyGrossVnd`, emp.probationMonthlyGrossVnd).toDecimalPlaces(0)
        : null;
    const probationEnd = emp.probationEndOn ? validateIsoDate(`activeEmployees[${emp.id}].probationEndOn`, emp.probationEndOn) : null;
    const ended = emp.endedOn ? validateIsoDate(`activeEmployees[${emp.id}].endedOn`, emp.endedOn) : null;
    const raises = (emp.scheduledRaises ?? [])
      .map((r, idx) => ({
        effective: validateIsoDate(`activeEmployees[${emp.id}].scheduledRaises[${idx}].effectiveOn`, r.effectiveOn),
        newGross: parseNonNegative(`activeEmployees[${emp.id}].scheduledRaises[${idx}].newMonthlyGrossVnd`, r.newMonthlyGrossVnd, true).toDecimalPlaces(0),
      }))
      .sort((a, b) => (a.effective.monthKey < b.effective.monthKey ? -1 : a.effective.monthKey > b.effective.monthKey ? 1 : a.effective.day - b.effective.day));
    return {
      id: emp.id,
      baseGross,
      region: emp.region ?? ('I' as Region),
      insured: emp.insured ?? true,
      isForeign: emp.isForeign ?? false,
      probationGross,
      probationEnd,
      probationInsured: emp.probationInsured ?? false,
      ended,
      raises,
    };
  });

  const offers = (input.committedOffers ?? []).map((offer) => {
    const start = validateIsoDate(`committedOffers[${offer.id}].startOn`, offer.startOn);
    const fullGross = parseNonNegative(`committedOffers[${offer.id}].monthlyGrossVnd`, offer.monthlyGrossVnd, true).toDecimalPlaces(0);
    const probationMonths = offer.probationMonths ?? 0;
    if (!Number.isInteger(probationMonths) || probationMonths < 0 || probationMonths > 12) {
      throw invalid(`committedOffers[${offer.id}].probationMonths must be an integer between 0 and 12`);
    }
    const probationWagePct = parseNonNegative(`committedOffers[${offer.id}].probationWagePct`, offer.probationWagePct ?? '85');
    if (probationWagePct.greaterThan(PERCENT_SCALE)) {
      throw invalid(`committedOffers[${offer.id}].probationWagePct must not exceed 100`);
    }
    return {
      id: offer.id,
      start,
      fullGross,
      region: offer.region ?? ('I' as Region),
      probationMonths,
      probationWagePct,
      probationInsured: offer.probationInsured ?? false,
      insured: offer.insured ?? true,
      isForeign: offer.isForeign ?? false,
    };
  });

  const plannedHires = (input.plannedHires ?? []).map((hire) => {
    if (!Number.isInteger(hire.headcount) || hire.headcount < 0 || hire.headcount > 10000) {
      throw invalid(`plannedHires[${hire.id}].headcount must be an integer between 0 and 10000`);
    }
    if (hire.plannedStartMonth !== undefined && hire.plannedStartMonth !== null) {
      validateMonth(`plannedHires[${hire.id}].plannedStartMonth`, hire.plannedStartMonth);
    }
    return {
      id: hire.id,
      headcount: hire.headcount,
      startMonth: hire.plannedStartMonth ?? input.startMonth,
      gross: parseNonNegative(`plannedHires[${hire.id}].monthlyGrossVnd`, hire.monthlyGrossVnd, true).toDecimalPlaces(0),
      region: hire.region ?? ('I' as Region),
      insured: hire.insured ?? true,
      isForeign: hire.isForeign ?? false,
    };
  });

  const months: PayrollCashOutflowMonth[] = [];
  let sumGross = ZERO;
  let sumBurden = ZERO;
  let sumTetAccrual = ZERO;
  let sumTetCliff = ZERO;
  let sumCashOutflow = ZERO;
  let sumAccruedCost = ZERO;
  let peakMonth = input.startMonth;
  let peakCashOutflow = money('-1');
  let hasCommentaryRules = false;

  for (let i = 0; i < input.horizonMonths; i += 1) {
    const ym = addMonthsToYm(input.startMonth, i);
    const ymYear = Number(ym.slice(0, 4));
    const ymMonth = Number(ym.slice(5, 7));
    const ymDays = daysInMonth(ymYear, ymMonth);

    let activeHeadcount = 0;
    let activeGross = ZERO;
    let activeBurden = ZERO;
    let tetEligibleGross = ZERO;

    for (const emp of employees) {
      if (emp.ended && ym > emp.ended.monthKey) continue;
      activeHeadcount += 1;

      let effectiveFullGross = emp.baseGross;
      for (const r of emp.raises) {
        if (r.effective.monthKey <= ym) {
          effectiveFullGross = r.newGross;
        }
      }

      const inProbation =
        emp.probationEnd !== null && emp.probationGross !== null && ym < emp.probationEnd.monthKey;
      let monthlyGross = inProbation ? emp.probationGross! : effectiveFullGross;
      const empInsured = inProbation ? emp.probationInsured : emp.insured;

      // Prorate final offboarding month if ending mid-month.
      if (emp.ended && ym === emp.ended.monthKey && emp.ended.day < ymDays) {
        monthlyGross = monthlyGross.times(emp.ended.day).div(ymDays).toDecimalPlaces(0);
      }

      const burden = calculateEmployerStatutoryBurden(
        {
          month: ym,
          monthlyGrossVnd: dong(monthlyGross),
          region: emp.region,
          insured: empInsured,
          isForeign: emp.isForeign,
          includeUnionFee,
        },
        rules,
      );
      if (burden.hasCommentaryRules) hasCommentaryRules = true;

      activeGross = activeGross.plus(monthlyGross);
      activeBurden = activeBurden.plus(money(burden.employerBurdenTotalVnd));
      tetEligibleGross = tetEligibleGross.plus(monthlyGross);
    }

    let committedOfferHeadcount = 0;
    let committedOfferGross = ZERO;
    let committedOfferBurden = ZERO;

    for (const offer of offers) {
      if (ym < offer.start.monthKey) continue;
      committedOfferHeadcount += 1;

      const elapsedMonths = monthDiff(offer.start.monthKey, ym);
      const inProbation = offer.probationMonths > 0 && elapsedMonths < offer.probationMonths;
      let monthlyGross = inProbation
        ? offer.fullGross.times(offer.probationWagePct).div(PERCENT_SCALE).toDecimalPlaces(0)
        : offer.fullGross;
      const offerInsured = inProbation ? offer.probationInsured : offer.insured;

      // Prorate first month if joining mid-month.
      if (ym === offer.start.monthKey && offer.start.day > 1) {
        const activeDays = ymDays - offer.start.day + 1;
        monthlyGross = monthlyGross.times(activeDays).div(ymDays).toDecimalPlaces(0);
      }

      const burden = calculateEmployerStatutoryBurden(
        {
          month: ym,
          monthlyGrossVnd: dong(monthlyGross),
          region: offer.region,
          insured: offerInsured,
          isForeign: offer.isForeign,
          includeUnionFee,
        },
        rules,
      );
      if (burden.hasCommentaryRules) hasCommentaryRules = true;

      committedOfferGross = committedOfferGross.plus(monthlyGross);
      committedOfferBurden = committedOfferBurden.plus(money(burden.employerBurdenTotalVnd));
      tetEligibleGross = tetEligibleGross.plus(monthlyGross);
    }

    let plannedHireHeadcount = 0;
    let plannedHireGross = ZERO;
    let plannedHireBurden = ZERO;

    for (const hire of plannedHires) {
      if (hire.headcount === 0 || ym < hire.startMonth) continue;
      plannedHireHeadcount += hire.headcount;
      const perHireBurden = calculateEmployerStatutoryBurden(
        {
          month: ym,
          monthlyGrossVnd: dong(hire.gross),
          region: hire.region,
          insured: hire.insured,
          isForeign: hire.isForeign,
          includeUnionFee,
        },
        rules,
      );
      if (perHireBurden.hasCommentaryRules) hasCommentaryRules = true;

      const lineGross = hire.gross.times(hire.headcount);
      const lineBurden = money(perHireBurden.employerBurdenTotalVnd).times(hire.headcount);
      plannedHireGross = plannedHireGross.plus(lineGross);
      plannedHireBurden = plannedHireBurden.plus(lineBurden);
    }

    const totalGross = activeGross.plus(committedOfferGross).plus(plannedHireGross);
    const totalBurden = activeBurden.plus(committedOfferBurden).plus(plannedHireBurden);
    const tetAccrual = includeTetAccrual
      ? tetEligibleGross.times(tetBonusMonths).div(MONTHS_PER_YEAR).toDecimalPlaces(0)
      : ZERO;
    const isTetPayoutMonth = tetPayoutMonth !== null && ym === tetPayoutMonth;
    const tetPayoutCliff = isTetPayoutMonth
      ? tetEligibleGross.times(tetBonusMonths).toDecimalPlaces(0)
      : ZERO;

    const totalCashOutflow = totalGross.plus(totalBurden).plus(tetPayoutCliff);
    const totalAccruedCost = totalGross.plus(totalBurden).plus(tetAccrual);
    const cap = capByMonth.get(ym) ?? defaultCap;
    const budgetVariance = cap !== null ? cap.minus(totalCashOutflow) : null;

    if (totalCashOutflow.greaterThan(peakCashOutflow)) {
      peakCashOutflow = totalCashOutflow;
      peakMonth = ym;
    }

    sumGross = sumGross.plus(totalGross);
    sumBurden = sumBurden.plus(totalBurden);
    sumTetAccrual = sumTetAccrual.plus(tetAccrual);
    sumTetCliff = sumTetCliff.plus(tetPayoutCliff);
    sumCashOutflow = sumCashOutflow.plus(totalCashOutflow);
    sumAccruedCost = sumAccruedCost.plus(totalAccruedCost);

    months.push({
      month: ym,
      activeHeadcount,
      committedOfferHeadcount,
      plannedHireHeadcount,
      totalHeadcount: activeHeadcount + committedOfferHeadcount + plannedHireHeadcount,
      activeGrossVnd: dong(activeGross),
      activeEmployerBurdenVnd: dong(activeBurden),
      committedOfferGrossVnd: dong(committedOfferGross),
      committedOfferEmployerBurdenVnd: dong(committedOfferBurden),
      plannedHireGrossVnd: dong(plannedHireGross),
      plannedHireEmployerBurdenVnd: dong(plannedHireBurden),
      totalGrossVnd: dong(totalGross),
      totalEmployerBurdenVnd: dong(totalBurden),
      tetAccrualVnd: dong(tetAccrual),
      tetPayoutCliffVnd: dong(tetPayoutCliff),
      totalCashOutflowVnd: dong(totalCashOutflow),
      totalAccruedCostVnd: dong(totalAccruedCost),
      budgetCapVnd: cap !== null ? dong(cap) : null,
      budgetVarianceVnd: budgetVariance !== null ? dong(budgetVariance) : null,
      isTetPayoutMonth,
    });
  }

  return {
    startMonth: input.startMonth,
    horizonMonths: input.horizonMonths,
    months,
    totals: {
      totalGrossVnd: dong(sumGross),
      totalEmployerBurdenVnd: dong(sumBurden),
      totalTetAccrualVnd: dong(sumTetAccrual),
      totalTetPayoutCliffVnd: dong(sumTetCliff),
      totalCashOutflowVnd: dong(sumCashOutflow),
      totalAccruedCostVnd: dong(sumAccruedCost),
      peakMonth,
      peakCashOutflowVnd: dong(peakCashOutflow.isNegative() ? ZERO : peakCashOutflow),
    },
    hasCommentaryRules,
  };
}

/**
 * Instant "+1 Hire" (or "+N Hires") employer cost, monthly budget variance, annual cost,
 * and cash-runway impact simulator.
 */
export function simulateHireImpact(
  input: SimulateHireImpactInput,
  rules: readonly PayrollRule[] = PAYROLL_RULES,
): HireImpactSimulation {
  const count = input.count ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 1000) {
    throw invalid('count must be an integer between 1 and 1000');
  }
  const includeTetAccrual = input.includeTetAccrual ?? true;
  const burden = calculateEmployerStatutoryBurden(
    {
      month: input.month,
      monthlyGrossVnd: input.monthlyGrossVnd,
      region: input.region,
      insured: input.insured,
      isForeign: input.isForeign,
      includeUnionFee: input.includeUnionFee,
    },
    rules,
  );

  const perHireGross = money(burden.monthlyGrossVnd);
  const perHireBurden = money(burden.employerBurdenTotalVnd);
  const perHireTetAccrual = includeTetAccrual
    ? perHireGross.div(MONTHS_PER_YEAR).toDecimalPlaces(0)
    : ZERO;
  const perHireCashCost = perHireGross.plus(perHireBurden);
  const perHireAccruedCost = perHireCashCost.plus(perHireTetAccrual);

  const incrementalMonthlyCash = perHireCashCost.times(count);
  const incrementalMonthlyAccrued = perHireAccruedCost.times(count);
  const incrementalAnnualCash = incrementalMonthlyCash
    .times(MONTHS_PER_YEAR)
    .plus(includeTetAccrual ? perHireGross.times(count) : ZERO);

  const currentPayroll = parseNonNegative('currentMonthlyPayrollCostVnd', input.currentMonthlyPayrollCostVnd).toDecimalPlaces(0);
  const projectedPayroll = currentPayroll.plus(incrementalMonthlyCash);

  const budgetCap =
    input.monthlyBudgetCapVnd !== undefined && input.monthlyBudgetCapVnd !== null
      ? parseNonNegative('monthlyBudgetCapVnd', input.monthlyBudgetCapVnd).toDecimalPlaces(0)
      : null;
  const budgetVarianceBefore = budgetCap !== null ? budgetCap.minus(currentPayroll) : null;
  const budgetVarianceAfter = budgetCap !== null ? budgetCap.minus(projectedPayroll) : null;
  const exceedsBudget = budgetVarianceAfter !== null && budgetVarianceAfter.isNegative();

  const otherBurn = parseNonNegative('currentMonthlyOtherBurnVnd', input.currentMonthlyOtherBurnVnd).toDecimalPlaces(0);
  const cashReserve =
    input.cashReserveVnd !== undefined && input.cashReserveVnd !== null
      ? parseNonNegative('cashReserveVnd', input.cashReserveVnd).toDecimalPlaces(0)
      : null;

  let runwayMonthsBefore: string | null = null;
  let runwayMonthsAfter: string | null = null;
  let runwayDeltaMonths: string | null = null;
  if (cashReserve !== null) {
    const burnBefore = currentPayroll.plus(otherBurn);
    const burnAfter = projectedPayroll.plus(otherBurn);
    if (burnBefore.greaterThan(0)) {
      const beforeDec = cashReserve.div(burnBefore).toDecimalPlaces(2);
      runwayMonthsBefore = beforeDec.toFixed(2);
      if (burnAfter.greaterThan(0)) {
        const afterDec = cashReserve.div(burnAfter).toDecimalPlaces(2);
        runwayMonthsAfter = afterDec.toFixed(2);
        runwayDeltaMonths = afterDec.minus(beforeDec).toDecimalPlaces(2).toFixed(2);
      }
    } else if (burnAfter.greaterThan(0)) {
      runwayMonthsAfter = cashReserve.div(burnAfter).toDecimalPlaces(2).toFixed(2);
    }
  }

  return {
    count,
    perHireMonthlyGrossVnd: dong(perHireGross),
    perHireEmployerBurdenVnd: dong(perHireBurden),
    perHireTetAccrualVnd: dong(perHireTetAccrual),
    perHireMonthlyCashCostVnd: dong(perHireCashCost),
    perHireMonthlyAccruedCostVnd: dong(perHireAccruedCost),
    incrementalMonthlyCashCostVnd: dong(incrementalMonthlyCash),
    incrementalMonthlyAccruedCostVnd: dong(incrementalMonthlyAccrued),
    incrementalAnnualCashCostVnd: dong(incrementalAnnualCash),
    projectedMonthlyPayrollCostVnd: dong(projectedPayroll),
    monthlyBudgetCapVnd: budgetCap !== null ? dong(budgetCap) : null,
    budgetVarianceBeforeVnd: budgetVarianceBefore !== null ? dong(budgetVarianceBefore) : null,
    budgetVarianceAfterVnd: budgetVarianceAfter !== null ? dong(budgetVarianceAfter) : null,
    exceedsBudget,
    runwayMonthsBefore,
    runwayMonthsAfter,
    runwayDeltaMonths,
    burdenBreakdown: burden,
  };
}

/**
 * Computes exact Budget vs Actual vs Committed Offers vs Planned Hires variance.
 */
export function calculateBudgetVariance(input: BudgetVarianceInput): BudgetVarianceResult {
  const budgetCap = parseNonNegative('budgetCapVnd', input.budgetCapVnd, true).toDecimalPlaces(0);
  const actualPayroll = parseNonNegative('actualPayrollVnd', input.actualPayrollVnd, true).toDecimalPlaces(0);
  const committedOffers = parseNonNegative('committedOffersVnd', input.committedOffersVnd).toDecimalPlaces(0);
  const plannedHires = parseNonNegative('plannedHiresVnd', input.plannedHiresVnd).toDecimalPlaces(0);

  const actualPlusCommitted = actualPayroll.plus(committedOffers);
  const totalForecast = actualPlusCommitted.plus(plannedHires);
  const varianceVsActual = budgetCap.minus(actualPayroll);
  const varianceVsCommitted = budgetCap.minus(actualPlusCommitted);
  const varianceVsForecast = budgetCap.minus(totalForecast);

  if (budgetCap.isZero()) {
    return {
      budgetCapVnd: '0',
      actualPayrollVnd: dong(actualPayroll),
      committedOffersVnd: dong(committedOffers),
      plannedHiresVnd: dong(plannedHires),
      actualPlusCommittedVnd: dong(actualPlusCommitted),
      totalForecastVnd: dong(totalForecast),
      varianceVsActualVnd: dong(varianceVsActual),
      varianceVsCommittedVnd: dong(varianceVsCommitted),
      varianceVsForecastVnd: dong(varianceVsForecast),
      utilizationActualPct: null,
      utilizationCommittedPct: null,
      utilizationForecastPct: null,
      status: 'no_budget',
    };
  }

  const utilActual = actualPayroll.times(PERCENT_SCALE).div(budgetCap);
  const utilCommitted = actualPlusCommitted.times(PERCENT_SCALE).div(budgetCap);
  const utilForecast = totalForecast.times(PERCENT_SCALE).div(budgetCap);

  let status: BudgetVarianceStatus = 'within_budget';
  if (actualPlusCommitted.greaterThan(budgetCap)) {
    status = 'over_budget';
  } else if (utilCommitted.greaterThanOrEqualTo(NEAR_CAP_THRESHOLD_PCT)) {
    status = 'near_cap';
  }

  return {
    budgetCapVnd: dong(budgetCap),
    actualPayrollVnd: dong(actualPayroll),
    committedOffersVnd: dong(committedOffers),
    plannedHiresVnd: dong(plannedHires),
    actualPlusCommittedVnd: dong(actualPlusCommitted),
    totalForecastVnd: dong(totalForecast),
    varianceVsActualVnd: dong(varianceVsActual),
    varianceVsCommittedVnd: dong(varianceVsCommitted),
    varianceVsForecastVnd: dong(varianceVsForecast),
    utilizationActualPct: pct2(utilActual),
    utilizationCommittedPct: pct2(utilCommitted),
    utilizationForecastPct: pct2(utilForecast),
    status,
  };
}

/**
 * Computes exact Payroll % of Revenue with optional target percentage comparison.
 */
export function calculatePayrollRevenueRatio(input: PayrollRevenueRatioInput): PayrollRevenueRatioResult {
  const payrollCost = parseNonNegative('payrollCostVnd', input.payrollCostVnd, true).toDecimalPlaces(0);
  const revenue = parseNonNegative('revenueVnd', input.revenueVnd, true).toDecimalPlaces(0);
  const target =
    input.targetPayrollPctOfRevenue !== undefined && input.targetPayrollPctOfRevenue !== null
      ? parseNonNegative('targetPayrollPctOfRevenue', input.targetPayrollPctOfRevenue)
      : null;
  if (target !== null && target.greaterThan(PERCENT_SCALE)) {
    throw invalid('targetPayrollPctOfRevenue must not exceed 100');
  }

  if (revenue.isZero()) {
    return {
      payrollCostVnd: dong(payrollCost),
      revenueVnd: '0',
      payrollPctOfRevenue: null,
      targetPayrollPctOfRevenue: target !== null ? pct2(target) : null,
      variancePctPoints: null,
      exceedsTarget: false,
    };
  }

  const ratio = payrollCost.times(PERCENT_SCALE).div(revenue);
  const ratioRounded = ratio.toDecimalPlaces(2);
  const targetRounded = target !== null ? target.toDecimalPlaces(2) : null;
  const variance = targetRounded !== null ? ratioRounded.minus(targetRounded) : null;

  return {
    payrollCostVnd: dong(payrollCost),
    revenueVnd: dong(revenue),
    payrollPctOfRevenue: ratioRounded.toFixed(2),
    targetPayrollPctOfRevenue: targetRounded !== null ? targetRounded.toFixed(2) : null,
    variancePctPoints: variance !== null ? variance.toDecimalPlaces(2).toFixed(2) : null,
    exceedsTarget: targetRounded !== null && ratioRounded.greaterThan(targetRounded),
  };
}
