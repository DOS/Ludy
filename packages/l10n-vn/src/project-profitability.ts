// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic decimal.js cross-project profitability, client margin, and team utilization engine
// (Wave 34B Slice 1, Refs #10621). All money, hours, margin %, effective hourly rate, capacity,
// and utilization % calculations go through decimal.js (never JS floating-point math for amounts).
import { Decimal, money, type DecimalValue } from './money.ts';
import {
  PROJECT_MARGIN_THIN_THRESHOLD_PCT,
  type ProjectBudgetBillingMode,
  type ProjectBudgetCurrencyCode,
  type ProjectMarginHealthStatus,
} from './project-budget.ts';
import { isVietnamPublicHoliday } from './working-days.ts';

const PROJECT_PROFITABILITY_CURRENCY_ORDER: readonly ProjectBudgetCurrencyCode[] = [
  'VND',
  'USD',
  'EUR',
];

const PROJECT_UTILIZATION_MAX_DAYS = 90;
const PROJECT_UTILIZATION_DEFAULT_WEEKLY_MINUTES = 2400;

const PROJECT_UTILIZATION_UNDERUTILIZED_MAX_PCT = '65';
const PROJECT_UTILIZATION_OPTIMAL_MAX_PCT = '85';
const PROJECT_UTILIZATION_HIGH_MAX_PCT = '100';

export type ProjectProfitabilitySortBy =
  | 'revenue_desc'
  | 'profit_desc'
  | 'margin_asc'
  | 'margin_desc'
  | 'name_asc';

export type ProjectUtilizationStatus =
  | 'no_capacity'
  | 'underutilized'
  | 'optimal'
  | 'high'
  | 'overloaded';

export interface ProjectProfitabilityProjectInput {
  projectId: string;
  projectName: string;
  status: string;
  visibility: string;
  billingMode: ProjectBudgetBillingMode | null;
  currency: ProjectBudgetCurrencyCode | null | undefined;
  contractBudgetAmount?: string | null | undefined;
  retainerHoursCap?: string | null | undefined;
  clientPartyId: string | null;
  clientPartyName: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  hasBillableMilestones: boolean;
  hasRetainerMilestones?: boolean | undefined;
  billedMilestonesAmount?: string | null | undefined;
  unbilledMilestonesAmount?: string | null | undefined;
  billedTimeAmount?: string | null | undefined;
  unbilledTimeAmount?: string | null | undefined;
  billedExpenseAmount?: string | null | undefined;
  unbilledExpenseAmount?: string | null | undefined;
  laborCostAmount?: string | null | undefined;
  directExpenseAmount?: string | null | undefined;
  materialCostAmount?: string | null | undefined;
  totalLoggedMinutes: number;
  billableLoggedMinutes: number;
  nonBillableLoggedMinutes: number;
}

export interface ProjectProfitabilityRow {
  projectId: string;
  projectName: string;
  status: string;
  visibility: string;
  billingMode: ProjectBudgetBillingMode | null;
  currency: ProjectBudgetCurrencyCode;
  contractBudgetAmount: string | null;
  retainerHoursCap: string | null;
  retainerHoursUsedRatio: string | null;
  clientPartyId: string | null;
  clientPartyName: string | null;
  ownerUserId: string | null;
  ownerName: string | null;
  hasBillableMilestones: boolean;
  billedMilestonesAmount: string;
  unbilledMilestonesAmount: string;
  billedTimeAmount: string;
  unbilledTimeAmount: string;
  billedExpenseAmount: string;
  unbilledExpenseAmount: string;
  billedRevenueAmount: string;
  unbilledWipAmount: string;
  recognizedRevenueAmount: string;
  laborCostAmount: string;
  directExpenseAmount: string;
  materialCostAmount: string;
  totalCostAmount: string;
  netProfitAmount: string;
  netMarginPct: string | null;
  marginHealth: ProjectMarginHealthStatus;
  totalLoggedMinutes: number;
  billableLoggedMinutes: number;
  nonBillableLoggedMinutes: number;
  totalLoggedHours: string;
  billableLoggedHours: string;
  nonBillableLoggedHours: string;
  effectiveHourlyRate: string | null;
}

export interface PortfolioProfitabilityCurrencyBucket {
  currency: ProjectBudgetCurrencyCode;
  projectCount: number;
  healthyCount: number;
  thinCount: number;
  negativeCount: number;
  noneCount: number;
  billedRevenueAmount: string;
  unbilledWipAmount: string;
  recognizedRevenueAmount: string;
  laborCostAmount: string;
  directExpenseAmount: string;
  materialCostAmount: string;
  totalCostAmount: string;
  netProfitAmount: string;
  netMarginPct: string | null;
  marginHealth: ProjectMarginHealthStatus;
  totalLoggedMinutes: number;
  billableLoggedMinutes: number;
  nonBillableLoggedMinutes: number;
  totalLoggedHours: string;
  billableLoggedHours: string;
  nonBillableLoggedHours: string;
  effectiveHourlyRate: string | null;
}

export interface PortfolioProfitabilityClientRollup {
  clientPartyId: string | null;
  clientPartyName: string | null;
  currency: ProjectBudgetCurrencyCode;
  projectCount: number;
  billedRevenueAmount: string;
  unbilledWipAmount: string;
  recognizedRevenueAmount: string;
  laborCostAmount: string;
  directExpenseAmount: string;
  materialCostAmount: string;
  totalCostAmount: string;
  netProfitAmount: string;
  netMarginPct: string | null;
  marginHealth: ProjectMarginHealthStatus;
  totalLoggedMinutes: number;
  billableLoggedMinutes: number;
  nonBillableLoggedMinutes: number;
  totalLoggedHours: string;
  billableLoggedHours: string;
  nonBillableLoggedHours: string;
  effectiveHourlyRate: string | null;
}

