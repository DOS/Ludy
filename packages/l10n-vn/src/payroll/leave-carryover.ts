// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic annual-leave year-end carry-over, Q1 expiry, and unused-leave VND payout math (Stage 11B #6514).
// Uses decimal.js via money()/toMoney() for all day counts and VND amounts; never JS float arithmetic.
import { money, toMoney } from '../money.ts';

export const HR_CARRYOVER_DEFAULT_MAX_DAYS = '5';
export const HR_CARRYOVER_DEFAULT_EXPIRY_MONTH_DAY = '03-31';
export const HR_CARRYOVER_DEFAULT_ANNUAL_DAYS = '12';
export const HR_CARRYOVER_STANDARD_MONTH_DAYS = '26';

export const LEAVE_CARRYOVER_PAYOUT_MODES = ['none', 'excess', 'all'] as const;
export type LeaveCarryoverPayoutMode = (typeof LEAVE_CARRYOVER_PAYOUT_MODES)[number];

export interface LeaveDailyWageInput {
  baseWage: string;
  payBasis?: 'monthly' | 'hourly' | 'piece_rate';
  hourlyRate?: string | null;
  scheduledHoursPerDay?: string | null;
}

export interface LeaveCarryoverCalculationInput {
  remainingAnnualDays: string;
  maxCarryoverDays: string;
  payoutMode: LeaveCarryoverPayoutMode;
  dailyWageInput: LeaveDailyWageInput;
}

export interface LeaveCarryoverCalculationResult {
  unusedDays: string;
  carriedDays: string;
  payoutDays: string;
  dailyBaseWage: string;
  payoutAmount: string;
}

export interface LeaveCarryoverExpiryCalculationResult {
  carriedDays: string;
  usedCarriedDays: string;
  expiredDays: string;
}

const DAY_ROUND_SCALE = 100;

function roundDays(d: ReturnType<typeof money>): ReturnType<typeof money> {
  return d.times(DAY_ROUND_SCALE).toDecimalPlaces(0).div(DAY_ROUND_SCALE);
}

function formatDays(d: ReturnType<typeof money>): string {
  const rounded = roundDays(d);
  return rounded.isZero() ? '0' : rounded.toFixed();
}

/** Computes exact unrounded daily wage Decimal and rounded integer VND daily wage from employment terms. */
export function computeLeaveDailyWage(input: LeaveDailyWageInput): {
  rawDaily: ReturnType<typeof money>;
  roundedDailyVnd: string;
} {
  const base = money(input.baseWage || '0');
  let rawDaily = money('0');
  if (base.gt(0)) {
    rawDaily = base.div(HR_CARRYOVER_STANDARD_MONTH_DAYS);
  } else if (input.payBasis === 'hourly' && input.hourlyRate) {
    const rate = money(input.hourlyRate);
    const hours = money(input.scheduledHoursPerDay && money(input.scheduledHoursPerDay).gt(0) ? input.scheduledHoursPerDay : '8');
    if (rate.gt(0)) {
      rawDaily = rate.mul(hours);
    }
  }
  return {
    rawDaily,
    roundedDailyVnd: toMoney(rawDaily.toDecimalPlaces(0)),
  };
}

/** Computes carried days, payout days, and VND payout amount using decimal.js. */
export function computeYearEndLeaveCarryover(input: LeaveCarryoverCalculationInput): LeaveCarryoverCalculationResult {
  const zero = money('0');
  const rawUnused = money(input.remainingAnnualDays || '0');
  const unused = rawUnused.gt(0) ? roundDays(rawUnused) : zero;
  const rawCap = money(input.maxCarryoverDays || '0');
  const cap = rawCap.gt(0) ? roundDays(rawCap) : zero;

  let carried = zero;
  let payout = zero;
  if (input.payoutMode === 'all') {
    carried = zero;
    payout = unused;
  } else {
    carried = unused.lte(cap) ? unused : cap;
    payout = input.payoutMode === 'excess' ? unused.minus(carried) : zero;
  }

  const { rawDaily, roundedDailyVnd } = computeLeaveDailyWage(input.dailyWageInput);
  const payoutAmount = payout.gt(0) ? toMoney(rawDaily.mul(payout).toDecimalPlaces(0)) : '0';

  return {
    unusedDays: formatDays(unused),
    carriedDays: formatDays(carried),
    payoutDays: formatDays(payout),
    dailyBaseWage: roundedDailyVnd,
    payoutAmount,
  };
}

/** Computes how many carried days were used in Q1 before expiry vs forfeited. */
export function computeCarryoverQ1Expiry(input: {
  carriedDays: string;
  takenAnnualDaysBeforeExpiry: string;
}): LeaveCarryoverExpiryCalculationResult {
  const zero = money('0');
  const carriedRaw = roundDays(money(input.carriedDays || '0'));
  const carried = carriedRaw.gt(0) ? carriedRaw : zero;
  const takenRaw = roundDays(money(input.takenAnnualDaysBeforeExpiry || '0'));
  const taken = takenRaw.gt(0) ? takenRaw : zero;
  const used = taken.lte(carried) ? taken : carried;
  const expired = carried.minus(used);
  return {
    carriedDays: formatDays(carried),
    usedCarriedDays: formatDays(used),
    expiredDays: formatDays(expired),
  };
}

/** Validates and constructs the ISO expiry date (`YYYY-MM-DD`) in `toYear` from an `MM-DD` suffix. */
export function resolveCarryoverExpiryDate(toYear: number, expiryMonthDay: string): string | null {
  const match = new RegExp('^(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$').exec(expiryMonthDay.trim());
  if (!match) return null;
  const candidate = `${String(toYear).padStart(4, '0')}-${match[1]}-${match[2]}`;
  const dt = new Date(`${candidate}T00:00:00Z`);
  if (Number.isNaN(dt.getTime()) || !dt.toISOString().startsWith(`${candidate}T`)) {
    return null;
  }
  return candidate;
}
