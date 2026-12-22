// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic decimal.js project budget vs actual burn calculator (Wave 17B Slice 1, Refs #8346, Refs #8338).
// All money, hours, and burn-percentage arithmetic goes through decimal.js (never JS floating-point math).
import { Decimal, money, type DecimalValue } from './money.ts';

export type ProjectBudgetBillingMode = 'fixed_fee' | 'time_and_materials' | 'retainer';
export type ProjectBudgetCurrencyCode = 'VND' | 'USD' | 'EUR';
export type ProjectBudgetBurnStatus = 'none' | 'healthy' | 'warning_80' | 'over_100';

export const PROJECT_BUDGET_WARN_THRESHOLD_PCT = '80';
export const PROJECT_BUDGET_OVER_THRESHOLD_PCT = '100';

export interface ProjectBudgetConfigInput {
  billingMode: ProjectBudgetBillingMode | null;
  budgetAmount: string | null;
  budgetCurrency?: ProjectBudgetCurrencyCode | null | undefined;
  budgetHours: string | null;
}

export interface ProjectBudgetTimeEntryInput {
  durationMinutes: number | null;
  billable: boolean;
  hourlyRate: string | null;
}

export interface ProjectBudgetAggregatedTotalsInput {
  billableMinutes: number;
  spentAmount: string;
  invoicedAmount?: string | null | undefined;
}

export interface ProjectBudgetSummaryValue {
  billingMode: ProjectBudgetBillingMode | null;
  currency: ProjectBudgetCurrencyCode;
  budgetAmount: string | null;
  spentAmount: string;
  unbilledAmount: string;
  remainingAmount: string | null;
  burnPct: string | null;
  budgetHours: string | null;
  hoursUsed: string;
  remainingHours: string | null;
  hoursBurnPct: string | null;
  status: ProjectBudgetBurnStatus;
  hasBudget: boolean;
}

const ZERO = new Decimal(0);
const SIXTY = new Decimal(60);
const HUNDRED = new Decimal(100);
const WARN_PCT = new Decimal(PROJECT_BUDGET_WARN_THRESHOLD_PCT);
const OVER_PCT = new Decimal(PROJECT_BUDGET_OVER_THRESHOLD_PCT);

function parseOptionalNonNegative(value: string | null | undefined): DecimalValue | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  const parsed = money(value);
  if (parsed.isNegative()) {
    throw new Error(`budget value must be non-negative: ${value}`);
  }
  return parsed;
}

function resolveCurrency(currency: ProjectBudgetCurrencyCode | null | undefined): ProjectBudgetCurrencyCode {
  if (currency === 'USD' || currency === 'EUR' || currency === 'VND') return currency;
  return 'VND';
}

function resolveBurnStatus(
  amountBurnRaw: DecimalValue | null,
  hoursBurnRaw: DecimalValue | null,
): ProjectBudgetBurnStatus {
  if (amountBurnRaw === null && hoursBurnRaw === null) return 'none';
  if (
    (amountBurnRaw !== null && amountBurnRaw.greaterThanOrEqualTo(OVER_PCT)) ||
    (hoursBurnRaw !== null && hoursBurnRaw.greaterThanOrEqualTo(OVER_PCT))
  ) {
    return 'over_100';
  }
  if (
    (amountBurnRaw !== null && amountBurnRaw.greaterThanOrEqualTo(WARN_PCT)) ||
    (hoursBurnRaw !== null && hoursBurnRaw.greaterThanOrEqualTo(WARN_PCT))
  ) {
    return 'warning_80';
  }
  return 'healthy';
}

/**
 * Computes exact project budget burn metrics from pre-aggregated billable minutes and spent amount.
 * Used by both SQL-aggregated queries (projectGet, projectBoard, projectTimeSummary, projects.today)
 * and `computeProjectBudgetSummary`.
 */