export interface PortfolioProfitabilityCalculationResult {
  totalsByCurrency: PortfolioProfitabilityCurrencyBucket[];
  clients: PortfolioProfitabilityClientRollup[];
  projects: ProjectProfitabilityRow[];
}

export interface ProjectUtilizationHolidayInput {
  date: string;
  kind: 'holiday' | 'compensatory_workday';
}

export interface ProjectUtilizationLeaveInput {
  startOn: string;
  endOn: string;
  days: string;
}

export interface ProjectUtilizationProjectBreakdownInput {
  projectId: string;
  projectName: string;
  totalMinutes: number;
  billableMinutes: number;
  nonBillableMinutes: number;
}

export interface ProjectUtilizationMemberInput {
  userId: string;
  role: string;
  displayName: string | null;
  email: string | null;
  weeklyMinutes: number;
  hasCapacityOverride: boolean;
  leaves: ReadonlyArray<ProjectUtilizationLeaveInput>;
  totalLoggedMinutes: number;
  billableLoggedMinutes: number;
  nonBillableLoggedMinutes: number;
  projectBreakdown: ReadonlyArray<ProjectUtilizationProjectBreakdownInput>;
}

export interface ProjectUtilizationProjectBreakdownRow {
  projectId: string;
  projectName: string;
  totalMinutes: number;
  billableMinutes: number;
  nonBillableMinutes: number;
  totalHours: string;
  billableHours: string;
}

export interface ProjectUtilizationMemberRow {
  userId: string;
  role: string;
  displayName: string | null;
  email: string | null;
  weeklyCapacityMinutes: number;
  hasCapacityOverride: boolean;
  workingDaysInRange: number;
  leaveDays: string;
  leaveDates: string[];
  availableWorkingDays: string;
  grossCapacityMinutes: number;
  availableCapacityMinutes: number;
  grossCapacityHours: string;
  availableCapacityHours: string;
  totalLoggedMinutes: number;
  billableLoggedMinutes: number;
  nonBillableLoggedMinutes: number;
  totalLoggedHours: string;
  billableLoggedHours: string;
  nonBillableLoggedHours: string;
  billableUtilizationPct: string | null;
  totalUtilizationPct: string | null;
  billableRatioPct: string | null;
  status: ProjectUtilizationStatus;
  projectBreakdown: ProjectUtilizationProjectBreakdownRow[];
}

export interface PortfolioUtilizationTeamTotals {
  memberCount: number;
  grossCapacityMinutes: number;
  availableCapacityMinutes: number;
  grossCapacityHours: string;
  availableCapacityHours: string;
  totalLoggedMinutes: number;
  billableLoggedMinutes: number;
  nonBillableLoggedMinutes: number;
  totalLoggedHours: string;
  billableLoggedHours: string;
  nonBillableLoggedHours: string;
  billableUtilizationPct: string | null;
  totalUtilizationPct: string | null;
  billableRatioPct: string | null;
  status: ProjectUtilizationStatus;
  overloadedCount: number;
  highCount: number;
  optimalCount: number;
  underutilizedCount: number;
  noCapacityCount: number;
}

export interface PortfolioUtilizationCalculationInput {
  fromOn: string;
  toOn: string;
  holidays?: ReadonlyArray<ProjectUtilizationHolidayInput> | undefined;
  members: ReadonlyArray<ProjectUtilizationMemberInput>;
}

export interface PortfolioUtilizationCalculationResult {
  workingDaysInRange: number;
  holidayDays: number;
  holidayDates: string[];
  teamTotals: PortfolioUtilizationTeamTotals;
  members: ProjectUtilizationMemberRow[];
}

const ZERO = new Decimal(0);
const FIVE = new Decimal(5);
const SIXTY = new Decimal(60);
const HUNDRED = new Decimal(100);
const THIN_PCT = new Decimal(PROJECT_MARGIN_THIN_THRESHOLD_PCT);
const UNDERUTILIZED_MAX = new Decimal(PROJECT_UTILIZATION_UNDERUTILIZED_MAX_PCT);
const OPTIMAL_MAX = new Decimal(PROJECT_UTILIZATION_OPTIMAL_MAX_PCT);
const HIGH_MAX = new Decimal(PROJECT_UTILIZATION_HIGH_MAX_PCT);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

function resolveCurrency(currency: ProjectBudgetCurrencyCode | null | undefined): ProjectBudgetCurrencyCode {
  if (currency === 'USD' || currency === 'EUR' || currency === 'VND') return currency;
  return 'VND';
}

function currencyRank(currency: ProjectBudgetCurrencyCode): number {
  const idx = PROJECT_PROFITABILITY_CURRENCY_ORDER.indexOf(currency);
  return idx === -1 ? 99 : idx;
}

function marginHealthRiskRank(health: ProjectMarginHealthStatus): number {
  switch (health) {
    case 'negative':
      return 0;
    case 'thin':
      return 1;
    case 'healthy':
      return 2;
    case 'none':
      return 3;
  }
}

function parseOptionalNonNegative(value: string | null | undefined, label: string): DecimalValue | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  const parsed = money(value);
  if (!parsed.isFinite() || parsed.isNegative()) {
    throw new Error(`${label} must be non-negative: ${value}`);
  }
  return parsed;
}

function safeNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function formatHours(minutes: number): string {
  return new Decimal(safeNonNegativeInt(minutes))
    .div(SIXTY)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toFixed(2);
}

