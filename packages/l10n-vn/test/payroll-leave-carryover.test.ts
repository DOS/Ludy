// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 11B (#6514) deterministic leave carry-over, Q1 expiry, and decimal.js VND payout math.
import { describe, expect, it } from 'vitest';
import {
  HR_CARRYOVER_DEFAULT_EXPIRY_MONTH_DAY,
  HR_CARRYOVER_DEFAULT_MAX_DAYS,
  computeCarryoverQ1Expiry,
  computeLeaveDailyWage,
  computeYearEndLeaveCarryover,
  resolveCarryoverExpiryDate,
} from '../src/index.ts';

describe('Vietnam annual leave carry-over, Q1 expiry, and payout math (#6514)', () => {
  it('computes carry-over capped at maxCarryoverDays with zero, excess, and full payout modes using decimal.js', () => {
    const daily = computeLeaveDailyWage({ baseWage: '26000000' });
    expect(daily.roundedDailyVnd).toBe('1000000');

    const carryOnly = computeYearEndLeaveCarryover({
      remainingAnnualDays: '8.5',
      maxCarryoverDays: HR_CARRYOVER_DEFAULT_MAX_DAYS,
      payoutMode: 'none',
      dailyWageInput: { baseWage: '26000000' },
    });
    expect(carryOnly).toEqual({
      unusedDays: '8.5',
      carriedDays: '5',
      payoutDays: '0',
      dailyBaseWage: '1000000',
      payoutAmount: '0',
    });

    const excess = computeYearEndLeaveCarryover({
      remainingAnnualDays: '8.5',
      maxCarryoverDays: HR_CARRYOVER_DEFAULT_MAX_DAYS,
      payoutMode: 'excess',
      dailyWageInput: { baseWage: '26000000' },
    });
    expect(excess).toEqual({
      unusedDays: '8.5',
      carriedDays: '5',
      payoutDays: '3.5',
      dailyBaseWage: '1000000',
      payoutAmount: '3500000',
    });

    const fullCash = computeYearEndLeaveCarryover({
      remainingAnnualDays: '4',
      maxCarryoverDays: HR_CARRYOVER_DEFAULT_MAX_DAYS,
      payoutMode: 'all',
      dailyWageInput: { baseWage: '15000000' },
    });
    // 15,000,000 / 26 * 4 = 2,307,692.307... -> 2307692
    expect(fullCash.carriedDays).toBe('0');
    expect(fullCash.payoutDays).toBe('4');
    expect(fullCash.payoutAmount).toBe('2307692');
  });

  it('supports hourly workers when baseWage is 0 and computes Q1 expiry cleanly', () => {
    const hourly = computeYearEndLeaveCarryover({
      remainingAnnualDays: '2.5',
      maxCarryoverDays: '0',
      payoutMode: 'all',
      dailyWageInput: {
        baseWage: '0',
        payBasis: 'hourly',
        hourlyRate: '75000',
        scheduledHoursPerDay: '8',
      },
    });
    expect(hourly.dailyBaseWage).toBe('600000');
    expect(hourly.payoutAmount).toBe('1500000');

    expect(
      computeCarryoverQ1Expiry({
        carriedDays: '5',
        takenAnnualDaysBeforeExpiry: '2.5',
      }),
    ).toEqual({
      carriedDays: '5',
      usedCarriedDays: '2.5',
      expiredDays: '2.5',
    });

    expect(
      computeCarryoverQ1Expiry({
        carriedDays: '5',
        takenAnnualDaysBeforeExpiry: '7',
      }),
    ).toEqual({
      carriedDays: '5',
      usedCarriedDays: '5',
      expiredDays: '0',
    });
  });

  it('validates expiry MM-DD against the target calendar year', () => {
    expect(resolveCarryoverExpiryDate(2027, HR_CARRYOVER_DEFAULT_EXPIRY_MONTH_DAY)).toBe('2027-03-31');
    expect(resolveCarryoverExpiryDate(2028, '02-29')).toBe('2028-02-29');
    expect(resolveCarryoverExpiryDate(2027, '02-29')).toBeNull();
    expect(resolveCarryoverExpiryDate(2027, '04-31')).toBeNull();
  });
});