export function computeProjectBudgetSummaryFromTotals(
  config: ProjectBudgetConfigInput,
  totals: ProjectBudgetAggregatedTotalsInput,
): ProjectBudgetSummaryValue {
  const currency = resolveCurrency(config.budgetCurrency);
  const budgetAmountDec = parseOptionalNonNegative(config.budgetAmount);
  const budgetHoursDec = parseOptionalNonNegative(config.budgetHours);

  const safeMinutes = Number.isFinite(totals.billableMinutes) && totals.billableMinutes > 0
    ? new Decimal(Math.trunc(totals.billableMinutes))
    : ZERO;
  const spentDec = parseOptionalNonNegative(totals.spentAmount) ?? ZERO;
  const invoicedDec = parseOptionalNonNegative(totals.invoicedAmount) ?? ZERO;
  const unbilledDec = spentDec.greaterThan(invoicedDec) ? spentDec.minus(invoicedDec) : ZERO;

  const hoursUsedRaw = safeMinutes.div(SIXTY);
  const hoursUsedRounded = hoursUsedRaw.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  let remainingAmount: string | null = null;
  let amountBurnRaw: DecimalValue | null = null;
  let burnPct: string | null = null;
  if (budgetAmountDec !== null) {
    remainingAmount = budgetAmountDec.minus(spentDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    if (budgetAmountDec.greaterThan(ZERO)) {
      amountBurnRaw = spentDec.mul(HUNDRED).div(budgetAmountDec);
      burnPct = amountBurnRaw.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
    }
  }

  let remainingHours: string | null = null;
  let hoursBurnRaw: DecimalValue | null = null;
  let hoursBurnPct: string | null = null;
  if (budgetHoursDec !== null) {
    remainingHours = budgetHoursDec.minus(hoursUsedRaw).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    if (budgetHoursDec.greaterThan(ZERO)) {
      hoursBurnRaw = hoursUsedRaw.mul(HUNDRED).div(budgetHoursDec);
      hoursBurnPct = hoursBurnRaw.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
    }
  }

  const hasBudget =
    config.billingMode !== null || budgetAmountDec !== null || budgetHoursDec !== null;

  return {
    billingMode: config.billingMode,
    currency,
    budgetAmount: budgetAmountDec === null ? null : budgetAmountDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    spentAmount: spentDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    unbilledAmount: unbilledDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    remainingAmount,
    burnPct,
    budgetHours: budgetHoursDec === null ? null : budgetHoursDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    hoursUsed: hoursUsedRounded.toFixed(2),
    remainingHours,
    hoursBurnPct,
    status: resolveBurnStatus(amountBurnRaw, hoursBurnRaw),
    hasBudget,
  };
}

/**
 * Pure decimal.js project budget summary computed directly from time entries.
 * Only completed billable entries (`billable === true`, `durationMinutes > 0`) contribute to billable hours
 * and billable spent amount; each entry's billable amount is rounded HALF_UP to 2 decimal places before summing,
 * matching PostgreSQL `round((duration_minutes::numeric * hourly_rate) / 60, 2)` and `computeTimeBillableAmount`.
 */
export function computeProjectBudgetSummary(
  config: ProjectBudgetConfigInput,
  entries: ReadonlyArray<ProjectBudgetTimeEntryInput>,
  options?: { invoicedAmount?: string | null | undefined },
): ProjectBudgetSummaryValue {
  let billableMinutes = 0;
  let spentDec: DecimalValue = ZERO;

  for (const entry of entries) {
    if (!entry.billable || entry.durationMinutes === null || entry.durationMinutes <= 0) continue;
    const mins = Math.trunc(entry.durationMinutes);
    billableMinutes += mins;
    if (entry.hourlyRate !== null && entry.hourlyRate.trim() !== '') {
      const rateDec = parseOptionalNonNegative(entry.hourlyRate);
      if (rateDec !== null) {
        const entryAmount = new Decimal(mins)
          .mul(rateDec)
          .div(SIXTY)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        spentDec = spentDec.plus(entryAmount);
      }
    }
  }

  return computeProjectBudgetSummaryFromTotals(config, {
    billableMinutes,
    spentAmount: spentDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    invoicedAmount: options?.invoicedAmount,
  });
}

/**
 * Returns the highest applicable burn percentage as a floored integer string (e.g. '80', '100', '125')
 * for deterministic Today nudges (`>= 80` for warning_80, `>= 100` for over_100), or null when no threshold is active.
 */
export function effectiveProjectBudgetBurnFloorInt(
  summary: Pick<ProjectBudgetSummaryValue, 'burnPct' | 'hoursBurnPct' | 'status'>,
): number | null {
  const candidates: DecimalValue[] = [];
  if (summary.burnPct !== null) candidates.push(money(summary.burnPct));
  if (summary.hoursBurnPct !== null) candidates.push(money(summary.hoursBurnPct));
  if (candidates.length === 0) return null;
  let max = candidates[0]!;
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i]!.greaterThan(max)) max = candidates[i]!;
  }
  const floored = Number(max.toDecimalPlaces(0, Decimal.ROUND_DOWN).toFixed(0));
  if (summary.status === 'warning_80') {
    return Math.min(99, Math.max(80, floored));
  }
  if (summary.status === 'over_100') {
    return Math.max(100, floored);
  }
  return floored;
}

