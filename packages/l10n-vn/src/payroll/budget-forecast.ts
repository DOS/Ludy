// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39D S39D-1 (#11135, docs/plan/payroll.md section 41):
// Pure decimal.js Vietnam payroll budget, statutory employer burden (21.5% BHXH/BHYT/BHTN
// capped at 20x reference level & 20x regional minimum wage + 2% KPCD), 3/6/12-month
// cash-outflow projection (with 13th-month Tet accrual & cliff month), "+1 hire" what-if
// simulator, budget variance, and payroll-to-revenue ratio calculator.
import {
  PROBATION_ROLE_TIERS,
  computeStatutoryProbationEndOn,
  type ProbationRoleTier,
} from '../labor-contracts.ts';
import { money, type Money } from '../money.ts';
import { PayrollRefusedError, type RuleRef } from './calculator.ts';
import {
  formatPayrollAmount,
  payrollCurrencyMinorUnits,
  roundPayrollAmount,
} from './global-calculator.ts';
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

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const ISO_DATE_RE = new RegExp('^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$');
const CALENDAR_MONTHS = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'] as const;
const PERCENT_NUM = 100;
const PERCENT_SCALE = money('100');
const MONTHS_PER_YEAR = money('12');
const NEAR_CAP_THRESHOLD_PCT = money('90');
const ZERO = money('0');
const TWO_DECIMALS = '00'.length;
const YEAR_WIDTH = '0000'.length;
const TEN = '0123456789'.length;
const MAX_SIMULATE_COUNT = PERCENT_NUM * TEN;
const MAX_PLANNED_HEADCOUNT = PERCENT_NUM * PERCENT_NUM;
const HORIZON_QUARTER = 'qtr'.length;
const HORIZON_HALF = 'halfyr'.length;
const HORIZON_YEAR = CALENDAR_MONTHS.length;

export const BUDGET_HORIZON_MONTHS = [HORIZON_QUARTER, HORIZON_HALF, HORIZON_YEAR] as const;
export type BudgetHorizonMonths = (typeof BUDGET_HORIZON_MONTHS)[number];

export type BudgetVarianceStatus = 'within_budget' | 'near_cap' | 'over_budget' | 'no_budget';

export type BudgetLocalizationPack = 'vn' | 'global';

export interface EmployerStatutoryBurdenInput {
  /** Pay month YYYY-MM; rules in force on `${month}-01` apply. */
  month: string;
  /** Monthly gross wage in org book currency (VND for vn, base_currency for global; decimal string >= 0). */
  monthlyGrossVnd: Money;
  /** Regional minimum wage zone ('I'..'IV', defaults to 'I'; ignored for global pack). */
  region?: Region;
  /** Compulsory insurance applies (defaults to true; false for uninsured probation/short contracts). */
  insured?: boolean;
  /** Foreign worker status: exempt from BHTN under foreign_insurance rule (defaults to false). */
  isForeign?: boolean;
  /** Include 2% employer trade union fee KPCD (defaults to true for vn; always false for global). */
  includeUnionFee?: boolean;
  /** Organization localization pack ('vn' default; 'global' produces 0% Vietnam statutory burden). */
  localizationPack?: BudgetLocalizationPack;
  /** ISO 4217 currency code (defaults to 'VND' with 0 minor units). */
  currency?: string;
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
  /** Optional insurable monthly wage basis in VND (base + contract-named allowances only); defaults to newMonthlyGrossVnd. */
  newInsurableMonthlyGrossVnd?: Money | null;
  /** Optional updated compulsory-insurance flag (e.g. contract_type changing between 'none' and 'fixed_term'). */
  insured?: boolean | undefined;
  /** Optional updated regional minimum wage zone ('I'..'IV'). */
  region?: Region | undefined;
}

