// SPDX-License-Identifier: AGPL-3.0-only
import { money, toMoney, type Money } from '../money.ts';
import { PayrollRefusedError, resolveRecurringAllowanceCap, type AllowanceExemptionCode } from './calculator.ts';
import { PAYROLL_RULES } from './rules/index.ts';
import type { PayrollRule } from './rule-types.ts';

type Decimal = ReturnType<typeof money>;

export const ATTENDANCE_BONUS_FAIL_REASONS = [
  'late_count_exceeded',
  'early_leave_count_exceeded',
  'unpaid_leave_exceeded',
  'min_worked_days_not_met',
  'missing_checkout',
] as const;

export type AttendanceBonusFailReason = (typeof ATTENDANCE_BONUS_FAIL_REASONS)[number];

export interface AttendanceBonusPolicyRule {
  bonusAmount: Money;
  maxLateCount: number;
  maxEarlyLeaveCount: number;
  maxUnpaidLeaveDays: Money | number;
  minWorkedDays: Money | number | null;
  allowMissingCheckout: boolean;
  minorUnits?: number;
}

export interface AttendanceBonusMetrics {
  lateCount: number;
  earlyLeaveCount: number;
  unpaidLeaveDays: Money | number;
  workedDays: Money | number;
  missingCheckoutCount: number;
}

export interface AttendanceBonusEvaluation {
  qualified: boolean;
  awardedAmount: Money;
  forfeitedAmount: Money;
  failedReasons: AttendanceBonusFailReason[];
  nearMiss: boolean;
  nearMissReason: AttendanceBonusFailReason | null;
  margins: {
    lateRemaining: number;
    earlyLeaveRemaining: number;
    unpaidLeaveDaysRemaining: Money;
    workedDaysMargin: Money | null;
    missingCheckoutCount: number;
  };
}

export interface PerWorkedDayAllowanceInput {
  code: AllowanceExemptionCode;
  dailyRate: Money;
  /**
   * Daily PIT-exempt amount (`<= dailyRate`). When omitted:
   * - `lunch` defaults to `dailyRate` (capped monthly at `pit_meal_cash_cap`, 1,200,000 VND/month);
   * - other codes default to `'0'`.
   */
  dailyTaxExemptRate?: Money | null;
  workedDays: Money | number;
  prorateCapDays?: Money | number | null;
  /** Payroll month (`YYYY-MM`) used to resolve the statutory monthly PIT-exempt cap. */
  month: string;
  rules?: readonly PayrollRule[];
  minorUnits?: number;
}