export type ProjectMarginHealthStatus = 'none' | 'healthy' | 'thin' | 'negative';
export type ProjectCostAlertTier = 'none' | 'warning_80' | 'over_100';

export const PROJECT_MARGIN_THIN_THRESHOLD_PCT = '20';
const THIN_PCT = new Decimal(PROJECT_MARGIN_THIN_THRESHOLD_PCT);

export interface ProjectMarginConfigInput {
  budgetAmount: string | null;
  budgetCurrency?: ProjectBudgetCurrencyCode | null | undefined;
  defaultHourlyCostRate?: string | null | undefined;
}

export interface ProjectMarginTimeEntryInput {
  durationMinutes: number | null;
  costRate?: string | null | undefined;
  startedAt?: string | null | undefined;
}

export interface ProjectMarginExpenseInput {
  amount: string;
  billable: boolean;
  billedAt?: string | null | undefined;
  incurredOn?: string | null | undefined;
}

export interface ProjectMarginMaterialInput {
  quantity: string;
  returnedQuantity?: string | null | undefined;
  unitCost: string;
  issuedOn?: string | null | undefined;
  provisional?: boolean | undefined;
  status?: 'issued' | 'partially_returned' | 'fully_returned' | 'voided' | undefined;
}

export interface ProjectMarginAggregatedTotalsInput {
  laborMinutesTotal: number;
  laborCostAmount: string;
  expenseTotalAmount: string;
  billableExpenseAmount?: string | null | undefined;
  unbilledExpenseAmount?: string | null | undefined;
  expenseCount?: number | undefined;
  hasExplicitCostRate?: boolean | undefined;
  trailing28dCostAmount?: string | null | undefined;
  activeWeeksInTrailingWindow?: number | null | undefined;
  openAdvanceAmount?: string | null | undefined;
  openAdvanceCount?: number | undefined;
  materialCostAmount?: string | null | undefined;
  materialIssueCount?: number | undefined;
  hasProvisionalMaterialCost?: boolean | undefined;
}

export interface ProjectMarginSummaryValue {
  currency: ProjectBudgetCurrencyCode;
  defaultHourlyCostRate: string | null;
  budgetAmount: string | null;
  laborMinutesTotal: number;
  laborHoursTotal: string;
  laborCostAmount: string;
  expenseTotalAmount: string;
  billableExpenseAmount: string;
  unbilledExpenseAmount: string;
  expenseCount: number;
  materialCostAmount: string;
  materialIssueCount: number;
  hasProvisionalMaterialCost: boolean;
  totalActualCostAmount: string;
  openAdvanceAmount: string;
  openAdvanceCount: number;
  committedExposureAmount: string;
  grossMarginAmount: string | null;
  grossMarginPct: string | null;
  costBurnPct: string | null;
  costAlertTier: ProjectCostAlertTier;
  marginStatus: ProjectMarginHealthStatus;
  weeklyBurnRateAmount: string;
  estimatedRunwayWeeks: string | null;
  hasCostData: boolean;
}

function resolveMarginStatus(
  budgetAmountDec: DecimalValue | null,
  grossMarginRaw: DecimalValue | null,
  grossMarginPctRaw: DecimalValue | null,
): ProjectMarginHealthStatus {
  if (budgetAmountDec === null || budgetAmountDec.lessThanOrEqualTo(ZERO) || grossMarginRaw === null || grossMarginPctRaw === null) {
    return 'none';
  }
  if (grossMarginRaw.isNegative()) return 'negative';
  if (grossMarginPctRaw.lessThan(THIN_PCT)) return 'thin';
  return 'healthy';
}

function resolveCostAlertTier(costBurnRaw: DecimalValue | null): ProjectCostAlertTier {
  if (costBurnRaw === null) return 'none';
  if (costBurnRaw.greaterThanOrEqualTo(OVER_PCT)) return 'over_100';
  if (costBurnRaw.greaterThanOrEqualTo(WARN_PCT)) return 'warning_80';
  return 'none';
}

function vnTodayFromMs(ms: number): string {
  const vnDate = new Date(ms + 7 * 60 * 60 * 1000);
  const y = vnDate.getUTCFullYear();
  const m = String(vnDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vnDate.getUTCDate()).padStart(2, '0');
  return `${String(y).padStart(4, '0')}-${m}-${d}`;
}