function computeNetMarginAndHealth(
  recognizedRevenue: DecimalValue,
  totalCost: DecimalValue,
  netProfit: DecimalValue,
): { netMarginPct: string | null; marginHealth: ProjectMarginHealthStatus } {
  if (recognizedRevenue.isZero() && totalCost.isZero()) {
    return { netMarginPct: null, marginHealth: 'none' };
  }
  let netMarginPctRaw: DecimalValue | null = null;
  let netMarginPct: string | null = null;
  if (recognizedRevenue.greaterThan(ZERO)) {
    netMarginPctRaw = netProfit.mul(HUNDRED).div(recognizedRevenue);
    netMarginPct = netMarginPctRaw.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
  }
  if (netProfit.isNegative()) {
    return { netMarginPct, marginHealth: 'negative' };
  }
  if (netMarginPctRaw === null) {
    return { netMarginPct: null, marginHealth: 'none' };
  }
  if (netMarginPctRaw.lessThan(THIN_PCT)) {
    return { netMarginPct, marginHealth: 'thin' };
  }
  return { netMarginPct, marginHealth: 'healthy' };
}

function computeEffectiveHourlyRate(
  recognizedRevenue: DecimalValue,
  totalLoggedMinutes: number,
  currency: ProjectBudgetCurrencyCode,
): string | null {
  const safeMinutes = safeNonNegativeInt(totalLoggedMinutes);
  if (safeMinutes <= 0) return null;
  const scale = currency === 'VND' ? 0 : 2;
  return recognizedRevenue
    .mul(SIXTY)
    .div(new Decimal(safeMinutes))
    .toDecimalPlaces(scale, Decimal.ROUND_HALF_UP)
    .toFixed(scale);
}

/**
 * Computes exact decimal.js profitability metrics for a single project under its canonical currency,
 * enforcing the billing-mode anti-double-count revenue rules (`fixed_fee`, `retainer`, `time_and_materials`).
 */
export function computeProjectProfitabilityRow(
  input: ProjectProfitabilityProjectInput,
): ProjectProfitabilityRow {
  const currency = resolveCurrency(input.currency);
  const contractBudgetDec = parseOptionalNonNegative(input.contractBudgetAmount, 'contractBudgetAmount');
  const retainerHoursCapDec = parseOptionalNonNegative(input.retainerHoursCap, 'retainerHoursCap');

  const billedMilestones = (
    parseOptionalNonNegative(input.billedMilestonesAmount, 'billedMilestonesAmount') ?? ZERO
  ).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const unbilledMilestones = (
    parseOptionalNonNegative(input.unbilledMilestonesAmount, 'unbilledMilestonesAmount') ?? ZERO
  ).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const billedTime = (
    parseOptionalNonNegative(input.billedTimeAmount, 'billedTimeAmount') ?? ZERO
  ).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const unbilledTime = (
    parseOptionalNonNegative(input.unbilledTimeAmount, 'unbilledTimeAmount') ?? ZERO
  ).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const billedExpense = (
    parseOptionalNonNegative(input.billedExpenseAmount, 'billedExpenseAmount') ?? ZERO
  ).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const unbilledExpense = (
    parseOptionalNonNegative(input.unbilledExpenseAmount, 'unbilledExpenseAmount') ?? ZERO
  ).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const laborCost = (
    parseOptionalNonNegative(input.laborCostAmount, 'laborCostAmount') ?? ZERO
  ).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const directExpense = (
    parseOptionalNonNegative(input.directExpenseAmount, 'directExpenseAmount') ?? ZERO
  ).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const materialCost = (
    parseOptionalNonNegative(input.materialCostAmount, 'materialCostAmount') ?? ZERO
  ).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

  const hasBillableMilestones = input.hasBillableMilestones;
  const hasRetainerMilestones = input.hasRetainerMilestones ?? hasBillableMilestones;

  let billedRevenue: DecimalValue;
  let unbilledWip: DecimalValue;

  if (input.billingMode === 'fixed_fee') {
    if (hasBillableMilestones) {
      billedRevenue = billedMilestones.plus(billedExpense);
      unbilledWip = unbilledMilestones.plus(unbilledExpense);
    } else {
      billedRevenue = billedTime.plus(billedExpense);
      unbilledWip = unbilledTime.plus(unbilledExpense);
    }
  } else if (input.billingMode === 'retainer') {
    billedRevenue = billedMilestones.plus(billedTime).plus(billedExpense);
    unbilledWip = unbilledMilestones
      .plus(unbilledExpense)
      .plus(hasRetainerMilestones ? ZERO : unbilledTime);
  } else {
    billedRevenue = billedTime.plus(billedMilestones).plus(billedExpense);
    unbilledWip = unbilledTime.plus(unbilledMilestones).plus(unbilledExpense);
  }

  billedRevenue = billedRevenue.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  unbilledWip = unbilledWip.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const recognizedRevenue = billedRevenue.plus(unbilledWip).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const totalCost = laborCost.plus(directExpense).plus(materialCost).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const netProfit = recognizedRevenue.minus(totalCost).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

  const { netMarginPct, marginHealth } = computeNetMarginAndHealth(recognizedRevenue, totalCost, netProfit);

  const totalLoggedMinutes = safeNonNegativeInt(input.totalLoggedMinutes);
  const billableLoggedMinutes = safeNonNegativeInt(input.billableLoggedMinutes);
  const nonBillableLoggedMinutes = safeNonNegativeInt(input.nonBillableLoggedMinutes);

  const effectiveHourlyRate = computeEffectiveHourlyRate(recognizedRevenue, totalLoggedMinutes, currency);
  const retainerHoursUsedRatio =
    input.billingMode === 'retainer' && retainerHoursCapDec !== null && retainerHoursCapDec.greaterThan(ZERO)
      ? new Decimal(billableLoggedMinutes)
          .div(SIXTY)
          .div(retainerHoursCapDec)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
          .toFixed(2)
      : null;

  return {
    projectId: input.projectId,
    projectName: input.projectName,
    status: input.status,
    visibility: input.visibility,
    billingMode: input.billingMode,
    currency,
    contractBudgetAmount:
      contractBudgetDec === null
        ? null
        : contractBudgetDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
    retainerHoursCap:
      retainerHoursCapDec === null
        ? null
        : retainerHoursCapDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    retainerHoursUsedRatio,
    clientPartyId: input.clientPartyId,
    clientPartyName: input.clientPartyName,
    ownerUserId: input.ownerUserId,
    ownerName: input.ownerName,
    hasBillableMilestones,
    billedMilestonesAmount: billedMilestones.toFixed(4),
    unbilledMilestonesAmount: unbilledMilestones.toFixed(4),
    billedTimeAmount: billedTime.toFixed(4),
    unbilledTimeAmount: unbilledTime.toFixed(4),
    billedExpenseAmount: billedExpense.toFixed(4),
    unbilledExpenseAmount: unbilledExpense.toFixed(4),
    billedRevenueAmount: billedRevenue.toFixed(4),
    unbilledWipAmount: unbilledWip.toFixed(4),
    recognizedRevenueAmount: recognizedRevenue.toFixed(4),
    laborCostAmount: laborCost.toFixed(4),
    directExpenseAmount: directExpense.toFixed(4),
    materialCostAmount: materialCost.toFixed(4),
    totalCostAmount: totalCost.toFixed(4),
    netProfitAmount: netProfit.toFixed(4),
    netMarginPct,
    marginHealth,
    totalLoggedMinutes,
    billableLoggedMinutes,
    nonBillableLoggedMinutes,
    totalLoggedHours: formatHours(totalLoggedMinutes),
    billableLoggedHours: formatHours(billableLoggedMinutes),
    nonBillableLoggedHours: formatHours(nonBillableLoggedMinutes),
    effectiveHourlyRate,
  };
}