export interface PerWorkedDayAllowanceResult {
  code: AllowanceExemptionCode;
  month: string;
  workedDays: Money;
  prorateCapDays: Money | null;
  effectiveDays: Money;
  capped: boolean;
  dailyRate: Money;
  amount: Money;
  taxExemptAmount: Money;
  taxableAmount: Money;
  capLimit: Money;
  capExceeded: boolean;
  capRuleId: string | null;
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

function nonNegInt(label: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function nonNegDecimal(label: string, value: Money | number): Decimal {
  const raw = typeof value === 'number' ? String(value) : value;
  const d = money(raw);
  if (!d.isFinite() || d.isNegative()) {
    throw new Error(`${label} must be a non-negative decimal`);
  }
  return d;
}

function positiveDecimal(label: string, value: Money | number): Decimal {
  const d = nonNegDecimal(label, value);
  if (!d.greaterThan(0)) {
    throw new Error(`${label} must be greater than zero`);
  }
  return d;
}

function toDayString(value: Decimal): Money {
  return value.toFixed();
}

/**
 * Pure deterministic evaluator for Vietnamese attendance bonus ("Chuyen can") qualification (#10359 Stage 39A).
 * All money and day comparisons use `decimal.js` without floating-point drift.
 */
export function evaluateAttendanceBonusPolicy(
  policy: AttendanceBonusPolicyRule,
  metrics: AttendanceBonusMetrics,
): AttendanceBonusEvaluation {
  const minorUnits = policy.minorUnits ?? 0;
  const bonus = positiveDecimal('bonusAmount', policy.bonusAmount).toDecimalPlaces(minorUnits);
  if (!bonus.greaterThan(0)) {
    throw new PayrollRefusedError('invalid_input', 'invalid payroll input: bonusAmount must round to a positive amount');
  }
  const fmtBonus = (v: Decimal): Money =>
    minorUnits > 0 ? (v.isZero() ? '0' : v.toFixed(minorUnits)) : toMoney(v);
  const maxLate = nonNegInt('maxLateCount', policy.maxLateCount);
  const maxEarly = nonNegInt('maxEarlyLeaveCount', policy.maxEarlyLeaveCount);
  const maxUnpaid = nonNegDecimal('maxUnpaidLeaveDays', policy.maxUnpaidLeaveDays);
  const minWorked = policy.minWorkedDays === null ? null : positiveDecimal('minWorkedDays', policy.minWorkedDays);

  const late = nonNegInt('lateCount', metrics.lateCount);
  const early = nonNegInt('earlyLeaveCount', metrics.earlyLeaveCount);
  const unpaid = nonNegDecimal('unpaidLeaveDays', metrics.unpaidLeaveDays);
  const worked = nonNegDecimal('workedDays', metrics.workedDays);
  const missingCheckout = nonNegInt('missingCheckoutCount', metrics.missingCheckoutCount);

  const failedReasons: AttendanceBonusFailReason[] = [];
  if (late > maxLate) failedReasons.push('late_count_exceeded');
  if (early > maxEarly) failedReasons.push('early_leave_count_exceeded');
  if (unpaid.greaterThan(maxUnpaid)) failedReasons.push('unpaid_leave_exceeded');
  if (minWorked !== null && worked.lessThan(minWorked)) failedReasons.push('min_worked_days_not_met');
  if (!policy.allowMissingCheckout && missingCheckout > 0) failedReasons.push('missing_checkout');

  const qualified = failedReasons.length === 0;
  const one = money('1');
  let nearMiss = false;
  let nearMissReason: AttendanceBonusFailReason | null = null;

  if (failedReasons.length === 1) {
    const only = failedReasons[0]!;
    if (only === 'late_count_exceeded' && late - maxLate === 1) {
      nearMiss = true;
      nearMissReason = only;
    } else if (only === 'early_leave_count_exceeded' && early - maxEarly === 1) {
      nearMiss = true;
      nearMissReason = only;
    } else if (only === 'unpaid_leave_exceeded' && unpaid.minus(maxUnpaid).lessThanOrEqualTo(one)) {
      nearMiss = true;
      nearMissReason = only;
    } else if (only === 'min_worked_days_not_met' && minWorked !== null && minWorked.minus(worked).lessThanOrEqualTo(one)) {
      nearMiss = true;
      nearMissReason = only;
    } else if (only === 'missing_checkout' && missingCheckout === 1) {
      nearMiss = true;
      nearMissReason = only;
    }
  }

  return {
    qualified,
    awardedAmount: qualified ? fmtBonus(bonus) : '0',
    forfeitedAmount: qualified ? '0' : fmtBonus(bonus),
    failedReasons,
    nearMiss,
    nearMissReason,
    margins: {
      lateRemaining: maxLate - late,
      earlyLeaveRemaining: maxEarly - early,
      unpaidLeaveDaysRemaining: toDayString(maxUnpaid.minus(unpaid)),
      workedDaysMargin: minWorked === null ? null : toDayString(worked.minus(minWorked)),
      missingCheckoutCount: missingCheckout,
    },
  };
}

/**
 * Pure deterministic calculator for `per_worked_day` recurring allowances (#10359 Stage 39A).
 * Computes `effectiveDays = min(workedDays, prorateCapDays ?? workedDays)`, rounds payable VND
 * via `decimal.js` `ROUND_HALF_UP` to whole dong, and splits PIT-exempt vs taxable portions
 * under the statutory monthly cap (including the 1,200,000 VND/month cash meal cap for `lunch`).
 */
export function calculatePerWorkedDayAllowance(input: PerWorkedDayAllowanceInput): PerWorkedDayAllowanceResult {
  if (!MONTH.test(input.month)) {
    throw new Error(`month must be YYYY-MM, received ${input.month}`);
  }
  const dailyRate = positiveDecimal('dailyRate', input.dailyRate);
  const workedDays = nonNegDecimal('workedDays', input.workedDays);
  const capDays =
    input.prorateCapDays === undefined || input.prorateCapDays === null
      ? null
      : positiveDecimal('prorateCapDays', input.prorateCapDays);
  if (capDays !== null && capDays.greaterThan(money('31'))) {
    throw new Error('prorateCapDays cannot exceed 31');
  }

  const dailyExempt =
    input.dailyTaxExemptRate === undefined || input.dailyTaxExemptRate === null
      ? input.code === 'lunch'
        ? dailyRate
        : money('0')
      : nonNegDecimal('dailyTaxExemptRate', input.dailyTaxExemptRate);
  if (dailyExempt.greaterThan(dailyRate)) {
    throw new Error('dailyTaxExemptRate cannot exceed dailyRate');
  }

  const capped = capDays !== null && workedDays.greaterThan(capDays);
  const effectiveDays = capped && capDays !== null ? capDays : workedDays;

  const minorUnits = input.minorUnits ?? 0;
  const fmtAmt = (v: Decimal): Money =>
    minorUnits > 0 ? (v.isZero() ? '0' : v.toFixed(minorUnits)) : toMoney(v);
  const amount = dailyRate.times(effectiveDays).toDecimalPlaces(minorUnits);
  const rawExempt = dailyExempt.times(effectiveDays).toDecimalPlaces(minorUnits);
  const requestedExempt = rawExempt.greaterThan(amount) ? amount : rawExempt;

  const { cap, ruleId } = resolveRecurringAllowanceCap(input.code, input.month, input.rules ?? PAYROLL_RULES);
  const capLimit = money(cap);
  const taxExemptAmount = requestedExempt.greaterThan(capLimit) ? capLimit : requestedExempt;
  const taxableAmount = amount.minus(taxExemptAmount);
  const capExceeded = requestedExempt.greaterThan(capLimit);

  return {
    code: input.code,
    month: input.month,
    workedDays: toDayString(workedDays),
    prorateCapDays: capDays === null ? null : toDayString(capDays),
    effectiveDays: toDayString(effectiveDays),
    capped,
    dailyRate: fmtAmt(dailyRate),
    amount: fmtAmt(amount),
    taxExemptAmount: fmtAmt(taxExemptAmount),
    taxableAmount: fmtAmt(taxableAmount),
    capLimit: toMoney(capLimit),
    capExceeded,
    capRuleId: ruleId,
  };
}