function shiftCalendarDate(isoDate: string, deltaDays: number): string {
  const [yStr, mStr, dStr] = isoDate.split('-');
  const dt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + deltaDays));
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Computes exact project actual cost, gross margin, weekly burn rate, and remaining runway
 * from pre-aggregated SQL totals using decimal.js (NUMERIC(18,4) precision).
 */
export function computeProjectMarginSummaryFromTotals(
  config: ProjectMarginConfigInput,
  totals: ProjectMarginAggregatedTotalsInput,
): ProjectMarginSummaryValue {
  const currency = resolveCurrency(config.budgetCurrency);
  const budgetAmountDec = parseOptionalNonNegative(config.budgetAmount);
  const defaultRateDec = parseOptionalNonNegative(config.defaultHourlyCostRate);

  const laborMinutesTotal =
    Number.isFinite(totals.laborMinutesTotal) && totals.laborMinutesTotal > 0
      ? Math.trunc(totals.laborMinutesTotal)
      : 0;
  const laborHoursTotal = new Decimal(laborMinutesTotal)
    .div(SIXTY)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toFixed(2);

  const laborCostDec = (parseOptionalNonNegative(totals.laborCostAmount) ?? ZERO).toDecimalPlaces(
    4,
    Decimal.ROUND_HALF_UP,
  );
  const expenseTotalDec = (parseOptionalNonNegative(totals.expenseTotalAmount) ?? ZERO).toDecimalPlaces(
    4,
    Decimal.ROUND_HALF_UP,
  );
  const billableExpenseDec = (parseOptionalNonNegative(totals.billableExpenseAmount) ?? ZERO).toDecimalPlaces(
    4,
    Decimal.ROUND_HALF_UP,
  );
  const unbilledExpenseDec = (parseOptionalNonNegative(totals.unbilledExpenseAmount) ?? ZERO).toDecimalPlaces(
    4,
    Decimal.ROUND_HALF_UP,
  );
  const expenseCount =
    totals.expenseCount !== undefined && Number.isFinite(totals.expenseCount) && totals.expenseCount > 0
      ? Math.trunc(totals.expenseCount)
      : 0;
  const materialCostDec = (parseOptionalNonNegative(totals.materialCostAmount) ?? ZERO).toDecimalPlaces(
    4,
    Decimal.ROUND_HALF_UP,
  );
  const materialIssueCount =
    totals.materialIssueCount !== undefined &&
    Number.isFinite(totals.materialIssueCount) &&
    totals.materialIssueCount > 0
      ? Math.trunc(totals.materialIssueCount)
      : 0;
  const hasProvisionalMaterialCost = totals.hasProvisionalMaterialCost === true;
  const openAdvanceDec = (parseOptionalNonNegative(totals.openAdvanceAmount) ?? ZERO).toDecimalPlaces(
    4,
    Decimal.ROUND_HALF_UP,
  );
  const openAdvanceCount =
    totals.openAdvanceCount !== undefined &&
    Number.isFinite(totals.openAdvanceCount) &&
    totals.openAdvanceCount > 0
      ? Math.trunc(totals.openAdvanceCount)
      : 0;

  const totalActualCostDec = laborCostDec
    .plus(expenseTotalDec)
    .plus(materialCostDec)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const committedExposureDec = totalActualCostDec
    .plus(openAdvanceDec)
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

  let grossMarginRaw: DecimalValue | null = null;
  let grossMarginAmount: string | null = null;
  let grossMarginPctRaw: DecimalValue | null = null;
  let grossMarginPct: string | null = null;
  let costBurnRaw: DecimalValue | null = null;
  let costBurnPct: string | null = null;

  if (budgetAmountDec !== null) {
    grossMarginRaw = budgetAmountDec.minus(totalActualCostDec);
    grossMarginAmount = grossMarginRaw.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
    if (budgetAmountDec.greaterThan(ZERO)) {
      grossMarginPctRaw = grossMarginRaw.mul(HUNDRED).div(budgetAmountDec);
      grossMarginPct = grossMarginPctRaw.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
      costBurnRaw = totalActualCostDec.mul(HUNDRED).div(budgetAmountDec);
      costBurnPct = costBurnRaw.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
    }
  }

  const trailing28dDec = parseOptionalNonNegative(totals.trailing28dCostAmount) ?? ZERO;
  const rawWeeks = totals.activeWeeksInTrailingWindow ?? 4;
  const activeWeeks = Math.min(4, Math.max(1, Number.isFinite(rawWeeks) ? Math.trunc(rawWeeks) : 4));
  const weeklyBurnRateDec = trailing28dDec.greaterThan(ZERO)
    ? trailing28dDec.div(new Decimal(activeWeeks)).toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
    : ZERO;

  let estimatedRunwayWeeks: string | null = null;
  if (budgetAmountDec !== null && grossMarginRaw !== null && weeklyBurnRateDec.greaterThan(ZERO)) {
    if (grossMarginRaw.lessThanOrEqualTo(ZERO)) {
      estimatedRunwayWeeks = '0.0';
    } else {
      estimatedRunwayWeeks = grossMarginRaw
        .div(weeklyBurnRateDec)
        .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
        .toFixed(1);
    }
  }

  const hasCostData =
    defaultRateDec !== null ||
    totals.hasExplicitCostRate === true ||
    expenseCount > 0 ||
    materialIssueCount > 0 ||
    totalActualCostDec.greaterThan(ZERO);

  return {
    currency,
    defaultHourlyCostRate:
      defaultRateDec === null ? null : defaultRateDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
    budgetAmount:
      budgetAmountDec === null ? null : budgetAmountDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    laborMinutesTotal,
    laborHoursTotal,
    laborCostAmount: laborCostDec.toFixed(4),
    expenseTotalAmount: expenseTotalDec.toFixed(4),
    billableExpenseAmount: billableExpenseDec.toFixed(4),
    unbilledExpenseAmount: unbilledExpenseDec.toFixed(4),
    expenseCount,
    materialCostAmount: materialCostDec.toFixed(4),
    materialIssueCount,
    hasProvisionalMaterialCost,
    totalActualCostAmount: totalActualCostDec.toFixed(4),
    openAdvanceAmount: openAdvanceDec.toFixed(4),
    openAdvanceCount,
    committedExposureAmount: committedExposureDec.toFixed(4),
    grossMarginAmount,
    grossMarginPct,
    costBurnPct,
    costAlertTier: resolveCostAlertTier(costBurnRaw),
    marginStatus: hasCostData ? resolveMarginStatus(budgetAmountDec, grossMarginRaw, grossMarginPctRaw) : 'none',
    weeklyBurnRateAmount: weeklyBurnRateDec.toFixed(4),
    estimatedRunwayWeeks,
    hasCostData,
  };
}