interface MutableProfitabilityRollup {
  projectCount: number;
  healthyCount: number;
  thinCount: number;
  negativeCount: number;
  noneCount: number;
  billedRevenue: DecimalValue;
  unbilledWip: DecimalValue;
  recognizedRevenue: DecimalValue;
  laborCost: DecimalValue;
  directExpense: DecimalValue;
  materialCost: DecimalValue;
  totalCost: DecimalValue;
  netProfit: DecimalValue;
  totalLoggedMinutes: number;
  billableLoggedMinutes: number;
  nonBillableLoggedMinutes: number;
}

function makeMutableProfitabilityRollup(): MutableProfitabilityRollup {
  return {
    projectCount: 0,
    healthyCount: 0,
    thinCount: 0,
    negativeCount: 0,
    noneCount: 0,
    billedRevenue: ZERO,
    unbilledWip: ZERO,
    recognizedRevenue: ZERO,
    laborCost: ZERO,
    directExpense: ZERO,
    materialCost: ZERO,
    totalCost: ZERO,
    netProfit: ZERO,
    totalLoggedMinutes: 0,
    billableLoggedMinutes: 0,
    nonBillableLoggedMinutes: 0,
  };
}

function accumulateProfitabilityRollup(
  acc: MutableProfitabilityRollup,
  row: ProjectProfitabilityRow,
): void {
  acc.projectCount += 1;
  if (row.marginHealth === 'healthy') acc.healthyCount += 1;
  else if (row.marginHealth === 'thin') acc.thinCount += 1;
  else if (row.marginHealth === 'negative') acc.negativeCount += 1;
  else acc.noneCount += 1;

  acc.billedRevenue = acc.billedRevenue.plus(money(row.billedRevenueAmount));
  acc.unbilledWip = acc.unbilledWip.plus(money(row.unbilledWipAmount));
  acc.recognizedRevenue = acc.recognizedRevenue.plus(money(row.recognizedRevenueAmount));
  acc.laborCost = acc.laborCost.plus(money(row.laborCostAmount));
  acc.directExpense = acc.directExpense.plus(money(row.directExpenseAmount));
  acc.materialCost = acc.materialCost.plus(money(row.materialCostAmount));
  acc.totalCost = acc.totalCost.plus(money(row.totalCostAmount));
  acc.netProfit = acc.netProfit.plus(money(row.netProfitAmount));
  acc.totalLoggedMinutes += row.totalLoggedMinutes;
  acc.billableLoggedMinutes += row.billableLoggedMinutes;
  acc.nonBillableLoggedMinutes += row.nonBillableLoggedMinutes;
}

function compareDecimalDesc(a: string, b: string): number {
  const diff = money(b).minus(money(a));
  if (diff.isZero()) return 0;
  return diff.isPositive() ? 1 : -1;
}

function compareOptionalDecimalAsc(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const diff = money(a).minus(money(b));
  if (diff.isZero()) return 0;
  return diff.isPositive() ? 1 : -1;
}

function compareOptionalDecimalDesc(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const diff = money(b).minus(money(a));
  if (diff.isZero()) return 0;
  return diff.isPositive() ? 1 : -1;
}

/**
 * Computes portfolio-wide profitability with strict per-currency bucketing (`VND`, `USD`, `EUR` are
 * never summed across currencies) and per-`(clientPartyId ?? null, currency)` client rollups.
 */
