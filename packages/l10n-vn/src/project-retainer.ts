// SPDX-License-Identifier: AGPL-3.0-only
// Pure decimal.js Retainer period window, carry-in rollover, and cycle burn engine (Wave 29D Slice 1, Refs #9791, Refs #9790).
// All hours, carry-in, overage, and burn-percentage arithmetic goes through decimal.js (zero JS floating-point math).
import { Decimal, money, type DecimalValue } from './money.ts';

export type ProjectRetainerCadence = 'monthly' | 'quarterly';
export type ProjectRetainerRolloverMode = 'none' | 'carry_unused';
export type ProjectRetainerBurnStatus = 'none' | 'healthy' | 'warning_80' | 'over_100';
export type ProjectRetainerRenewalStatus = 'none' | 'upcoming_30' | 'urgent_7' | 'expired';
export type RetainerMonthEndHealthStatus =
  | 'over_serviced'
  | 'near_cap'
  | 'under_utilized_churn_risk'
  | 'healthy'
  | 'unmaterialized';

export const PROJECT_RETAINER_WARN_THRESHOLD_PCT = '80';
export const PROJECT_RETAINER_OVER_THRESHOLD_PCT = '100';
export const PROJECT_RETAINER_UNDER_UTILIZED_ELAPSED_RATIO = '0.6';
export const PROJECT_RETAINER_UNDER_UTILIZED_BURN_PCT = '40';
export const PROJECT_RETAINER_RENEWAL_UPCOMING_DAYS = 30;
export const PROJECT_RETAINER_RENEWAL_URGENT_DAYS = 7;

export const PROJECT_CASH_INFLOW_HORIZONS = [30, 60, 90] as const;
export type ProjectCashInflowHorizonDays = (typeof PROJECT_CASH_INFLOW_HORIZONS)[number];

export const PROJECT_CASH_INFLOW_CONFIDENCE_TIERS = ['high', 'medium', 'projected'] as const;
export type ProjectCashInflowConfidence = (typeof PROJECT_CASH_INFLOW_CONFIDENCE_TIERS)[number];

export const PROJECT_CASH_INFLOW_SOURCE_KINDS = [
  'accepted_unbilled',
  'invoice_proposed',
  'ready_for_acceptance',
  'acceptance_sent',
  'scheduled_milestone',
  'projected_retainer',
] as const;
export type ProjectCashInflowSourceKind = (typeof PROJECT_CASH_INFLOW_SOURCE_KINDS)[number];

export interface MilestoneInvoicedExclusionInput {
  billingStatus?: string | null | undefined;
  financeDraftId?: string | null | undefined;
  billedAmount?: string | null | undefined;
}

export interface ExistingRetainerCycleRef {
  periodKey?: string | null | undefined;
  startOn?: string | null | undefined;
  endOn?: string | null | undefined;
}

export interface ProjectRetainerCycleProjectionInput {
  asOf: string;
  horizonDays: ProjectCashInflowHorizonDays;
  cadence: ProjectRetainerCadence;
  feeAmount: string | null | undefined;
  renewalOn?: string | null | undefined;
  existingCycles?: readonly ExistingRetainerCycleRef[] | undefined;
}

export interface ProjectedRetainerCycleItem {
  periodKey: string;
  startOn: string;
  endOn: string;
  expectedDate: string;
  amount: string;
}

export interface ProjectCashInflowBucketItem {
  id: string;
  expectedDate: string;
  amount: string;
  currency: string;
  confidence: ProjectCashInflowConfidence;
}

export interface ProjectCashInflowHorizonBucket {
  total: string;
  high: string;
  medium: string;
  projected: string;
  itemCount: number;
}

export interface ProjectCashInflowCurrencyBuckets {
  currency: string;
  d30: ProjectCashInflowHorizonBucket;
  d60: ProjectCashInflowHorizonBucket;
  d90: ProjectCashInflowHorizonBucket;
}

export interface RetainerBillingMonthWindow {
  billingMonth: string;
  startOn: string;
  endOn: string;
  nextBillingMonth: string;
  nextMonthStartOn: string;
  windowStartIso: string;
  windowEndExclusiveIso: string;
  totalDays: number;
  elapsedDays: number;
  elapsedRatio: string;
  elapsedPct: string;
}