/**
 * Pure decimal.js project cost, margin, burn-rate, and runway calculator over time entries and expenses.
 * Includes BOTH billable and non-billable completed time entries using COALESCE(entry.costRate, defaultHourlyCostRate, 0).
 */
export function computeProjectMarginSummary(
  config: ProjectMarginConfigInput,
  entries: ReadonlyArray<ProjectMarginTimeEntryInput>,
  expenses: ReadonlyArray<ProjectMarginExpenseInput>,
  options?: {
    nowIso?: string | undefined;
    activeWeeks?: number | undefined;
    materials?: ReadonlyArray<ProjectMarginMaterialInput> | undefined;
  },
): ProjectMarginSummaryValue {
  const defaultRateDec = parseOptionalNonNegative(config.defaultHourlyCostRate) ?? ZERO;
  const nowMs = options?.nowIso ? Date.parse(options.nowIso) : Number.NaN;
  const hasClock = Number.isFinite(nowMs);
  const windowStartMs = hasClock ? nowMs - 28 * 24 * 60 * 60 * 1000 : Number.NaN;
  const todayVn = hasClock ? vnTodayFromMs(nowMs) : null;
  const windowStartDateVn = todayVn !== null ? shiftCalendarDate(todayVn, -27) : null;

  let laborMinutesTotal = 0;
  let laborCostDec: DecimalValue = ZERO;
  let expenseTotalDec: DecimalValue = ZERO;
  let billableExpenseDec: DecimalValue = ZERO;
  let unbilledExpenseDec: DecimalValue = ZERO;
  let materialCostDec: DecimalValue = ZERO;
  let materialIssueCount = 0;
  let hasProvisionalMaterialCost = false;
  let trailing28dCostDec: DecimalValue = ZERO;
  let earliestTrailingActivityMs: number | null = null;
  let expenseCount = 0;
  let hasExplicitCostRate = false;

  for (const entry of entries) {
    if (entry.durationMinutes === null || entry.durationMinutes <= 0) continue;
    const mins = Math.trunc(entry.durationMinutes);
    laborMinutesTotal += mins;
    const parsedEntryRate = parseOptionalNonNegative(entry.costRate);
    if (parsedEntryRate !== null) {
      hasExplicitCostRate = true;
    }
    const rateDec = parsedEntryRate ?? defaultRateDec;
    const entryCost = new Decimal(mins)
      .mul(rateDec)
      .div(SIXTY)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    laborCostDec = laborCostDec.plus(entryCost);

    if (entryCost.greaterThan(ZERO)) {
      if (!hasClock) {
        trailing28dCostDec = trailing28dCostDec.plus(entryCost);
      } else if (entry.startedAt) {
        const startedMs = Date.parse(entry.startedAt);
        if (Number.isFinite(startedMs) && startedMs >= windowStartMs && startedMs <= nowMs) {
          trailing28dCostDec = trailing28dCostDec.plus(entryCost);
          if (earliestTrailingActivityMs === null || startedMs < earliestTrailingActivityMs) {
            earliestTrailingActivityMs = startedMs;
          }
        }
      }
    }
  }

  for (const exp of expenses) {
    const amountDec = parseOptionalNonNegative(exp.amount);
    if (amountDec === null || amountDec.lessThanOrEqualTo(ZERO)) continue;
    const rounded = amountDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    expenseCount += 1;
    expenseTotalDec = expenseTotalDec.plus(rounded);
    if (exp.billable) {
      billableExpenseDec = billableExpenseDec.plus(rounded);
      if (exp.billedAt === null || exp.billedAt === undefined) {
        unbilledExpenseDec = unbilledExpenseDec.plus(rounded);
      }
    }

    if (!hasClock) {
      trailing28dCostDec = trailing28dCostDec.plus(rounded);
    } else if (exp.incurredOn && windowStartDateVn !== null && todayVn !== null) {
      if (exp.incurredOn >= windowStartDateVn && exp.incurredOn <= todayVn) {
        trailing28dCostDec = trailing28dCostDec.plus(rounded);
        const incurredMs = Date.parse(`${exp.incurredOn}T00:00:00+07:00`);
        if (Number.isFinite(incurredMs) && (earliestTrailingActivityMs === null || incurredMs < earliestTrailingActivityMs)) {
          earliestTrailingActivityMs = incurredMs;
        }
      }
    }
  }

  for (const mat of options?.materials ?? []) {
    if (mat.status === 'voided') continue;
    const qtyDec = parseOptionalNonNegative(mat.quantity);
    if (qtyDec === null || qtyDec.lessThanOrEqualTo(ZERO)) continue;
    const returnedDec = parseOptionalNonNegative(mat.returnedQuantity) ?? ZERO;
    const netQtyDec = qtyDec.greaterThan(returnedDec) ? qtyDec.minus(returnedDec) : ZERO;
    const unitCostDec = parseOptionalNonNegative(mat.unitCost) ?? ZERO;
    materialIssueCount += 1;
    if (mat.provisional === true && netQtyDec.greaterThan(ZERO)) {
      hasProvisionalMaterialCost = true;
    }
    const netCost = netQtyDec.mul(unitCostDec).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    materialCostDec = materialCostDec.plus(netCost);

    if (netCost.greaterThan(ZERO)) {
      if (!hasClock) {
        trailing28dCostDec = trailing28dCostDec.plus(netCost);
      } else if (mat.issuedOn && windowStartDateVn !== null && todayVn !== null) {
        if (mat.issuedOn >= windowStartDateVn && mat.issuedOn <= todayVn) {
          trailing28dCostDec = trailing28dCostDec.plus(netCost);
          const issuedMs = Date.parse(`${mat.issuedOn}T00:00:00+07:00`);
          if (Number.isFinite(issuedMs) && (earliestTrailingActivityMs === null || issuedMs < earliestTrailingActivityMs)) {
            earliestTrailingActivityMs = issuedMs;
          }
        }
      }
    }
  }

  let activeWeeksInTrailingWindow = options?.activeWeeks;
  if (activeWeeksInTrailingWindow === undefined) {
    if (hasClock && earliestTrailingActivityMs !== null && trailing28dCostDec.greaterThan(ZERO)) {
      const spanDays = Math.max(1 / 24, (nowMs - earliestTrailingActivityMs) / (24 * 60 * 60 * 1000));
      activeWeeksInTrailingWindow = Math.min(4, Math.max(1, Math.ceil(spanDays / 7)));
    } else {
      activeWeeksInTrailingWindow = 4;
    }
  }

  return computeProjectMarginSummaryFromTotals(config, {
    laborMinutesTotal,
    laborCostAmount: laborCostDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
    expenseTotalAmount: expenseTotalDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
    billableExpenseAmount: billableExpenseDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
    unbilledExpenseAmount: unbilledExpenseDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
    expenseCount,
    materialCostAmount: materialCostDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
    materialIssueCount,
    hasProvisionalMaterialCost,
    hasExplicitCostRate,
    trailing28dCostAmount: trailing28dCostDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
    activeWeeksInTrailingWindow,
  });
}