export function computePortfolioProfitability(
  inputs: ReadonlyArray<ProjectProfitabilityProjectInput>,
  options?: { sortBy?: ProjectProfitabilitySortBy | undefined },
): PortfolioProfitabilityCalculationResult {
  const rows = inputs.map((item) => computeProjectProfitabilityRow(item));

  const currencyMap = new Map<ProjectBudgetCurrencyCode, MutableProfitabilityRollup>();
  const clientMap = new Map<
    string,
    {
      clientPartyId: string | null;
      clientPartyName: string | null;
      currency: ProjectBudgetCurrencyCode;
      acc: MutableProfitabilityRollup;
    }
  >();

  for (const row of rows) {
    let currBucket = currencyMap.get(row.currency);
    if (!currBucket) {
      currBucket = makeMutableProfitabilityRollup();
      currencyMap.set(row.currency, currBucket);
    }
    accumulateProfitabilityRollup(currBucket, row);

    const clientKey = `${row.clientPartyId ?? '__unassigned__'}::${row.currency}`;
    let clientBucket = clientMap.get(clientKey);
    if (!clientBucket) {
      clientBucket = {
        clientPartyId: row.clientPartyId,
        clientPartyName: row.clientPartyName,
        currency: row.currency,
        acc: makeMutableProfitabilityRollup(),
      };
      clientMap.set(clientKey, clientBucket);
    }
    accumulateProfitabilityRollup(clientBucket.acc, row);
  }

  const totalsByCurrency: PortfolioProfitabilityCurrencyBucket[] = [];
  for (const currency of PROJECT_PROFITABILITY_CURRENCY_ORDER) {
    const acc = currencyMap.get(currency);
    if (!acc) continue;
    const billedRevenue = acc.billedRevenue.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const unbilledWip = acc.unbilledWip.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const recognizedRevenue = acc.recognizedRevenue.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const laborCost = acc.laborCost.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const directExpense = acc.directExpense.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const materialCost = acc.materialCost.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const totalCost = acc.totalCost.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const netProfit = acc.netProfit.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const { netMarginPct, marginHealth } = computeNetMarginAndHealth(recognizedRevenue, totalCost, netProfit);

    totalsByCurrency.push({
      currency,
      projectCount: acc.projectCount,
      healthyCount: acc.healthyCount,
      thinCount: acc.thinCount,
      negativeCount: acc.negativeCount,
      noneCount: acc.noneCount,
      billedRevenueAmount: billedRevenue.toFixed(4),
      unbilledWipAmount: unbilledWip.toFixed(4),
      recognizedRevenueAmount: recognizedRevenue.toFixed(4),
      laborCostAmount: laborCost.toFixed(4),
      directExpenseAmount: directExpense.toFixed(4),
      materialCostAmount: materialCost.toFixed(4),
      totalCostAmount: totalCost.toFixed(4),
      netProfitAmount: netProfit.toFixed(4),
      netMarginPct,
      marginHealth,
      totalLoggedMinutes: acc.totalLoggedMinutes,
      billableLoggedMinutes: acc.billableLoggedMinutes,
      nonBillableLoggedMinutes: acc.nonBillableLoggedMinutes,
      totalLoggedHours: formatHours(acc.totalLoggedMinutes),
      billableLoggedHours: formatHours(acc.billableLoggedMinutes),
      nonBillableLoggedHours: formatHours(acc.nonBillableLoggedMinutes),
      effectiveHourlyRate: computeEffectiveHourlyRate(recognizedRevenue, acc.totalLoggedMinutes, currency),
    });
  }

  const clients: PortfolioProfitabilityClientRollup[] = [...clientMap.values()].map((entry) => {
    const acc = entry.acc;
    const billedRevenue = acc.billedRevenue.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const unbilledWip = acc.unbilledWip.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const recognizedRevenue = acc.recognizedRevenue.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const laborCost = acc.laborCost.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const directExpense = acc.directExpense.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const materialCost = acc.materialCost.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const totalCost = acc.totalCost.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const netProfit = acc.netProfit.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const { netMarginPct, marginHealth } = computeNetMarginAndHealth(recognizedRevenue, totalCost, netProfit);

    return {
      clientPartyId: entry.clientPartyId,
      clientPartyName: entry.clientPartyName,
      currency: entry.currency,
      projectCount: acc.projectCount,
      billedRevenueAmount: billedRevenue.toFixed(4),
      unbilledWipAmount: unbilledWip.toFixed(4),
      recognizedRevenueAmount: recognizedRevenue.toFixed(4),
      laborCostAmount: laborCost.toFixed(4),
      directExpenseAmount: directExpense.toFixed(4),
      materialCostAmount: materialCost.toFixed(4),
      totalCostAmount: totalCost.toFixed(4),
      netProfitAmount: netProfit.toFixed(4),
      netMarginPct,
      marginHealth,
      totalLoggedMinutes: acc.totalLoggedMinutes,
      billableLoggedMinutes: acc.billableLoggedMinutes,
      nonBillableLoggedMinutes: acc.nonBillableLoggedMinutes,
      totalLoggedHours: formatHours(acc.totalLoggedMinutes),
      billableLoggedHours: formatHours(acc.billableLoggedMinutes),
      nonBillableLoggedHours: formatHours(acc.nonBillableLoggedMinutes),
      effectiveHourlyRate: computeEffectiveHourlyRate(recognizedRevenue, acc.totalLoggedMinutes, entry.currency),
    };
  });

  clients.sort(
    (a, b) =>
      currencyRank(a.currency) - currencyRank(b.currency) ||
      compareDecimalDesc(a.recognizedRevenueAmount, b.recognizedRevenueAmount) ||
      (a.clientPartyId === null ? 1 : 0) - (b.clientPartyId === null ? 1 : 0) ||
      (a.clientPartyName ?? '').localeCompare(b.clientPartyName ?? '') ||
      (a.clientPartyId ?? '').localeCompare(b.clientPartyId ?? ''),
  );

  const sortBy = options?.sortBy ?? 'revenue_desc';
  rows.sort((a, b) => {
    if (sortBy === 'name_asc') {
      return a.projectName.localeCompare(b.projectName) || a.projectId.localeCompare(b.projectId);
    }
    if (sortBy === 'margin_asc') {
      return (
        marginHealthRiskRank(a.marginHealth) - marginHealthRiskRank(b.marginHealth) ||
        compareOptionalDecimalAsc(a.netMarginPct, b.netMarginPct) ||
        currencyRank(a.currency) - currencyRank(b.currency) ||
        a.projectName.localeCompare(b.projectName) ||
        a.projectId.localeCompare(b.projectId)
      );
    }
    if (sortBy === 'margin_desc') {
      return (
        compareOptionalDecimalDesc(a.netMarginPct, b.netMarginPct) ||
        currencyRank(a.currency) - currencyRank(b.currency) ||
        a.projectName.localeCompare(b.projectName) ||
        a.projectId.localeCompare(b.projectId)
      );
    }
    if (sortBy === 'profit_desc') {
      return (
        currencyRank(a.currency) - currencyRank(b.currency) ||
        compareDecimalDesc(a.netProfitAmount, b.netProfitAmount) ||
        a.projectName.localeCompare(b.projectName) ||
        a.projectId.localeCompare(b.projectId)
      );
    }
    return (
      currencyRank(a.currency) - currencyRank(b.currency) ||
      compareDecimalDesc(a.recognizedRevenueAmount, b.recognizedRevenueAmount) ||
      a.projectName.localeCompare(b.projectName) ||
      a.projectId.localeCompare(b.projectId)
    );
  });

  return {
    totalsByCurrency,
    clients,
    projects: rows,
  };
}