export interface RetainerMonthEndHealthInput {
  milestoneMaterialized: boolean;
  hoursCap: string | null | undefined;
  carryInHours?: string | null | undefined;
  usedBillableHours: string | null | undefined;
  rolloverMode: ProjectRetainerRolloverMode;
  rolloverCapHours?: string | null | undefined;
  elapsedMonthRatio?: string | null | undefined;
  netMarginAmount?: string | null | undefined;
  netMarginPct?: string | null | undefined;
}

export interface RetainerMonthEndHealthResult {
  healthStatus: RetainerMonthEndHealthStatus;
  effectiveCapHours: string | null;
  burnPct: string | null;
  unusedHours: string;
  overageHours: string;
  projectedCarryOutHours: string;
}

export interface RetainerPeriodWindow {
  cadence: ProjectRetainerCadence;
  periodKey: string;
  startOn: string;
  endOn: string;
  nextCycleOn: string;
  windowStartIso: string;
  windowEndExclusiveIso: string;
}

export interface RetainerCarryInInput {
  rolloverMode: ProjectRetainerRolloverMode;
  previousEffectiveCapHours: string | null | undefined;
  previousUsedHours: string | null | undefined;
  rolloverCapHours?: string | null | undefined;
}

export interface RetainerCycleBurnInput {
  hoursCap: string | null | undefined;
  carryInHours?: string | null | undefined;
  billableMinutes: number;
  nonBillableMinutes?: number | undefined;
  renewalOn?: string | null | undefined;
  todayVn?: string | null | undefined;
}

export interface RetainerCycleBurnSummary {
  hoursCap: string | null;
  carryInHours: string;
  effectiveCapHours: string | null;
  billableMinutes: number;
  nonBillableMinutes: number;
  usedBillableHours: string;
  usedNonBillableHours: string;
  remainingHours: string | null;
  overageHours: string;
  burnPct: string | null;
  burnStatus: ProjectRetainerBurnStatus;
  renewalOn: string | null;
  daysUntilRenewal: number | null;
  renewalStatus: ProjectRetainerRenewalStatus;
}

const ZERO = new Decimal(0);
const SIXTY = new Decimal(60);
const HUNDRED = new Decimal(100);
const WARN_PCT = new Decimal(PROJECT_RETAINER_WARN_THRESHOLD_PCT);
const OVER_PCT = new Decimal(PROJECT_RETAINER_OVER_THRESHOLD_PCT);
const UNDER_UTILIZED_ELAPSED_RATIO_DEC = new Decimal(PROJECT_RETAINER_UNDER_UTILIZED_ELAPSED_RATIO);
const UNDER_UTILIZED_BURN_PCT_DEC = new Decimal(PROJECT_RETAINER_UNDER_UTILIZED_BURN_PCT);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const BILLING_MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const MS_PER_DAY = 86_400_000;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

function daysInCalendarMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseIsoCalendarDate(raw: string): { year: number; month: number; day: number; utcMs: number } {
  const m = ISO_DATE_RE.exec(raw.trim());
  if (!m) {
    throw new Error(`retainer date must be YYYY-MM-DD: ${raw}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) {
    throw new Error(`retainer date has invalid month: ${raw}`);
  }
  const maxDay = daysInCalendarMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new Error(`retainer date has invalid day: ${raw}`);
  }
  return { year, month, day, utcMs: Date.UTC(year, month - 1, day) };
}

function parseOptionalNonNegativeHours(value: string | null | undefined, label: string): DecimalValue | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  const parsed = money(value);
  if (!parsed.isFinite() || parsed.isNegative()) {
    throw new Error(`${label} must be non-negative: ${value}`);
  }
  return parsed;
}

function resolveRetainerBurnStatus(burnRaw: DecimalValue | null): ProjectRetainerBurnStatus {
  if (burnRaw === null) return 'none';
  if (burnRaw.greaterThanOrEqualTo(OVER_PCT)) return 'over_100';
  if (burnRaw.greaterThanOrEqualTo(WARN_PCT)) return 'warning_80';
  return 'healthy';
}

function resolveRetainerRenewalStatus(
  renewalOn: string | null | undefined,
  todayVn: string | null | undefined,
): { renewalOn: string | null; daysUntilRenewal: number | null; renewalStatus: ProjectRetainerRenewalStatus } {
  if (!renewalOn || renewalOn.trim() === '') {
    return { renewalOn: null, daysUntilRenewal: null, renewalStatus: 'none' };
  }
  const renewalParsed = parseIsoCalendarDate(renewalOn);
  const normalizedRenewal = `${pad4(renewalParsed.year)}-${pad2(renewalParsed.month)}-${pad2(renewalParsed.day)}`;
  if (!todayVn || todayVn.trim() === '') {
    return { renewalOn: normalizedRenewal, daysUntilRenewal: null, renewalStatus: 'none' };
  }
  const todayParsed = parseIsoCalendarDate(todayVn);
  const daysUntilRenewal = Math.round((renewalParsed.utcMs - todayParsed.utcMs) / MS_PER_DAY);
  let renewalStatus: ProjectRetainerRenewalStatus = 'none';
  if (daysUntilRenewal < 0) {
    renewalStatus = 'expired';
  } else if (daysUntilRenewal <= PROJECT_RETAINER_RENEWAL_URGENT_DAYS) {
    renewalStatus = 'urgent_7';
  } else if (daysUntilRenewal <= PROJECT_RETAINER_RENEWAL_UPCOMING_DAYS) {
    renewalStatus = 'upcoming_30';
  }
  return { renewalOn: normalizedRenewal, daysUntilRenewal, renewalStatus };
}

/**
 * Resolves the exact Vietnam (+07:00) calendar window for a monthly (`YYYY-MM`)
 * or quarterly (`YYYY-Q[1-4]`) retainer cycle containing `dateVn` (`YYYY-MM-DD`).
 */
export function resolveRetainerPeriodWindow(
  dateVn: string,
  cadence: ProjectRetainerCadence,
): RetainerPeriodWindow {
  const { year, month } = parseIsoCalendarDate(dateVn);

  if (cadence === 'monthly') {
    const startOn = `${pad4(year)}-${pad2(month)}-01`;
    const endDay = daysInCalendarMonth(year, month);
    const endOn = `${pad4(year)}-${pad2(month)}-${pad2(endDay)}`;
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    const nextCycleOn = `${pad4(nextYear)}-${pad2(nextMonth)}-01`;
    return {
      cadence,
      periodKey: `${pad4(year)}-${pad2(month)}`,
      startOn,
      endOn,
      nextCycleOn,
      windowStartIso: `${startOn}T00:00:00+07:00`,
      windowEndExclusiveIso: `${nextCycleOn}T00:00:00+07:00`,
    };
  }

  const quarter = Math.floor((month - 1) / 3) + 1;
  const startMonth = (quarter - 1) * 3 + 1;
  const endMonth = startMonth + 2;
  const startOn = `${pad4(year)}-${pad2(startMonth)}-01`;
  const endDay = daysInCalendarMonth(year, endMonth);
  const endOn = `${pad4(year)}-${pad2(endMonth)}-${pad2(endDay)}`;
  const nextYear = quarter === 4 ? year + 1 : year;
  const nextMonth = quarter === 4 ? 1 : endMonth + 1;
  const nextCycleOn = `${pad4(nextYear)}-${pad2(nextMonth)}-01`;

  return {
    cadence,
    periodKey: `${pad4(year)}-Q${quarter}`,
    startOn,
    endOn,
    nextCycleOn,
    windowStartIso: `${startOn}T00:00:00+07:00`,
    windowEndExclusiveIso: `${nextCycleOn}T00:00:00+07:00`,
  };
}

/**
 * Computes deterministic carry-in hours for the next retainer cycle using decimal.js:
 * - rolloverMode === 'none' -> always '0.00'
 * - rolloverMode === 'carry_unused' -> clamp(max(0, previousEffectiveCap - previousUsed), 0, rolloverCapHours)
 */
export function computeRetainerCarryInHours(input: RetainerCarryInInput): string {
  if (input.rolloverMode !== 'carry_unused') {
    return '0.00';
  }
  const prevCap = parseOptionalNonNegativeHours(input.previousEffectiveCapHours, 'previousEffectiveCapHours');
  if (prevCap === null || prevCap.lessThanOrEqualTo(ZERO)) {
    return '0.00';
  }
  const prevUsed = parseOptionalNonNegativeHours(input.previousUsedHours, 'previousUsedHours') ?? ZERO;
  const unused = prevCap.minus(prevUsed);
  if (unused.lessThanOrEqualTo(ZERO)) {
    return '0.00';
  }
  const cap = parseOptionalNonNegativeHours(input.rolloverCapHours, 'rolloverCapHours');
  const carried = cap !== null && unused.greaterThan(cap) ? cap : unused;
  return carried.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

/**
 * Computes deterministic current-cycle retainer hours burn, overage, burnStatus,
 * and renewal countdown strictly via decimal.js (zero floating-point arithmetic).
 */
export function computeRetainerCycleBurnSummary(input: RetainerCycleBurnInput): RetainerCycleBurnSummary {
  const hoursCapRaw = parseOptionalNonNegativeHours(input.hoursCap, 'hoursCap');
  const hoursCapDec = hoursCapRaw !== null && hoursCapRaw.greaterThan(ZERO)
    ? hoursCapRaw.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    : null;
  const carryInDec = (parseOptionalNonNegativeHours(input.carryInHours, 'carryInHours') ?? ZERO).toDecimalPlaces(
    2,
    Decimal.ROUND_HALF_UP,
  );

  const billableMinutes =
    Number.isFinite(input.billableMinutes) && input.billableMinutes > 0 ? Math.trunc(input.billableMinutes) : 0;
  const nonBillableMinutes =
    input.nonBillableMinutes !== undefined &&
    Number.isFinite(input.nonBillableMinutes) &&
    input.nonBillableMinutes > 0
      ? Math.trunc(input.nonBillableMinutes)
      : 0;

  const usedBillableRaw = new Decimal(billableMinutes).div(SIXTY);
  const usedBillableRounded = usedBillableRaw.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const usedNonBillableRounded = new Decimal(nonBillableMinutes)
    .div(SIXTY)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  let effectiveCapHours: string | null = null;
  let remainingHours: string | null = null;
  let overageHours = '0.00';
  let burnRaw: DecimalValue | null = null;
  let burnPct: string | null = null;

  if (hoursCapDec !== null) {
    const effectiveCapDec = hoursCapDec.plus(carryInDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    effectiveCapHours = effectiveCapDec.toFixed(2);
    const remainingRounded = effectiveCapDec.minus(usedBillableRaw).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    remainingHours = (remainingRounded.isZero() ? ZERO : remainingRounded).toFixed(2);
    if (usedBillableRaw.greaterThan(effectiveCapDec)) {
      const overageRounded = usedBillableRaw.minus(effectiveCapDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      overageHours = (overageRounded.isZero() ? ZERO : overageRounded).toFixed(2);
    }
    burnRaw = usedBillableRaw.mul(HUNDRED).div(effectiveCapDec);
    burnPct = burnRaw.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
  }

  const renewal = resolveRetainerRenewalStatus(input.renewalOn, input.todayVn);

  return {
    hoursCap: hoursCapDec === null ? null : hoursCapDec.toFixed(2),
    carryInHours: carryInDec.toFixed(2),
    effectiveCapHours,
    billableMinutes,
    nonBillableMinutes,
    usedBillableHours: usedBillableRounded.toFixed(2),
    usedNonBillableHours: usedNonBillableRounded.toFixed(2),
    remainingHours,
    overageHours,
    burnPct,
    burnStatus: resolveRetainerBurnStatus(burnRaw),
    renewalOn: renewal.renewalOn,
    daysUntilRenewal: renewal.daysUntilRenewal,
    renewalStatus: renewal.renewalStatus,
  };
}

function parseOptionalSignedDecimal(value: string | null | undefined, label: string): DecimalValue | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  const parsed = money(value);
  if (!parsed.isFinite()) {
    throw new Error(`${label} must be finite: ${value}`);
  }
  return parsed;
}

/**
 * Resolves the exact Vietnam (+07:00) calendar window for a billing month (`YYYY-MM`),
 * including inclusive `[startOn, endOn]`, `nextBillingMonth`, and deterministic decimal.js
 * elapsed-month ratio relative to `todayVn` (or 1.0000 when `todayVn` is omitted).
 */
export function resolveBillingMonthWindow(
  billingMonth: string,
  todayVn?: string | null,
): RetainerBillingMonthWindow {
  const m = BILLING_MONTH_RE.exec(billingMonth.trim());
  if (!m) {
    throw new Error(`retainer billingMonth must be YYYY-MM: ${billingMonth}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const totalDays = daysInCalendarMonth(year, month);
  const normalizedMonth = `${pad4(year)}-${pad2(month)}`;
  const startOn = `${normalizedMonth}-01`;
  const endOn = `${normalizedMonth}-${pad2(totalDays)}`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextBillingMonth = `${pad4(nextYear)}-${pad2(nextMonth)}`;
  const nextMonthStartOn = `${nextBillingMonth}-01`;

  let elapsedDays = totalDays;
  if (todayVn !== undefined && todayVn !== null && todayVn.trim() !== '') {
    const todayParsed = parseIsoCalendarDate(todayVn);
    const todayIso = `${pad4(todayParsed.year)}-${pad2(todayParsed.month)}-${pad2(todayParsed.day)}`;
    if (todayIso < startOn) {
      elapsedDays = 0;
    } else if (todayIso >= endOn) {
      elapsedDays = totalDays;
    } else {
      elapsedDays = todayParsed.day;
    }
  }

  const totalDaysDec = new Decimal(totalDays);
  const elapsedDaysDec = new Decimal(elapsedDays);
  const elapsedRatio = elapsedDaysDec.div(totalDaysDec).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
  const elapsedPct = elapsedDaysDec.mul(HUNDRED).div(totalDaysDec).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);

  return {
    billingMonth: normalizedMonth,
    startOn,
    endOn,
    nextBillingMonth,
    nextMonthStartOn,
    windowStartIso: `${startOn}T00:00:00+07:00`,
    windowEndExclusiveIso: `${nextMonthStartOn}T00:00:00+07:00`,
    totalDays,
    elapsedDays,
    elapsedRatio,
    elapsedPct,
  };
}

/**
 * Deterministic decimal.js retainer month-end health classifier (Wave 35D Slice 1, Refs #10802):
 * - unmaterialized: cycle milestone has not been materialized yet
 * - over_serviced: burn > 100% or negative net margin
 * - near_cap: 80% <= burn <= 100%
 * - under_utilized_churn_risk: elapsedMonthRatio >= 0.60 (60%) and burn < 40%
 * - healthy: all other materialized states
 * Also returns unusedHours, overageHours, and projectedCarryOutHours respecting rollover rules.
 */
export function classifyRetainerMonthEndHealth(
  input: RetainerMonthEndHealthInput,
): RetainerMonthEndHealthResult {
  const hoursCapRaw = parseOptionalNonNegativeHours(input.hoursCap, 'hoursCap');
  const hoursCapDec =
    hoursCapRaw !== null && hoursCapRaw.greaterThan(ZERO)
      ? hoursCapRaw.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
      : null;
  const carryInDec = (parseOptionalNonNegativeHours(input.carryInHours, 'carryInHours') ?? ZERO).toDecimalPlaces(
    2,
    Decimal.ROUND_HALF_UP,
  );
  const usedDec = (
    parseOptionalNonNegativeHours(input.usedBillableHours, 'usedBillableHours') ?? ZERO
  ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  let effectiveCapHours: string | null = null;
  let burnRaw: DecimalValue | null = null;
  let burnPct: string | null = null;
  let unusedHours = '0.00';
  let overageHours = '0.00';
  let projectedCarryOutHours = '0.00';

  if (hoursCapDec !== null) {
    const effectiveCapDec = hoursCapDec.plus(carryInDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    effectiveCapHours = effectiveCapDec.toFixed(2);
    if (effectiveCapDec.greaterThan(usedDec)) {
      const unusedRounded = effectiveCapDec.minus(usedDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      unusedHours = (unusedRounded.isZero() ? ZERO : unusedRounded).toFixed(2);
    } else if (usedDec.greaterThan(effectiveCapDec)) {
      const overageRounded = usedDec.minus(effectiveCapDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      overageHours = (overageRounded.isZero() ? ZERO : overageRounded).toFixed(2);
    }
    burnRaw = usedDec.mul(HUNDRED).div(effectiveCapDec);
    burnPct = burnRaw.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
    projectedCarryOutHours = computeRetainerCarryInHours({
      rolloverMode: input.rolloverMode,
      previousEffectiveCapHours: effectiveCapHours,
      previousUsedHours: usedDec.toFixed(2),
      rolloverCapHours: input.rolloverCapHours,
    });
  }

  const elapsedRatioDec = parseOptionalNonNegativeHours(input.elapsedMonthRatio, 'elapsedMonthRatio');
  const netMarginAmountDec = parseOptionalSignedDecimal(input.netMarginAmount, 'netMarginAmount');
  const netMarginPctDec = parseOptionalSignedDecimal(input.netMarginPct, 'netMarginPct');
  const hasNegativeMargin =
    (netMarginAmountDec !== null && netMarginAmountDec.isNegative()) ||
    (netMarginAmountDec === null && netMarginPctDec !== null && netMarginPctDec.isNegative());

  let healthStatus: RetainerMonthEndHealthStatus;
  if (!input.milestoneMaterialized) {
    healthStatus = 'unmaterialized';
  } else if ((burnRaw !== null && burnRaw.greaterThan(OVER_PCT)) || hasNegativeMargin) {
    healthStatus = 'over_serviced';
  } else if (burnRaw !== null && burnRaw.greaterThanOrEqualTo(WARN_PCT) && burnRaw.lessThanOrEqualTo(OVER_PCT)) {
    healthStatus = 'near_cap';
  } else if (
    burnRaw !== null &&
    elapsedRatioDec !== null &&
    elapsedRatioDec.greaterThanOrEqualTo(UNDER_UTILIZED_ELAPSED_RATIO_DEC) &&
    burnRaw.lessThan(UNDER_UTILIZED_BURN_PCT_DEC)
  ) {
    healthStatus = 'under_utilized_churn_risk';
  } else {
    healthStatus = 'healthy';
  }

  return {
    healthStatus,
    effectiveCapHours,
    burnPct,
    unusedHours,
    overageHours,
    projectedCarryOutHours,
  };
}

const ALREADY_INVOICED_BILLING_STATUSES = new Set(['invoiced', 'partially_collected', 'collected']);
const CURRENCY_ORDER: Record<string, number> = { VND: 0, USD: 1, EUR: 2 };
const MAX_PROJECTION_CYCLE_STEPS = 12;

export function canonicalProjectCashAmount(value: DecimalValue): string {
  const rounded = value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0' : rounded.toFixed();
}

export function addProjectCalendarDaysIso(isoDate: string, deltaDays: number): string {
  const parsed = parseIsoCalendarDate(isoDate);
  const dt = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + Math.trunc(deltaDays)));
  return `${pad4(dt.getUTCFullYear())}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

export function diffProjectCalendarDaysIso(fromIso: string, toIso: string): number {
  const fromParsed = parseIsoCalendarDate(fromIso);
  const toParsed = parseIsoCalendarDate(toIso);
  return Math.round((toParsed.utcMs - fromParsed.utcMs) / MS_PER_DAY);
}

/**
 * Strict double-count exclusion rule (Wave 35D Slice 2, Refs #10863):
 * Once a milestone is invoiced, partially collected, collected, linked to a Finance invoice draft,
 * or carries billedAmount > 0, Finance AR 131 owns that receivable and Projects cash inflow bridge
 * must exclude it.
 */
export function isMilestoneExcludedAsAlreadyInvoiced(input: MilestoneInvoicedExclusionInput): boolean {
  const status = input.billingStatus?.trim() ?? '';
  if (ALREADY_INVOICED_BILLING_STATUSES.has(status)) return true;
  if (typeof input.financeDraftId === 'string' && input.financeDraftId.trim().length > 0) return true;
  if (input.billedAmount !== null && input.billedAmount !== undefined && input.billedAmount.trim() !== '') {
    try {
      if (money(input.billedAmount).greaterThan(ZERO)) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Classifies an unbilled milestone into its cash inflow confidence tier and source kind.
 */
export function classifyMilestoneCashInflowConfidence(
  billingStatus: string | null | undefined,
  options?: { hasPendingInvoiceProposal?: boolean | undefined },
): {
  confidence: 'high' | 'medium';
  sourceKind: Exclude<ProjectCashInflowSourceKind, 'projected_retainer'>;
} {
  const status = billingStatus?.trim() ?? '';
  if (status === 'invoice_proposed' || options?.hasPendingInvoiceProposal === true) {
    return { confidence: 'high', sourceKind: 'invoice_proposed' };
  }
  if (status === 'accepted') {
    return { confidence: 'high', sourceKind: 'accepted_unbilled' };
  }
  if (status === 'ready_for_acceptance') {
    return { confidence: 'medium', sourceKind: 'ready_for_acceptance' };
  }
  if (status === 'acceptance_sent') {
    return { confidence: 'medium', sourceKind: 'acceptance_sent' };
  }
  return { confidence: 'medium', sourceKind: 'scheduled_milestone' };
}

function normalizeOptionalIsoDate(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw.trim() === '') return null;
  const parsed = parseIsoCalendarDate(raw);
  return `${pad4(parsed.year)}-${pad2(parsed.month)}-${pad2(parsed.day)}`;
}

/**
 * Projects upcoming unmaterialized retainer cycles whose expected date (period end) falls in
 * [asOf, asOf + horizonDays], respecting retainer_renewal_on and deduplicating against any
 * existing materialized cycle by periodKey or overlapping [startOn, endOn] window.
 */
export function projectUpcomingRetainerCycles(
  input: ProjectRetainerCycleProjectionInput,
): ProjectedRetainerCycleItem[] {
  const asOfNorm = normalizeOptionalIsoDate(input.asOf);
  if (asOfNorm === null) return [];
  if (input.feeAmount === null || input.feeAmount === undefined || input.feeAmount.trim() === '') return [];

  let feeDec: DecimalValue;
  try {
    feeDec = money(input.feeAmount);
  } catch {
    return [];
  }
  if (!feeDec.isFinite() || feeDec.lessThanOrEqualTo(ZERO)) return [];

  const horizonEnd = addProjectCalendarDaysIso(asOfNorm, input.horizonDays);
  const renewalOnNorm = normalizeOptionalIsoDate(input.renewalOn);
  // Contract already expired before asOf: never project future cycles even mid-period.
  if (renewalOnNorm !== null && renewalOnNorm < asOfNorm) return [];
  const formattedAmount = canonicalProjectCashAmount(feeDec);

  const existingKeys = new Set<string>();
  const existingRanges: Array<{ startOn: string; endOn: string }> = [];
  for (const ref of input.existingCycles ?? []) {
    const key = ref.periodKey?.trim();
    if (key) existingKeys.add(key);
    const startNorm = normalizeOptionalIsoDate(ref.startOn);
    const endNorm = normalizeOptionalIsoDate(ref.endOn);
    if (startNorm !== null && endNorm !== null) {
      existingRanges.push(
        startNorm <= endNorm ? { startOn: startNorm, endOn: endNorm } : { startOn: endNorm, endOn: startNorm },
      );
    }
  }

  const results: ProjectedRetainerCycleItem[] = [];
  let cursorWindow = resolveRetainerPeriodWindow(asOfNorm, input.cadence);
  for (let step = 0; step < MAX_PROJECTION_CYCLE_STEPS; step += 1) {
    if (renewalOnNorm !== null && cursorWindow.startOn > renewalOnNorm) {
      break;
    }
    if (cursorWindow.endOn > horizonEnd) {
      break;
    }
    if (cursorWindow.endOn >= asOfNorm) {
      const overlapsExisting =
        existingKeys.has(cursorWindow.periodKey) ||
        existingRanges.some(
          (range) => range.startOn <= cursorWindow.endOn && range.endOn >= cursorWindow.startOn,
        );
      if (!overlapsExisting) {
        results.push({
          periodKey: cursorWindow.periodKey,
          startOn: cursorWindow.startOn,
          endOn: cursorWindow.endOn,
          expectedDate: cursorWindow.endOn,
          amount: formattedAmount,
        });
      }
    }
    cursorWindow = resolveRetainerPeriodWindow(cursorWindow.nextCycleOn, input.cadence);
  }
  return results;
}

interface MutableHorizonBucket {
  total: DecimalValue;
  high: DecimalValue;
  medium: DecimalValue;
  projected: DecimalValue;
  itemCount: number;
}

function emptyMutableBucket(): MutableHorizonBucket {
  return { total: ZERO, high: ZERO, medium: ZERO, projected: ZERO, itemCount: 0 };
}

function addToMutableBucket(
  bucket: MutableHorizonBucket,
  amount: DecimalValue,
  confidence: ProjectCashInflowConfidence,
): void {
  bucket.total = bucket.total.plus(amount);
  if (confidence === 'high') bucket.high = bucket.high.plus(amount);
  else if (confidence === 'medium') bucket.medium = bucket.medium.plus(amount);
  else bucket.projected = bucket.projected.plus(amount);
  bucket.itemCount += 1;
}

function finalizeHorizonBucket(bucket: MutableHorizonBucket): ProjectCashInflowHorizonBucket {
  return {
    total: canonicalProjectCashAmount(bucket.total),
    high: canonicalProjectCashAmount(bucket.high),
    medium: canonicalProjectCashAmount(bucket.medium),
    projected: canonicalProjectCashAmount(bucket.projected),
    itemCount: bucket.itemCount,
  };
}

/**
 * Aggregates project cash inflow items into cumulative 30/60/90-day buckets per currency
 * using strictly decimal.js arithmetic (never mixing currencies).
 */
export function aggregateProjectCashInflowBuckets(input: {
  asOf: string;
  items: readonly ProjectCashInflowBucketItem[];
}): ProjectCashInflowCurrencyBuckets[] {
  const asOfNorm = normalizeOptionalIsoDate(input.asOf);
  if (asOfNorm === null) return [];

  const byCurrency = new Map<
    string,
    { d30: MutableHorizonBucket; d60: MutableHorizonBucket; d90: MutableHorizonBucket }
  >();

  for (const item of input.items) {
    const dateNorm = normalizeOptionalIsoDate(item.expectedDate);
    if (dateNorm === null) continue;
    const offset = diffProjectCalendarDaysIso(asOfNorm, dateNorm);
    if (offset < 0 || offset > 90) continue;

    let amountDec: DecimalValue;
    try {
      amountDec = money(item.amount);
    } catch {
      continue;
    }
    if (!amountDec.isFinite() || amountDec.lessThanOrEqualTo(ZERO)) continue;

    const currency = item.currency.trim().toUpperCase();
    let entry = byCurrency.get(currency);
    if (!entry) {
      entry = { d30: emptyMutableBucket(), d60: emptyMutableBucket(), d90: emptyMutableBucket() };
      byCurrency.set(currency, entry);
    }
    if (offset <= 30) addToMutableBucket(entry.d30, amountDec, item.confidence);
    if (offset <= 60) addToMutableBucket(entry.d60, amountDec, item.confidence);
    addToMutableBucket(entry.d90, amountDec, item.confidence);
  }

  return [...byCurrency.entries()]
    .sort(([a], [b]) => {
      const ra = CURRENCY_ORDER[a] ?? 99;
      const rb = CURRENCY_ORDER[b] ?? 99;
      return ra !== rb ? ra - rb : a.localeCompare(b);
    })
    .map(([currency, entry]) => ({
      currency,
      d30: finalizeHorizonBucket(entry.d30),
      d60: finalizeHorizonBucket(entry.d60),
      d90: finalizeHorizonBucket(entry.d90),
    }));
}