export interface BudgetForecastActiveEmployee {
  id: string;
  monthlyGrossVnd: Money;
  /** Optional insurable monthly wage basis in VND (base + contract-named allowances only); defaults to monthlyGrossVnd. */
  insurableMonthlyGrossVnd?: Money | null;
  region?: Region;
  insured?: boolean;
  isForeign?: boolean;
  /** Optional first working day YYYY-MM-DD (e.g. future-dated or mid-month hire); skips prior months and prorates the joining month. */
  startOn?: string | null;
  /** Optional probation end date YYYY-MM-DD while still on probation wage. */
  probationEndOn?: string | null;
  /** Optional probation monthly gross in VND prior to probationEndOn. */
  probationMonthlyGrossVnd?: Money | null;
  /** Optional insurable monthly wage basis during probation; defaults to probationMonthlyGrossVnd. */
  probationInsurableMonthlyGrossVnd?: Money | null;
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
  /** Optional exact probation monthly gross in VND (avoids rounding loss from probationWagePct). */
  probationMonthlyGrossVnd?: Money | null;
  region?: Region;
  /** Probation length in whole months (0..12, defaults to 0). */
  probationMonths?: number;
  /** Optional Labor Code 2019 Art. 25 role tier used when deriving probation end from probationMonths (defaults to 'college_or_above', 60 calendar days). */
  probationRoleTier?: ProbationRoleTier | undefined;
  /** Optional explicit probation end date YYYY-MM-DD (takes precedence over probationMonths so offer projection matches hire handover caps). */
  probationEndOn?: string | null | undefined;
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
  /** Optional inclusive YYYY-MM when this fiscal-year headcount line stops applying (prevents multi-year double-counting). */
  plannedEndMonth?: string | null;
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
  /** Accrue 1/12 of monthly gross per active, committed, and planned headcount each month for 13th-month Tet bonus (defaults to true). */
  includeTetAccrual?: boolean;
  /** Month YYYY-MM when the lump-sum Tet 13th-month payout cliff hits cash outflow (null = no cliff inside horizon). */
  tetPayoutMonth?: string | null;
  /** Optional list of YYYY-MM payout months when a 12-month horizon spans two Tet payout cliffs. */
  tetPayoutMonths?: readonly string[] | undefined;
  /** Months of gross paid at Tet cliff (defaults to '1'). */
  tetBonusMonths?: string;
  /** Include 2% employer KPCD union fee (defaults to true). */
  includeUnionFee?: boolean;
  /** Optional per-month budget cap map keyed by YYYY-MM. */
  monthlyBudgetCapByMonth?: Readonly<Record<string, Money>>;
  /** Optional fallback monthly budget cap when a month is not in monthlyBudgetCapByMonth. */
  defaultMonthlyBudgetCapVnd?: Money | null;
  /** Organization localization pack ('vn' default; 'global' uses 0% VN employer burden and 0 Tet cliff). */
  localizationPack?: BudgetLocalizationPack;
  /** ISO 4217 currency code (defaults to 'VND' with 0 minor units). */
  currency?: string;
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
  /** Organization localization pack ('vn' default; 'global' uses 0% VN employer burden and 0 Tet accrual). */
  localizationPack?: BudgetLocalizationPack;
  /** ISO 4217 currency code (defaults to 'VND' with 0 minor units). */
  currency?: string;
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
  /** ISO 4217 currency code (defaults to 'VND' with 0 minor units). */
  currency?: string;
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
  /** ISO 4217 currency code (defaults to 'VND' with 0 minor units). */
  currency?: string;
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

function parseSignedDecimal(name: string, value: string | undefined, required = false): Decimal {
  if (required && (value === undefined || value.trim() === '')) {
    throw invalid(`${name} is required`);
  }
  if (value === undefined || value.trim() === '') return ZERO;
  try {
    return money(value);
  } catch {
    throw invalid(`${name} is not a decimal amount`);
  }
}

function parseNonNegative(name: string, value: string | undefined, required = false): Decimal {
  const parsed = parseSignedDecimal(name, value, required);
  if (parsed.isNegative()) throw invalid(`${name} must not be negative`);
  return parsed;
}

function dong(value: Decimal): Money {
  return value.toDecimalPlaces(0).toFixed(0);
}

function resolveCurrencyScale(currency?: string): {
  minorUnits: number;
  roundAmt: (value: Decimal) => Decimal;
  fmtAmt: (value: Decimal) => Money;
} {
  const minorUnits = currency !== undefined ? payrollCurrencyMinorUnits(currency) : 0;
  return {
    minorUnits,
    roundAmt: (value: Decimal) => (minorUnits === 0 ? value.toDecimalPlaces(0) : roundPayrollAmount(value, minorUnits)),
    fmtAmt: (value: Decimal) => (minorUnits === 0 ? dong(value) : formatPayrollAmount(value, minorUnits)),
  };
}

function pct2(value: Decimal): string {
  return value.toDecimalPlaces(TWO_DECIMALS).toFixed(TWO_DECIMALS);
}

function validateMonth(name: string, value: string): void {
  if (!MONTH.test(value)) {
    throw invalid(`${name} must be YYYY-MM`);
  }
}

function validateIsoDate(name: string, value: string): { year: number; month: number; day: number; monthKey: string } {
  if (!ISO_DATE_RE.test(value)) {
    throw invalid(`${name} must be YYYY-MM-DD`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(value)) {
    throw invalid(`${name} is not a valid calendar date`);
  }
  const year = parsed.getUTCFullYear();
  const month = parsed.getUTCMonth() + 1;
  const day = parsed.getUTCDate();
  const monthKey = `${String(year).padStart(YEAR_WIDTH, '0')}-${CALENDAR_MONTHS[month - 1]!}`;
  return { year, month, day, monthKey };
}

function daysInYm(ym: string): number {
  const first = new Date(`${ym}-01T00:00:00Z`);
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
}

function addMonthsToYm(ym: string, offset: number): string {
  const first = new Date(`${ym}-01T00:00:00Z`);
  const target = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + offset, 1));
  return `${String(target.getUTCFullYear()).padStart(YEAR_WIDTH, '0')}-${CALENDAR_MONTHS[target.getUTCMonth()]!}`;
}

function computeCalendarProbationEnd(
  start: { year: number; month: number; day: number; monthKey: string },
  probationMonths: number,
): { year: number; month: number; day: number; monthKey: string } {
  const formalYm = addMonthsToYm(start.monthKey, probationMonths);
  const formalMaxDay = daysInYm(formalYm);
  const formalDay = start.day < formalMaxDay ? start.day : formalMaxDay;
  const formalStart = new Date(`${formalYm}-${String(formalDay).padStart(TWO_DECIMALS, '0')}T00:00:00Z`);
  // Inclusive probation end is 1 calendar day before the formal start anniversary.
  const endDate = new Date(
    Date.UTC(formalStart.getUTCFullYear(), formalStart.getUTCMonth(), formalStart.getUTCDate() - 1),
  );
  const year = endDate.getUTCFullYear();
  const month = endDate.getUTCMonth() + 1;
  const day = endDate.getUTCDate();
  const monthKey = `${String(year).padStart(YEAR_WIDTH, '0')}-${CALENDAR_MONTHS[month - 1]!}`;
  return { year, month, day, monthKey };
}