function parseIsoCalendarDateUtcMs(raw: string): number {
  const m = ISO_DATE_RE.exec(raw.trim());
  if (!m) {
    throw new Error(`date must be YYYY-MM-DD: ${raw}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) {
    throw new Error(`date has invalid month: ${raw}`);
  }
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > maxDay) {
    throw new Error(`date has invalid day: ${raw}`);
  }
  return Date.UTC(year, month - 1, day);
}

function formatUtcMsIso(utcMs: number): string {
  const d = new Date(utcMs);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isWorkingNonHolidayUtcDate(
  isoDate: string,
  utcMs: number,
  holidayByDate: ReadonlyMap<string, ProjectUtilizationHolidayInput>,
  fromOn: string,
  toOn: string,
): boolean {
  const entry = holidayByDate.get(isoDate);
  if (entry?.kind === 'holiday') return false;
  if (entry?.kind === 'compensatory_workday') return true;
  const dow = new Date(utcMs).getUTCDay();
  if (dow < 1 || dow > 5) return false;
  if (isoDate < fromOn || isoDate > toOn) {
    return !isVietnamPublicHoliday(isoDate);
  }
  return true;
}

function countLeaveWorkingDays(
  startOn: string,
  endOn: string,
  holidayByDate: ReadonlyMap<string, ProjectUtilizationHolidayInput>,
  fromOn: string,
  toOn: string,
): number {
  const startMs = parseIsoCalendarDateUtcMs(startOn);
  const endMs = parseIsoCalendarDateUtcMs(endOn);
  if (endMs < startMs) return 0;
  let count = 0;
  let cursorMs = startMs;
  let guard = 0;
  while (cursorMs <= endMs && guard < 366) {
    if (isWorkingNonHolidayUtcDate(formatUtcMsIso(cursorMs), cursorMs, holidayByDate, fromOn, toOn)) {
      count += 1;
    }
    cursorMs += MS_PER_DAY;
    guard += 1;
  }
  return count;
}

function parsePositiveLeaveDays(raw: string): DecimalValue | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new Decimal(trimmed);
    return parsed.isFinite() && parsed.greaterThan(ZERO) ? parsed : null;
  } catch {
    return null;
  }
}

function classifyUtilizationStatus(
  availableCapacityMinutes: number,
  totalUtilizationPctDec: DecimalValue | null,
): ProjectUtilizationStatus {
  if (availableCapacityMinutes <= 0 || totalUtilizationPctDec === null) {
    return 'no_capacity';
  }
  if (totalUtilizationPctDec.greaterThan(HIGH_MAX)) {
    return 'overloaded';
  }
  if (totalUtilizationPctDec.greaterThanOrEqualTo(OPTIMAL_MAX)) {
    return 'high';
  }
  if (totalUtilizationPctDec.greaterThanOrEqualTo(UNDERUTILIZED_MAX)) {
    return 'optimal';
  }
  return 'underutilized';
}

function computeUtilizationPercentages(
  availableCapacityMinutes: number,
  totalLoggedMinutes: number,
  billableLoggedMinutes: number,
): {
  billableUtilizationPct: string | null;
  totalUtilizationPct: string | null;
  billableRatioPct: string | null;
  status: ProjectUtilizationStatus;
} {
  const safeCap = safeNonNegativeInt(availableCapacityMinutes);
  const safeTotal = safeNonNegativeInt(totalLoggedMinutes);
  const safeBillable = safeNonNegativeInt(billableLoggedMinutes);

  const billableRatioPct =
    safeTotal > 0
      ? new Decimal(safeBillable)
          .mul(HUNDRED)
          .div(new Decimal(safeTotal))
          .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
          .toFixed(1)
      : null;

  if (safeCap <= 0) {
    return {
      billableUtilizationPct: null,
      totalUtilizationPct: null,
      billableRatioPct,
      status: 'no_capacity',
    };
  }

  const capDec = new Decimal(safeCap);
  const billablePctDec = new Decimal(safeBillable)
    .mul(HUNDRED)
    .div(capDec)
    .toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
  const totalPctDec = new Decimal(safeTotal)
    .mul(HUNDRED)
    .div(capDec)
    .toDecimalPlaces(1, Decimal.ROUND_HALF_UP);

  return {
    billableUtilizationPct: billablePctDec.toFixed(1),
    totalUtilizationPct: totalPctDec.toFixed(1),
    billableRatioPct,
    status: classifyUtilizationStatus(safeCap, totalPctDec),
  };
}

/**
 * Computes deterministic team & per-member utilization across a VN calendar range (strictly <= 90 days),
 * subtracting public holidays and overlapping weekday non-holiday approved leave days (preserving single-day
 * fractional leaves via decimal.js). Contains zero financial fields.
 */
export function computePortfolioUtilization(
  input: PortfolioUtilizationCalculationInput,
): PortfolioUtilizationCalculationResult {
  const fromMs = parseIsoCalendarDateUtcMs(input.fromOn);
  const toMs = parseIsoCalendarDateUtcMs(input.toOn);
  if (toMs < fromMs) {
    throw new Error(`toOn (${input.toOn}) must be on or after fromOn (${input.fromOn})`);
  }
  const calendarDays = Math.round((toMs - fromMs) / MS_PER_DAY) + 1;
  if (calendarDays > PROJECT_UTILIZATION_MAX_DAYS) {
    throw new Error(
      `utilization range must be at most ${PROJECT_UTILIZATION_MAX_DAYS} calendar days (got ${calendarDays})`,
    );
  }

  const holidayByDate = new Map<string, ProjectUtilizationHolidayInput>();
  for (const h of input.holidays ?? []) {
    holidayByDate.set(h.date, h);
  }

  const workingNonHolidayDates: string[] = [];
  const holidayDates: string[] = [];

  for (let cursorMs = fromMs; cursorMs <= toMs; cursorMs += MS_PER_DAY) {
    const iso = formatUtcMsIso(cursorMs);
    const dow = new Date(cursorMs).getUTCDay();
    const entry = holidayByDate.get(iso);
    if (dow >= 1 && dow <= 5) {
      if (entry?.kind === 'holiday') {
        holidayDates.push(iso);
      } else {
        workingNonHolidayDates.push(iso);
      }
    } else if (entry?.kind === 'compensatory_workday') {
      workingNonHolidayDates.push(iso);
    }
  }

  const workingDaysInRange = workingNonHolidayDates.length;
  const workingDaysDec = new Decimal(workingDaysInRange);

  let teamGrossCapMin = 0;
  let teamAvailCapMin = 0;
  let teamTotalLoggedMin = 0;
  let teamBillableLoggedMin = 0;
  let teamNonBillableLoggedMin = 0;
  let overloadedCount = 0;
  let highCount = 0;
  let optimalCount = 0;
  let underutilizedCount = 0;
  let noCapacityCount = 0;

  const memberRows: ProjectUtilizationMemberRow[] = input.members.map((member) => {
    const weeklyCapMinutes =
      Number.isFinite(member.weeklyMinutes) && member.weeklyMinutes >= 0
        ? Math.trunc(member.weeklyMinutes)
        : PROJECT_UTILIZATION_DEFAULT_WEEKLY_MINUTES;
    const dailyCapMinutesDec = new Decimal(weeklyCapMinutes).div(FIVE);

    const leaveDateSet = new Set<string>();
    let rawLeaveDaysDec: DecimalValue = ZERO;

    for (const leave of member.leaves) {
      if (leave.endOn < leave.startOn) continue;
      const overlapWorkDates = workingNonHolidayDates.filter(
        (d) => d >= leave.startOn && d <= leave.endOn,
      );
      if (overlapWorkDates.length === 0) continue;
      for (const d of overlapWorkDates) leaveDateSet.add(d);

      const overlapDec = new Decimal(overlapWorkDates.length);
      const parsedDays = parsePositiveLeaveDays(leave.days);
      if (parsedDays === null) {
        rawLeaveDaysDec = rawLeaveDaysDec.plus(overlapDec);
        continue;
      }
      const totalLeaveWorkDates = countLeaveWorkingDays(
        leave.startOn,
        leave.endOn,
        holidayByDate,
        input.fromOn,
        input.toOn,
      );
      if (totalLeaveWorkDates <= 0) continue;
      const totalDec = new Decimal(totalLeaveWorkDates);
      if (parsedDays.greaterThanOrEqualTo(totalDec)) {
        rawLeaveDaysDec = rawLeaveDaysDec.plus(overlapDec);
      } else if (overlapWorkDates.length === totalLeaveWorkDates) {
        rawLeaveDaysDec = rawLeaveDaysDec.plus(parsedDays);
      } else {
        rawLeaveDaysDec = rawLeaveDaysDec.plus(parsedDays.mul(overlapDec).div(totalDec));
      }
    }

    const leaveDates = [...leaveDateSet].sort();
    const clampedLeaveDaysDec = Decimal.max(
      ZERO,
      Decimal.min(workingDaysDec, new Decimal(leaveDates.length), rawLeaveDaysDec),
    ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const availableWorkingDaysDec = Decimal.max(ZERO, workingDaysDec.minus(clampedLeaveDaysDec)).toDecimalPlaces(
      2,
      Decimal.ROUND_HALF_UP,
    );

    const grossCapDec = workingDaysDec.mul(dailyCapMinutesDec);
    const grossCapacityMinutes = grossCapDec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
    const availableCapacityMinutes = Decimal.max(
      ZERO,
      grossCapDec.minus(clampedLeaveDaysDec.mul(dailyCapMinutesDec)),
    )
      .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
      .toNumber();

    const totalLoggedMinutes = safeNonNegativeInt(member.totalLoggedMinutes);
    const billableLoggedMinutes = safeNonNegativeInt(member.billableLoggedMinutes);
    const nonBillableLoggedMinutes = safeNonNegativeInt(member.nonBillableLoggedMinutes);

    const pcts = computeUtilizationPercentages(
      availableCapacityMinutes,
      totalLoggedMinutes,
      billableLoggedMinutes,
    );

    teamGrossCapMin += grossCapacityMinutes;
    teamAvailCapMin += availableCapacityMinutes;
    teamTotalLoggedMin += totalLoggedMinutes;
    teamBillableLoggedMin += billableLoggedMinutes;
    teamNonBillableLoggedMin += nonBillableLoggedMinutes;

    if (pcts.status === 'overloaded') overloadedCount += 1;
    else if (pcts.status === 'high') highCount += 1;
    else if (pcts.status === 'optimal') optimalCount += 1;
    else if (pcts.status === 'underutilized') underutilizedCount += 1;
    else noCapacityCount += 1;

    const projectBreakdown: ProjectUtilizationProjectBreakdownRow[] = member.projectBreakdown
      .map((pb) => {
        const tMin = safeNonNegativeInt(pb.totalMinutes);
        const bMin = safeNonNegativeInt(pb.billableMinutes);
        const nbMin = safeNonNegativeInt(pb.nonBillableMinutes);
        return {
          projectId: pb.projectId,
          projectName: pb.projectName,
          totalMinutes: tMin,
          billableMinutes: bMin,
          nonBillableMinutes: nbMin,
          totalHours: formatHours(tMin),
          billableHours: formatHours(bMin),
        };
      })
      .sort(
        (a, b) =>
          b.totalMinutes - a.totalMinutes ||
          a.projectName.localeCompare(b.projectName) ||
          a.projectId.localeCompare(b.projectId),
      );

    return {
      userId: member.userId,
      role: member.role,
      displayName: member.displayName,
      email: member.email,
      weeklyCapacityMinutes: weeklyCapMinutes,
      hasCapacityOverride: member.hasCapacityOverride,
      workingDaysInRange,
      leaveDays: clampedLeaveDaysDec.toFixed(2),
      leaveDates,
      availableWorkingDays: availableWorkingDaysDec.toFixed(2),
      grossCapacityMinutes,
      availableCapacityMinutes,
      grossCapacityHours: formatHours(grossCapacityMinutes),
      availableCapacityHours: formatHours(availableCapacityMinutes),
      totalLoggedMinutes,
      billableLoggedMinutes,
      nonBillableLoggedMinutes,
      totalLoggedHours: formatHours(totalLoggedMinutes),
      billableLoggedHours: formatHours(billableLoggedMinutes),
      nonBillableLoggedHours: formatHours(nonBillableLoggedMinutes),
      billableUtilizationPct: pcts.billableUtilizationPct,
      totalUtilizationPct: pcts.totalUtilizationPct,
      billableRatioPct: pcts.billableRatioPct,
      status: pcts.status,
      projectBreakdown,
    };
  });

  memberRows.sort(
    (a, b) =>
      compareOptionalDecimalDesc(a.totalUtilizationPct, b.totalUtilizationPct) ||
      b.totalLoggedMinutes - a.totalLoggedMinutes ||
      (a.displayName ?? a.email ?? a.userId).localeCompare(b.displayName ?? b.email ?? b.userId) ||
      a.userId.localeCompare(b.userId),
  );

  const teamPcts = computeUtilizationPercentages(
    teamAvailCapMin,
    teamTotalLoggedMin,
    teamBillableLoggedMin,
  );

  return {
    workingDaysInRange,
    holidayDays: holidayDates.length,
    holidayDates,
    teamTotals: {
      memberCount: memberRows.length,
      grossCapacityMinutes: teamGrossCapMin,
      availableCapacityMinutes: teamAvailCapMin,
      grossCapacityHours: formatHours(teamGrossCapMin),
      availableCapacityHours: formatHours(teamAvailCapMin),
      totalLoggedMinutes: teamTotalLoggedMin,
      billableLoggedMinutes: teamBillableLoggedMin,
      nonBillableLoggedMinutes: teamNonBillableLoggedMin,
      totalLoggedHours: formatHours(teamTotalLoggedMin),
      billableLoggedHours: formatHours(teamBillableLoggedMin),
      nonBillableLoggedHours: formatHours(teamNonBillableLoggedMin),
      billableUtilizationPct: teamPcts.billableUtilizationPct,
      totalUtilizationPct: teamPcts.totalUtilizationPct,
      billableRatioPct: teamPcts.billableRatioPct,
      status: teamPcts.status,
      overloadedCount,
      highCount,
      optimalCount,
      underutilizedCount,
      noCapacityCount,
    },
    members: memberRows,
  };
}