export type ProjectMilestoneBillingStatusCode =
  | 'none'
  | 'ready_for_acceptance'
  | 'acceptance_sent'
  | 'accepted'
  | 'invoice_proposed'
  | 'invoiced'
  | 'partially_collected'
  | 'collected';

export interface ProjectMilestoneBillingInput {
  status?: 'open' | 'completed' | 'archived' | undefined;
  billableAmount: string | null | undefined;
  billingCurrency?: ProjectBudgetCurrencyCode | null | undefined;
  billingStatus?: ProjectMilestoneBillingStatusCode | null | undefined;
  billingDueOn?: string | null | undefined;
  billedAmount?: string | null | undefined;
  collectedAmount?: string | null | undefined;
}

export interface ProjectMilestoneBillingCurrencyBucket {
  currency: ProjectBudgetCurrencyCode;
  milestoneCount: number;
  plannedBillableAmount: string;
  pendingAcceptanceAmount: string;
  acceptedUnbilledAmount: string;
  billedAmount: string;
  collectedAmount: string;
  cashGapAmount: string;
  collectionPct: string | null;
  overdueCount: number;
  readyForAcceptanceCount: number;
}

export interface ProjectMilestoneBillingSummaryValue {
  hasBillableMilestones: boolean;
  totalBillableMilestones: number;
  overdueCount: number;
  readyForAcceptanceCount: number;
  currencies: ProjectMilestoneBillingCurrencyBucket[];
}