function computeProbationEnd(
  start: { year: number; month: number; day: number; monthKey: string },
  startIso: string,
  probationMonths: number,
  localizationPack: BudgetLocalizationPack,
  probationRoleTier: ProbationRoleTier = 'college_or_above',
): { year: number; month: number; day: number; monthKey: string } {
  if (localizationPack === 'global') {
    return computeCalendarProbationEnd(start, probationMonths);
  }
  // Aligns Vietnam fallback probation end with Labor Code 2019 Art. 25 statutory day caps
  // (Math.min(probationMonths * 30, PROBATION_CAPS[tier].maxDays), matching recruiting-handover).
  const endIso = computeStatutoryProbationEndOn(startIso, probationMonths, probationRoleTier);
  if (endIso === null) {
    throw invalid('could not compute probation end date');
  }
  return validateIsoDate('probationEndOn', endIso);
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
  const localizationPack: BudgetLocalizationPack = input.localizationPack ?? 'vn';
  if (localizationPack !== 'vn' && localizationPack !== 'global') {
    throw invalid(`unknown localizationPack ${String(localizationPack)}`);
  }
  const { roundAmt, fmtAmt } = resolveCurrencyScale(input.currency);
  const region: Region = input.region ?? 'I';
  if (!REGIONS.includes(region)) throw invalid(`unknown region ${String(region)}`);
  const insured = localizationPack === 'global' ? false : (input.insured ?? true);
  const isForeign = input.isForeign ?? false;
  const includeUnionFee = localizationPack === 'global' ? false : (input.includeUnionFee ?? true);
  const gross = roundAmt(parseNonNegative('monthlyGrossVnd', input.monthlyGrossVnd, true));

  if (localizationPack === 'global' || !insured || gross.isZero()) {
    return {
      month: input.month,
      region,
      insured,
      isForeign,
      includeUnionFee,
      monthlyGrossVnd: fmtAmt(gross),
      socialInsuranceBaseVnd: '0',
      unemploymentInsuranceBaseVnd: '0',
      bhxhEmployerVnd: '0',
      bhytEmployerVnd: '0',
      bhtnEmployerVnd: '0',
      employerInsuranceTotalVnd: '0',
      unionFeeEmployerVnd: '0',
      employerBurdenTotalVnd: '0',
      employerTotalCostVnd: fmtAmt(gross),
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
 * Incorporates active run-rate, scheduled raises (split by exact effectiveOn day), probation
 * transitions, scheduled offboarding (with full monthly insurable wage basis preserved),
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
  const localizationPack: BudgetLocalizationPack = input.localizationPack ?? 'vn';
  if (localizationPack !== 'vn' && localizationPack !== 'global') {
    throw invalid(`unknown localizationPack ${String(localizationPack)}`);
  }
  const isGlobal = localizationPack === 'global';
  const { roundAmt, fmtAmt } = resolveCurrencyScale(input.currency);
  const includeTetAccrual = isGlobal ? false : (input.includeTetAccrual ?? true);
  const includeUnionFee = isGlobal ? false : (input.includeUnionFee ?? true);
  const tetPayoutMonth = isGlobal ? null : (input.tetPayoutMonth ?? null);
  const tetPayoutMonthSet = new Set<string>();
  if (tetPayoutMonth !== null) {
    validateMonth('tetPayoutMonth', tetPayoutMonth);
    tetPayoutMonthSet.add(tetPayoutMonth);
  }
  if (!isGlobal && input.tetPayoutMonths !== undefined) {
    for (const ym of input.tetPayoutMonths) {
      validateMonth('tetPayoutMonths', ym);
      tetPayoutMonthSet.add(ym);
    }
  }
  const tetBonusMonths = parseNonNegative('tetBonusMonths', input.tetBonusMonths ?? '1');
  const defaultCap =
    input.defaultMonthlyBudgetCapVnd !== undefined && input.defaultMonthlyBudgetCapVnd !== null
      ? roundAmt(parseNonNegative('defaultMonthlyBudgetCapVnd', input.defaultMonthlyBudgetCapVnd))
      : null;

  // Validate per-month overrides upfront.
  const capByMonth = new Map<string, Decimal>();
  if (input.monthlyBudgetCapByMonth) {
    for (const [ym, cap] of Object.entries(input.monthlyBudgetCapByMonth)) {
      validateMonth(`monthlyBudgetCapByMonth[${ym}]`, ym);
      capByMonth.set(ym, roundAmt(parseNonNegative(`monthlyBudgetCapByMonth[${ym}]`, cap)));
    }
  }

  // Pre-parse employees, offers, and planned hires.
  const employees = input.activeEmployees.map((emp) => {
    const baseGross = roundAmt(parseNonNegative(`activeEmployees[${emp.id}].monthlyGrossVnd`, emp.monthlyGrossVnd, true));
    const baseInsurable =
      emp.insurableMonthlyGrossVnd !== undefined && emp.insurableMonthlyGrossVnd !== null
        ? roundAmt(parseNonNegative(`activeEmployees[${emp.id}].insurableMonthlyGrossVnd`, emp.insurableMonthlyGrossVnd))
        : baseGross;
    const probationGross =
      emp.probationMonthlyGrossVnd !== undefined && emp.probationMonthlyGrossVnd !== null
        ? roundAmt(parseNonNegative(`activeEmployees[${emp.id}].probationMonthlyGrossVnd`, emp.probationMonthlyGrossVnd))
        : null;
    const probationInsurable =
      probationGross !== null
        ? emp.probationInsurableMonthlyGrossVnd !== undefined && emp.probationInsurableMonthlyGrossVnd !== null
          ? roundAmt(parseNonNegative(`activeEmployees[${emp.id}].probationInsurableMonthlyGrossVnd`, emp.probationInsurableMonthlyGrossVnd))
          : probationGross
        : null;
    const start = emp.startOn ? validateIsoDate(`activeEmployees[${emp.id}].startOn`, emp.startOn) : null;
    const probationEnd = emp.probationEndOn ? validateIsoDate(`activeEmployees[${emp.id}].probationEndOn`, emp.probationEndOn) : null;
    const ended = emp.endedOn ? validateIsoDate(`activeEmployees[${emp.id}].endedOn`, emp.endedOn) : null;
    const raises = (emp.scheduledRaises ?? [])
      .map((r, idx) => {
        const newGross = roundAmt(parseNonNegative(`activeEmployees[${emp.id}].scheduledRaises[${idx}].newMonthlyGrossVnd`, r.newMonthlyGrossVnd, true));
        const newInsurable =
          r.newInsurableMonthlyGrossVnd !== undefined && r.newInsurableMonthlyGrossVnd !== null
            ? roundAmt(parseNonNegative(`activeEmployees[${emp.id}].scheduledRaises[${idx}].newInsurableMonthlyGrossVnd`, r.newInsurableMonthlyGrossVnd))
            : newGross;
        if (r.region !== undefined && !REGIONS.includes(r.region)) {
          throw invalid(`activeEmployees[${emp.id}].scheduledRaises[${idx}].region unknown region ${String(r.region)}`);
        }
        return {
          effective: validateIsoDate(`activeEmployees[${emp.id}].scheduledRaises[${idx}].effectiveOn`, r.effectiveOn),
          newGross,
          newInsurable,
          insured: r.insured,
          region: r.region,
        };
      })
      .sort((a, b) => (a.effective.monthKey < b.effective.monthKey ? -1 : a.effective.monthKey > b.effective.monthKey ? 1 : a.effective.day - b.effective.day));
    return {
      id: emp.id,
      baseGross,
      baseInsurable,
      region: emp.region ?? ('I' as Region),
      insured: emp.insured ?? true,
      isForeign: emp.isForeign ?? false,
      start,
      probationGross,
      probationInsurable,
      probationEnd,
      probationInsured: emp.probationInsured ?? false,
      ended,
      raises,
    };
  });

  const offers = (input.committedOffers ?? []).map((offer) => {
    const start = validateIsoDate(`committedOffers[${offer.id}].startOn`, offer.startOn);
    const fullGross = roundAmt(parseNonNegative(`committedOffers[${offer.id}].monthlyGrossVnd`, offer.monthlyGrossVnd, true));
    const probationMonths = offer.probationMonths ?? 0;
    if (!Number.isInteger(probationMonths) || probationMonths < 0 || probationMonths > CALENDAR_MONTHS.length) {
      throw invalid(`committedOffers[${offer.id}].probationMonths must be an integer between 0 and 12`);
    }
    const probationRoleTier: ProbationRoleTier = offer.probationRoleTier ?? 'college_or_above';
    if (!PROBATION_ROLE_TIERS.includes(probationRoleTier)) {
      throw invalid(
        `committedOffers[${offer.id}].probationRoleTier unknown probationRoleTier ${String(probationRoleTier)}`,
      );
    }
    const probationWagePct = parseNonNegative(`committedOffers[${offer.id}].probationWagePct`, offer.probationWagePct ?? '85');
    if (probationWagePct.greaterThan(PERCENT_SCALE)) {
      throw invalid(`committedOffers[${offer.id}].probationWagePct must not exceed 100`);
    }
    const probationGross =
      offer.probationMonthlyGrossVnd !== undefined && offer.probationMonthlyGrossVnd !== null
        ? roundAmt(parseNonNegative(`committedOffers[${offer.id}].probationMonthlyGrossVnd`, offer.probationMonthlyGrossVnd))
        : roundAmt(fullGross.times(probationWagePct).div(PERCENT_SCALE));
    const explicitProbationEnd =
      offer.probationEndOn !== undefined && offer.probationEndOn !== null
        ? validateIsoDate(`committedOffers[${offer.id}].probationEndOn`, offer.probationEndOn)
        : null;
    const probationEnd =
      explicitProbationEnd !== null
        ? explicitProbationEnd.monthKey > start.monthKey ||
          (explicitProbationEnd.monthKey === start.monthKey && explicitProbationEnd.day >= start.day)
          ? explicitProbationEnd
          : null
        : probationMonths > 0
          ? computeProbationEnd(start, offer.startOn, probationMonths, localizationPack, probationRoleTier)
          : null;
    return {
      id: offer.id,
      start,
      fullGross,
      probationGross,
      probationEnd,
      region: offer.region ?? ('I' as Region),
      probationInsured: offer.probationInsured ?? false,
      insured: offer.insured ?? true,
      isForeign: offer.isForeign ?? false,
    };
  });

  const plannedHires = (input.plannedHires ?? []).map((hire) => {
    if (!Number.isInteger(hire.headcount) || hire.headcount < 0 || hire.headcount > MAX_PLANNED_HEADCOUNT) {
      throw invalid(`plannedHires[${hire.id}].headcount must be an integer between 0 and 10000`);
    }
    if (hire.plannedStartMonth !== undefined && hire.plannedStartMonth !== null) {
      validateMonth(`plannedHires[${hire.id}].plannedStartMonth`, hire.plannedStartMonth);
    }
    if (hire.plannedEndMonth !== undefined && hire.plannedEndMonth !== null) {
      validateMonth(`plannedHires[${hire.id}].plannedEndMonth`, hire.plannedEndMonth);
    }
    return {
      id: hire.id,
      headcount: hire.headcount,
      startMonth: hire.plannedStartMonth ?? input.startMonth,
      endMonth: hire.plannedEndMonth ?? null,
      gross: roundAmt(parseNonNegative(`plannedHires[${hire.id}].monthlyGrossVnd`, hire.monthlyGrossVnd, true)),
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
    const ymDays = daysInYm(ym);

    let activeHeadcount = 0;
    let activeGross = ZERO;
    let activeBurden = ZERO;
    let tetEligibleGross = ZERO;

    for (const emp of employees) {
      if (emp.start && ym < emp.start.monthKey) continue;
      if (emp.ended && ym > emp.ended.monthKey) continue;

      const activeStartDay = emp.start && ym === emp.start.monthKey ? emp.start.day : 1;
      const activeEndDay = emp.ended && ym === emp.ended.monthKey ? emp.ended.day : ymDays;
      if (activeStartDay > activeEndDay) continue;
      activeHeadcount += 1;

      const activeDays = activeEndDay - activeStartDay + 1;
      const hasProbationSpec = emp.probationEnd !== null && emp.probationGross !== null;
      const probationLastDayInMonth =
        hasProbationSpec && ym < emp.probationEnd!.monthKey
          ? activeEndDay
          : hasProbationSpec && ym === emp.probationEnd!.monthKey
            ? emp.probationEnd!.day < activeEndDay
              ? emp.probationEnd!.day
              : activeEndDay
            : 0;
      const probationDays =
        hasProbationSpec && probationLastDayInMonth >= activeStartDay
          ? probationLastDayInMonth - activeStartDay + 1
          : 0;
      const formalStartDay =
        probationDays > 0 ? probationLastDayInMonth + 1 : activeStartDay;
      const fullyInProbation = hasProbationSpec && formalStartDay > activeEndDay;
      let empInsured = fullyInProbation ? emp.probationInsured : emp.insured;
      let empRegion = emp.region;

      let actualMonthlyGross: Decimal;
      let insurableMonthlyGross: Decimal;

      if (fullyInProbation) {
        const probWage = emp.probationGross!;
        insurableMonthlyGross = emp.probationInsurable ?? probWage;
        actualMonthlyGross =
          activeDays < ymDays ? roundAmt(probWage.times(activeDays).div(ymDays)) : probWage;
      } else {
        // Determine formal wage, insurance status, and region effective at formalStartDay (either
        // activeStartDay, or probationEnd.day + 1 when probation ends mid-month before activeEndDay),
        // then split any later mid-month changes inside (formalStartDay + 1)..activeEndDay.
        let formalStartGross = emp.baseGross;
        let formalStartInsurable = emp.baseInsurable;
        let formalStartInsured = emp.insured;
        let formalStartRegion = emp.region;
        const midMonthRaiseByDay = new Map<
          number,
          { gross: Decimal; insurable: Decimal; insured?: boolean | undefined; region?: Region | undefined }
        >();
        for (const r of emp.raises) {
          if (r.effective.monthKey < ym || (r.effective.monthKey === ym && r.effective.day <= formalStartDay)) {
            formalStartGross = r.newGross;
            formalStartInsurable = r.newInsurable;
            if (r.insured !== undefined) formalStartInsured = r.insured;
            if (r.region !== undefined) formalStartRegion = r.region;
          } else if (r.effective.monthKey === ym && r.effective.day > formalStartDay && r.effective.day <= activeEndDay) {
            midMonthRaiseByDay.set(r.effective.day, {
              gross: r.newGross,
              insurable: r.newInsurable,
              insured: r.insured,
              region: r.region,
            });
          }
        }

        if (probationDays === 0 && midMonthRaiseByDay.size === 0) {
          insurableMonthlyGross = formalStartInsurable;
          empInsured = formalStartInsured;
          empRegion = formalStartRegion;
          actualMonthlyGross =
            activeDays < ymDays ? roundAmt(formalStartGross.times(activeDays).div(ymDays)) : formalStartGross;
        } else {
          let weightedSum = probationDays > 0 ? emp.probationGross!.times(probationDays) : ZERO;
          const sortedDays = [...midMonthRaiseByDay.keys()].sort((a, b) => a - b);
          let segStart = formalStartDay;
          let segGross = formalStartGross;
          let segInsurable = formalStartInsurable;
          let segInsured = formalStartInsured;
          let segRegion = formalStartRegion;
          for (const changeDay of sortedDays) {
            const segDays = changeDay - segStart;
            if (segDays > 0) {
              weightedSum = weightedSum.plus(segGross.times(segDays));
            }
            segStart = changeDay;
            const nextSeg = midMonthRaiseByDay.get(changeDay)!;
            segGross = nextSeg.gross;
            segInsurable = nextSeg.insurable;
            if (nextSeg.insured !== undefined) segInsured = nextSeg.insured;
            if (nextSeg.region !== undefined) segRegion = nextSeg.region;
          }
          const finalSegDays = activeEndDay - segStart + 1;
          if (finalSegDays > 0) {
            weightedSum = weightedSum.plus(segGross.times(finalSegDays));
          }
          actualMonthlyGross = roundAmt(weightedSum.div(ymDays));
          insurableMonthlyGross = segInsurable;
          empInsured = segInsured;
          empRegion = segRegion;
        }
      }

      // Compute statutory burden on the full monthly insurable wage basis (matching calculatePayroll,
      // where partial-month employment prorates pay only and never prorates the monthly BHXH wage base).
      const burden = calculateEmployerStatutoryBurden(
        {
          month: ym,
          monthlyGrossVnd: fmtAmt(insurableMonthlyGross),
          region: empRegion,
          insured: empInsured,
          isForeign: emp.isForeign,
          includeUnionFee,
          localizationPack,
          ...(input.currency !== undefined ? { currency: input.currency } : {}),
        },
        rules,
      );
      if (burden.hasCommentaryRules) hasCommentaryRules = true;

      activeGross = activeGross.plus(actualMonthlyGross);
      activeBurden = activeBurden.plus(money(burden.employerBurdenTotalVnd));
      tetEligibleGross = tetEligibleGross.plus(actualMonthlyGross);
    }

    let committedOfferHeadcount = 0;
    let committedOfferGross = ZERO;
    let committedOfferBurden = ZERO;

    for (const offer of offers) {
      if (ym < offer.start.monthKey) continue;
      committedOfferHeadcount += 1;

      const activeStartDay = ym === offer.start.monthKey ? offer.start.day : 1;
      const probationEnd = offer.probationEnd;
      const probationLastDayInMonth =
        probationEnd !== null && ym < probationEnd.monthKey
          ? ymDays
          : probationEnd !== null && ym === probationEnd.monthKey
            ? probationEnd.day < ymDays
              ? probationEnd.day
              : ymDays
            : 0;
      const probationDays =
        probationLastDayInMonth >= activeStartDay ? probationLastDayInMonth - activeStartDay + 1 : 0;
      const formalStartDay = probationLastDayInMonth >= activeStartDay ? probationLastDayInMonth + 1 : activeStartDay;
      const formalDays = formalStartDay <= ymDays ? ymDays - formalStartDay + 1 : 0;
      const fullyInProbation = formalDays === 0;
      const offerInsured = fullyInProbation ? offer.probationInsured : offer.insured;

      // Split mid-month join and probation transition days while preserving the full monthly
      // insurable wage basis for statutory employer burden.
      const insurableMonthlyGross = fullyInProbation ? offer.probationGross : offer.fullGross;
      let actualMonthlyGross: Decimal;
      if (probationDays === 0 && formalDays === ymDays) {
        actualMonthlyGross = offer.fullGross;
      } else if (formalDays === 0 && probationDays === ymDays) {
        actualMonthlyGross = offer.probationGross;
      } else {
        actualMonthlyGross = roundAmt(
          offer.probationGross
            .times(probationDays)
            .plus(offer.fullGross.times(formalDays))
            .div(ymDays),
        );
      }

      const burden = calculateEmployerStatutoryBurden(
        {
          month: ym,
          monthlyGrossVnd: fmtAmt(insurableMonthlyGross),
          region: offer.region,
          insured: offerInsured,
          isForeign: offer.isForeign,
          includeUnionFee,
          localizationPack,
          ...(input.currency !== undefined ? { currency: input.currency } : {}),
        },
        rules,
      );
      if (burden.hasCommentaryRules) hasCommentaryRules = true;

      committedOfferGross = committedOfferGross.plus(actualMonthlyGross);
      committedOfferBurden = committedOfferBurden.plus(money(burden.employerBurdenTotalVnd));
      tetEligibleGross = tetEligibleGross.plus(actualMonthlyGross);
    }

    let plannedHireHeadcount = 0;
    let plannedHireGross = ZERO;
    let plannedHireBurden = ZERO;

    for (const hire of plannedHires) {
      if (hire.headcount === 0 || ym < hire.startMonth) continue;
      if (hire.endMonth !== null && ym > hire.endMonth) continue;
      plannedHireHeadcount += hire.headcount;
      const perHireBurden = calculateEmployerStatutoryBurden(
        {
          month: ym,
          monthlyGrossVnd: fmtAmt(hire.gross),
          region: hire.region,
          insured: hire.insured,
          isForeign: hire.isForeign,
          includeUnionFee,
          localizationPack,
          ...(input.currency !== undefined ? { currency: input.currency } : {}),
        },
        rules,
      );
      if (perHireBurden.hasCommentaryRules) hasCommentaryRules = true;

      const lineGross = hire.gross.times(hire.headcount);
      const lineBurden = money(perHireBurden.employerBurdenTotalVnd).times(hire.headcount);
      plannedHireGross = plannedHireGross.plus(lineGross);
      plannedHireBurden = plannedHireBurden.plus(lineBurden);
      tetEligibleGross = tetEligibleGross.plus(lineGross);
    }

    const totalGross = activeGross.plus(committedOfferGross).plus(plannedHireGross);
    const totalBurden = activeBurden.plus(committedOfferBurden).plus(plannedHireBurden);
    const tetAccrual = includeTetAccrual
      ? roundAmt(tetEligibleGross.times(tetBonusMonths).div(MONTHS_PER_YEAR))
      : ZERO;
    const isTetPayoutMonth = !isGlobal && tetPayoutMonthSet.has(ym);
    const tetPayoutCliff = isTetPayoutMonth
      ? roundAmt(tetEligibleGross.times(tetBonusMonths))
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
      activeGrossVnd: fmtAmt(activeGross),
      activeEmployerBurdenVnd: fmtAmt(activeBurden),
      committedOfferGrossVnd: fmtAmt(committedOfferGross),
      committedOfferEmployerBurdenVnd: fmtAmt(committedOfferBurden),
      plannedHireGrossVnd: fmtAmt(plannedHireGross),
      plannedHireEmployerBurdenVnd: fmtAmt(plannedHireBurden),
      totalGrossVnd: fmtAmt(totalGross),
      totalEmployerBurdenVnd: fmtAmt(totalBurden),
      tetAccrualVnd: fmtAmt(tetAccrual),
      tetPayoutCliffVnd: fmtAmt(tetPayoutCliff),
      totalCashOutflowVnd: fmtAmt(totalCashOutflow),
      totalAccruedCostVnd: fmtAmt(totalAccruedCost),
      budgetCapVnd: cap !== null ? fmtAmt(cap) : null,
      budgetVarianceVnd: budgetVariance !== null ? fmtAmt(budgetVariance) : null,
      isTetPayoutMonth,
    });
  }

  return {
    startMonth: input.startMonth,
    horizonMonths: input.horizonMonths,
    months,
    totals: {
      totalGrossVnd: fmtAmt(sumGross),
      totalEmployerBurdenVnd: fmtAmt(sumBurden),
      totalTetAccrualVnd: fmtAmt(sumTetAccrual),
      totalTetPayoutCliffVnd: fmtAmt(sumTetCliff),
      totalCashOutflowVnd: fmtAmt(sumCashOutflow),
      totalAccruedCostVnd: fmtAmt(sumAccruedCost),
      peakMonth,
      peakCashOutflowVnd: fmtAmt(peakCashOutflow.isNegative() ? ZERO : peakCashOutflow),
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
  if (!Number.isInteger(count) || count < 1 || count > MAX_SIMULATE_COUNT) {
    throw invalid('count must be an integer between 1 and 1000');
  }
  const localizationPack: BudgetLocalizationPack = input.localizationPack ?? 'vn';
  if (localizationPack !== 'vn' && localizationPack !== 'global') {
    throw invalid(`unknown localizationPack ${String(localizationPack)}`);
  }
  const isGlobal = localizationPack === 'global';
  const { roundAmt, fmtAmt } = resolveCurrencyScale(input.currency);
  const includeTetAccrual = isGlobal ? false : (input.includeTetAccrual ?? true);
  const burdenInput: EmployerStatutoryBurdenInput = {
    month: input.month,
    monthlyGrossVnd: input.monthlyGrossVnd,
    localizationPack,
    ...(input.currency !== undefined ? { currency: input.currency } : {}),
    ...(input.region !== undefined ? { region: input.region } : {}),
    ...(input.insured !== undefined ? { insured: input.insured } : {}),
    ...(input.isForeign !== undefined ? { isForeign: input.isForeign } : {}),
    ...(input.includeUnionFee !== undefined ? { includeUnionFee: input.includeUnionFee } : {}),
  };
  const burden = calculateEmployerStatutoryBurden(burdenInput, rules);

  const perHireGross = money(burden.monthlyGrossVnd);
  const perHireBurden = money(burden.employerBurdenTotalVnd);
  const perHireTetAccrual = includeTetAccrual
    ? roundAmt(perHireGross.div(MONTHS_PER_YEAR))
    : ZERO;
  const perHireCashCost = perHireGross.plus(perHireBurden);
  const perHireAccruedCost = perHireCashCost.plus(perHireTetAccrual);

  const incrementalMonthlyCash = perHireCashCost.times(count);
  const incrementalMonthlyAccrued = perHireAccruedCost.times(count);
  const incrementalAnnualCash = incrementalMonthlyCash
    .times(MONTHS_PER_YEAR)
    .plus(includeTetAccrual ? perHireGross.times(count) : ZERO);

  const currentPayroll = roundAmt(parseNonNegative('currentMonthlyPayrollCostVnd', input.currentMonthlyPayrollCostVnd));
  const projectedPayroll = currentPayroll.plus(incrementalMonthlyCash);

  const budgetCap =
    input.monthlyBudgetCapVnd !== undefined && input.monthlyBudgetCapVnd !== null
      ? roundAmt(parseNonNegative('monthlyBudgetCapVnd', input.monthlyBudgetCapVnd))
      : null;
  const budgetVarianceBefore = budgetCap !== null ? budgetCap.minus(currentPayroll) : null;
  const budgetVarianceAfter = budgetCap !== null ? budgetCap.minus(projectedPayroll) : null;
  const exceedsBudget = budgetVarianceAfter !== null && budgetVarianceAfter.isNegative();

  const otherBurn = roundAmt(parseNonNegative('currentMonthlyOtherBurnVnd', input.currentMonthlyOtherBurnVnd));
  const cashReserve =
    input.cashReserveVnd !== undefined && input.cashReserveVnd !== null
      ? roundAmt(parseNonNegative('cashReserveVnd', input.cashReserveVnd))
      : null;

  let runwayMonthsBefore: string | null = null;
  let runwayMonthsAfter: string | null = null;
  let runwayDeltaMonths: string | null = null;
  if (cashReserve !== null) {
    const burnBefore = currentPayroll.plus(otherBurn);
    const burnAfter = projectedPayroll.plus(otherBurn);
    if (burnBefore.greaterThan(0)) {
      const beforeDec = cashReserve.div(burnBefore).toDecimalPlaces(TWO_DECIMALS);
      runwayMonthsBefore = beforeDec.toFixed(TWO_DECIMALS);
      if (burnAfter.greaterThan(0)) {
        const afterDec = cashReserve.div(burnAfter).toDecimalPlaces(TWO_DECIMALS);
        runwayMonthsAfter = afterDec.toFixed(TWO_DECIMALS);
        runwayDeltaMonths = afterDec.minus(beforeDec).toDecimalPlaces(TWO_DECIMALS).toFixed(TWO_DECIMALS);
      }
    } else if (burnAfter.greaterThan(0)) {
      runwayMonthsAfter = cashReserve.div(burnAfter).toDecimalPlaces(TWO_DECIMALS).toFixed(TWO_DECIMALS);
    }
  }

  return {
    count,
    perHireMonthlyGrossVnd: fmtAmt(perHireGross),
    perHireEmployerBurdenVnd: fmtAmt(perHireBurden),
    perHireTetAccrualVnd: fmtAmt(perHireTetAccrual),
    perHireMonthlyCashCostVnd: fmtAmt(perHireCashCost),
    perHireMonthlyAccruedCostVnd: fmtAmt(perHireAccruedCost),
    incrementalMonthlyCashCostVnd: fmtAmt(incrementalMonthlyCash),
    incrementalMonthlyAccruedCostVnd: fmtAmt(incrementalMonthlyAccrued),
    incrementalAnnualCashCostVnd: fmtAmt(incrementalAnnualCash),
    projectedMonthlyPayrollCostVnd: fmtAmt(projectedPayroll),
    monthlyBudgetCapVnd: budgetCap !== null ? fmtAmt(budgetCap) : null,
    budgetVarianceBeforeVnd: budgetVarianceBefore !== null ? fmtAmt(budgetVarianceBefore) : null,
    budgetVarianceAfterVnd: budgetVarianceAfter !== null ? fmtAmt(budgetVarianceAfter) : null,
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
  const { roundAmt, fmtAmt } = resolveCurrencyScale(input.currency);
  const budgetCap = roundAmt(parseNonNegative('budgetCapVnd', input.budgetCapVnd, true));
  const actualPayroll = roundAmt(parseNonNegative('actualPayrollVnd', input.actualPayrollVnd, true));
  const committedOffers = roundAmt(parseNonNegative('committedOffersVnd', input.committedOffersVnd));
  const plannedHires = roundAmt(parseNonNegative('plannedHiresVnd', input.plannedHiresVnd));

  const actualPlusCommitted = actualPayroll.plus(committedOffers);
  const totalForecast = actualPlusCommitted.plus(plannedHires);
  const varianceVsActual = budgetCap.minus(actualPayroll);
  const varianceVsCommitted = budgetCap.minus(actualPlusCommitted);
  const varianceVsForecast = budgetCap.minus(totalForecast);

  if (budgetCap.isZero()) {
    return {
      budgetCapVnd: '0',
      actualPayrollVnd: fmtAmt(actualPayroll),
      committedOffersVnd: fmtAmt(committedOffers),
      plannedHiresVnd: fmtAmt(plannedHires),
      actualPlusCommittedVnd: fmtAmt(actualPlusCommitted),
      totalForecastVnd: fmtAmt(totalForecast),
      varianceVsActualVnd: fmtAmt(varianceVsActual),
      varianceVsCommittedVnd: fmtAmt(varianceVsCommitted),
      varianceVsForecastVnd: fmtAmt(varianceVsForecast),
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
    budgetCapVnd: fmtAmt(budgetCap),
    actualPayrollVnd: fmtAmt(actualPayroll),
    committedOffersVnd: fmtAmt(committedOffers),
    plannedHiresVnd: fmtAmt(plannedHires),
    actualPlusCommittedVnd: fmtAmt(actualPlusCommitted),
    totalForecastVnd: fmtAmt(totalForecast),
    varianceVsActualVnd: fmtAmt(varianceVsActual),
    varianceVsCommittedVnd: fmtAmt(varianceVsCommitted),
    varianceVsForecastVnd: fmtAmt(varianceVsForecast),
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
  const { roundAmt, fmtAmt } = resolveCurrencyScale(input.currency);
  const payrollCost = roundAmt(parseNonNegative('payrollCostVnd', input.payrollCostVnd, true));
  const revenue = roundAmt(parseSignedDecimal('revenueVnd', input.revenueVnd, true));
  const target =
    input.targetPayrollPctOfRevenue !== undefined && input.targetPayrollPctOfRevenue !== null
      ? parseNonNegative('targetPayrollPctOfRevenue', input.targetPayrollPctOfRevenue)
      : null;
  if (target !== null && target.greaterThan(PERCENT_SCALE)) {
    throw invalid('targetPayrollPctOfRevenue must not exceed 100');
  }

  if (revenue.lessThanOrEqualTo(ZERO)) {
    return {
      payrollCostVnd: fmtAmt(payrollCost),
      revenueVnd: revenue.isZero() ? '0' : fmtAmt(revenue),
      payrollPctOfRevenue: null,
      targetPayrollPctOfRevenue: target !== null ? pct2(target) : null,
      variancePctPoints: null,
      exceedsTarget: false,
    };
  }

  const ratio = payrollCost.times(PERCENT_SCALE).div(revenue);
  const ratioRounded = ratio.toDecimalPlaces(TWO_DECIMALS);
  const targetRounded = target !== null ? target.toDecimalPlaces(TWO_DECIMALS) : null;
  const variance = targetRounded !== null ? ratioRounded.minus(targetRounded) : null;

  return {
    payrollCostVnd: fmtAmt(payrollCost),
    revenueVnd: fmtAmt(revenue),
    payrollPctOfRevenue: ratioRounded.toFixed(TWO_DECIMALS),
    targetPayrollPctOfRevenue: targetRounded !== null ? targetRounded.toFixed(TWO_DECIMALS) : null,
    variancePctPoints: variance !== null ? variance.toDecimalPlaces(TWO_DECIMALS).toFixed(TWO_DECIMALS) : null,
    exceedsTarget: targetRounded !== null && ratioRounded.greaterThan(targetRounded),
  };
}
