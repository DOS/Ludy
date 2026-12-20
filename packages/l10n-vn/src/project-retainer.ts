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