const CURRENCY_ORDER: readonly ProjectBudgetCurrencyCode[] = ['VND', 'USD', 'EUR'];

interface MutableMilestoneBillingBucket {
  milestoneCount: number;
  plannedBillable: DecimalValue;
  pendingAcceptance: DecimalValue;
  acceptedUnbilled: DecimalValue;
  billed: DecimalValue;
  collected: DecimalValue;
  overdueCount: number;
  readyForAcceptanceCount: number;
}

function resolveMilestoneBillingStatus(
  status: ProjectMilestoneBillingStatusCode | null | undefined,
): ProjectMilestoneBillingStatusCode {
  switch (status) {
    case 'ready_for_acceptance':
    case 'acceptance_sent':
    case 'accepted':
    case 'invoice_proposed':
    case 'invoiced':
    case 'partially_collected':
    case 'collected':
      return status;
    default:
      return 'none';
  }
}

/**
 * Computes strictly per-currency milestone cash-loop billing totals using decimal.js (NUMERIC(18,4) precision).
 * Never sums amounts across distinct currencies (VND, USD, EUR stay in isolated buckets).
 */
export function computeProjectMilestoneBillingSummary(
  milestones: ReadonlyArray<ProjectMilestoneBillingInput>,
  options?: { todayIso?: string | undefined; nowIso?: string | undefined },
): ProjectMilestoneBillingSummaryValue {
  let todayVn: string | null = null;
  if (options?.todayIso && /^\d{4}-\d{2}-\d{2}$/.test(options.todayIso)) {
    todayVn = options.todayIso;
  } else if (options?.nowIso) {
    const parsedMs = Date.parse(options.nowIso);
    if (Number.isFinite(parsedMs)) {
      todayVn = vnTodayFromMs(parsedMs);
    }
  } else {
    todayVn = vnTodayFromMs(Date.now());
  }

  const buckets = new Map<ProjectBudgetCurrencyCode, MutableMilestoneBillingBucket>();

  for (const item of milestones) {
    if (item.status === 'archived') continue;
    const billableDec = parseOptionalNonNegative(item.billableAmount);
    if (billableDec === null || billableDec.lessThanOrEqualTo(ZERO)) continue;

    const currency = resolveCurrency(item.billingCurrency);
    const billingStatus = resolveMilestoneBillingStatus(item.billingStatus);
    const roundedBillable = billableDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const parsedBilled = parseOptionalNonNegative(item.billedAmount);
    const parsedCollected = parseOptionalNonNegative(item.collectedAmount);

    let bucket = buckets.get(currency);
    if (!bucket) {
      bucket = {
        milestoneCount: 0,
        plannedBillable: ZERO,
        pendingAcceptance: ZERO,
        acceptedUnbilled: ZERO,
        billed: ZERO,
        collected: ZERO,
        overdueCount: 0,
        readyForAcceptanceCount: 0,
      };
      buckets.set(currency, bucket);
    }

    bucket.milestoneCount += 1;
    bucket.plannedBillable = bucket.plannedBillable.plus(roundedBillable);

    if (billingStatus === 'ready_for_acceptance' || billingStatus === 'acceptance_sent') {
      bucket.pendingAcceptance = bucket.pendingAcceptance.plus(roundedBillable);
    }
    if (billingStatus === 'ready_for_acceptance') {
      bucket.readyForAcceptanceCount += 1;
    }
    if (billingStatus === 'accepted' || billingStatus === 'invoice_proposed') {
      bucket.acceptedUnbilled = bucket.acceptedUnbilled.plus(roundedBillable);
    }

    let effectiveBilled: DecimalValue = ZERO;
    if (
      billingStatus === 'invoiced' ||
      billingStatus === 'partially_collected' ||
      billingStatus === 'collected'
    ) {
      effectiveBilled = (parsedBilled ?? roundedBillable).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    } else if (parsedBilled !== null && parsedBilled.greaterThan(ZERO)) {
      effectiveBilled = parsedBilled.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    }
    bucket.billed = bucket.billed.plus(effectiveBilled);

    let effectiveCollected: DecimalValue = ZERO;
    if (billingStatus === 'collected') {
      effectiveCollected = (
        parsedCollected ?? (effectiveBilled.greaterThan(ZERO) ? effectiveBilled : roundedBillable)
      ).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    } else if (parsedCollected !== null && parsedCollected.greaterThan(ZERO)) {
      effectiveCollected = parsedCollected.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    }
    bucket.collected = bucket.collected.plus(effectiveCollected);

    if (
      billingStatus !== 'collected' &&
      todayVn !== null &&
      item.billingDueOn !== null &&
      item.billingDueOn !== undefined &&
      /^\d{4}-\d{2}-\d{2}$/.test(item.billingDueOn) &&
      item.billingDueOn < todayVn
    ) {
      bucket.overdueCount += 1;
    }
  }

  const currencies: ProjectMilestoneBillingCurrencyBucket[] = [];
  let totalBillableMilestones = 0;
  let totalOverdueCount = 0;
  let totalReadyForAcceptanceCount = 0;

  for (const currency of CURRENCY_ORDER) {
    const bucket = buckets.get(currency);
    if (!bucket) continue;

    const planned = bucket.plannedBillable.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const pendingAcceptance = bucket.pendingAcceptance.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const acceptedUnbilled = bucket.acceptedUnbilled.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const billed = bucket.billed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const collected = bucket.collected.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const cashGap = billed.greaterThan(collected)
      ? billed.minus(collected).toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
      : ZERO;
    const collectionPct = planned.greaterThan(ZERO)
      ? collected.mul(HUNDRED).div(planned).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1)
      : null;

    currencies.push({
      currency,
      milestoneCount: bucket.milestoneCount,
      plannedBillableAmount: planned.toFixed(4),
      pendingAcceptanceAmount: pendingAcceptance.toFixed(4),
      acceptedUnbilledAmount: acceptedUnbilled.toFixed(4),
      billedAmount: billed.toFixed(4),
      collectedAmount: collected.toFixed(4),
      cashGapAmount: cashGap.toFixed(4),
      collectionPct,
      overdueCount: bucket.overdueCount,
      readyForAcceptanceCount: bucket.readyForAcceptanceCount,
    });
    totalBillableMilestones += bucket.milestoneCount;
    totalOverdueCount += bucket.overdueCount;
    totalReadyForAcceptanceCount += bucket.readyForAcceptanceCount;
  }

  return {
    hasBillableMilestones: totalBillableMilestones > 0,
    totalBillableMilestones,
    overdueCount: totalOverdueCount,
    readyForAcceptanceCount: totalReadyForAcceptanceCount,
    currencies,
  };
}
