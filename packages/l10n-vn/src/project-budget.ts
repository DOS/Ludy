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
