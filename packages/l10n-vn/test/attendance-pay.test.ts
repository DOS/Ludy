// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  calculatePayroll,
  calculatePerWorkedDayAllowance,
  evaluateAttendanceBonusPolicy,
  type PayrollEmployment,
  type PayrollMonthInputs,
} from '../src/index.ts';

describe('evaluateAttendanceBonusPolicy (Stage 39A S39A-1, #10359)', () => {
  const strictPolicy = {
    bonusAmount: '500000',
    maxLateCount: 1,
    maxEarlyLeaveCount: 0,
    maxUnpaidLeaveDays: '0',
    minWorkedDays: '22',
    allowMissingCheckout: false,
  };

  it('qualifies when all thresholds are met at exact boundaries', () => {
    const res = evaluateAttendanceBonusPolicy(strictPolicy, {
      lateCount: 1,
      earlyLeaveCount: 0,
      unpaidLeaveDays: '0',
      workedDays: '22',
      missingCheckoutCount: 0,
    });
    expect(res).toEqual({
      qualified: true,
      awardedAmount: '500000',
      forfeitedAmount: '0',
      failedReasons: [],
      nearMiss: false,
      nearMissReason: null,
      margins: {
        lateRemaining: 0,
        earlyLeaveRemaining: 0,
        unpaidLeaveDaysRemaining: '0',
        workedDaysMargin: '0',
        missingCheckoutCount: 0,
      },
    });
  });

  it('flags a near-miss when exceeding late count by 1', () => {
    const res = evaluateAttendanceBonusPolicy(strictPolicy, {
      lateCount: 2,
      earlyLeaveCount: 0,
      unpaidLeaveDays: '0',
      workedDays: '24',
      missingCheckoutCount: 0,
    });
    expect(res.qualified).toBe(false);
    expect(res.awardedAmount).toBe('0');
    expect(res.forfeitedAmount).toBe('500000');
    expect(res.failedReasons).toEqual(['late_count_exceeded']);
    expect(res.nearMiss).toBe(true);
    expect(res.nearMissReason).toBe('late_count_exceeded');
    expect(res.margins.lateRemaining).toBe(-1);
  });

  it('flags a near-miss for 0.5 unpaid leave day or 1 missing checkout, and not a near-miss when multiple rules fail', () => {
    const unpaidNear = evaluateAttendanceBonusPolicy(strictPolicy, {
      lateCount: 0,
      earlyLeaveCount: 0,
      unpaidLeaveDays: '0.5',
      workedDays: '23',
      missingCheckoutCount: 0,
    });
    expect(unpaidNear.nearMiss).toBe(true);
    expect(unpaidNear.nearMissReason).toBe('unpaid_leave_exceeded');
    expect(unpaidNear.margins.unpaidLeaveDaysRemaining).toBe('-0.5');

    const missingNear = evaluateAttendanceBonusPolicy(strictPolicy, {
      lateCount: 0,
      earlyLeaveCount: 0,
      unpaidLeaveDays: '0',
      workedDays: '23',
      missingCheckoutCount: 1,
    });
    expect(missingNear.nearMiss).toBe(true);
    expect(missingNear.nearMissReason).toBe('missing_checkout');

    const multiFail = evaluateAttendanceBonusPolicy(strictPolicy, {
      lateCount: 2,
      earlyLeaveCount: 1,
      unpaidLeaveDays: '0',
      workedDays: '20',
      missingCheckoutCount: 2,
    });
    expect(multiFail.qualified).toBe(false);
    expect(multiFail.nearMiss).toBe(false);
    expect(multiFail.nearMissReason).toBeNull();
    expect(multiFail.failedReasons).toEqual([
      'late_count_exceeded',
      'early_leave_count_exceeded',
      'min_worked_days_not_met',
      'missing_checkout',
    ]);
  });

  it('supports allowMissingCheckout = true and null minWorkedDays', () => {
    const res = evaluateAttendanceBonusPolicy(
      {
        bonusAmount: '300000',
        maxLateCount: 2,
        maxEarlyLeaveCount: 1,
        maxUnpaidLeaveDays: '1',
        minWorkedDays: null,
        allowMissingCheckout: true,
      },
      {
        lateCount: 0,
        earlyLeaveCount: 1,
        unpaidLeaveDays: '0.5',
        workedDays: '10',
        missingCheckoutCount: 3,
      },
    );
    expect(res.qualified).toBe(true);
    expect(res.awardedAmount).toBe('300000');
    expect(res.margins.workedDaysMargin).toBeNull();
  });

  it('rejects negative metrics or non-positive bonusAmount', () => {
    expect(() =>
      evaluateAttendanceBonusPolicy(
        { ...strictPolicy, bonusAmount: '0' },
        { lateCount: 0, earlyLeaveCount: 0, unpaidLeaveDays: '0', workedDays: '22', missingCheckoutCount: 0 },
      ),
    ).toThrow(/bonusAmount/);
    expect(() =>
      evaluateAttendanceBonusPolicy(strictPolicy, {
        lateCount: -1,
        earlyLeaveCount: 0,
        unpaidLeaveDays: '0',
        workedDays: '22',
        missingCheckoutCount: 0,
      }),
    ).toThrow(/lateCount/);
  });
});

describe('calculatePerWorkedDayAllowance (Stage 39A S39A-1, #10359)', () => {
  it('computes lunch allowance within 1,200,000 VND/month PIT-exempt cap', () => {
    const res = calculatePerWorkedDayAllowance({
      code: 'lunch',
      dailyRate: '40000',
      workedDays: '26',
      prorateCapDays: '26',
      month: '2026-10',
    });
    expect(res).toMatchObject({
      effectiveDays: '26',
      capped: false,
      amount: '1040000',
      taxExemptAmount: '1040000',
      taxableAmount: '0',
      capLimit: '1200000',
      capExceeded: false,
    });
    expect(res.capRuleId).toBeTruthy();
  });

  it('splits lunch allowance above 1,200,000 VND/month into exempt and taxable parts', () => {
    const res = calculatePerWorkedDayAllowance({
      code: 'lunch',
      dailyRate: '60000',
      workedDays: '26',
      prorateCapDays: '26',
      month: '2026-10',
    });
    expect(res).toMatchObject({
      effectiveDays: '26',
      capped: false,
      amount: '1560000',
      taxExemptAmount: '1200000',
      taxableAmount: '360000',
      capLimit: '1200000',
      capExceeded: true,
    });
  });

  it('enforces prorateCapDays when workedDays exceeds the cap and handles fractional half-days', () => {
    const capped = calculatePerWorkedDayAllowance({
      code: 'lunch',
      dailyRate: '50000',
      workedDays: '28',
      prorateCapDays: '26',
      month: '2026-10',
    });
    expect(capped.capped).toBe(true);
    expect(capped.effectiveDays).toBe('26');
    expect(capped.amount).toBe('1300000');
    expect(capped.taxExemptAmount).toBe('1200000');
    expect(capped.taxableAmount).toBe('100000');

    const fractional = calculatePerWorkedDayAllowance({
      code: 'lunch',
      dailyRate: '45000',
      workedDays: '15.5',
      prorateCapDays: '26',
      month: '2026-10',
    });
    expect(fractional.amount).toBe('697500');
    expect(fractional.taxExemptAmount).toBe('697500');
    expect(fractional.taxableAmount).toBe('0');
  });

  it('returns zero for zero worked days and respects fully taxable codes', () => {
    const zeroDays = calculatePerWorkedDayAllowance({
      code: 'lunch',
      dailyRate: '45000',
      workedDays: '0',
      prorateCapDays: '26',
      month: '2026-10',
    });
    expect(zeroDays.amount).toBe('0');
    expect(zeroDays.taxExemptAmount).toBe('0');
    expect(zeroDays.taxableAmount).toBe('0');
    expect(zeroDays.capExceeded).toBe(false);

    const responsibility = calculatePerWorkedDayAllowance({
      code: 'responsibility',
      dailyRate: '30000',
      workedDays: '20',
      month: '2026-10',
    });
    expect(responsibility.amount).toBe('600000');
    expect(responsibility.taxExemptAmount).toBe('0');
    expect(responsibility.taxableAmount).toBe('600000');
    expect(responsibility.capLimit).toBe('0');
  });
});

describe('calculatePayroll prorateWithBase guard (Stage 39A S39A-1, #10359)', () => {
  const baseEmployment: PayrollEmployment = {
    region: 'I',
    contract: 'indefinite',
    contractTermMonths: null,
    resident: true,
    insured: true,
    payBasis: 'monthly',
    baseWage: '13000000',
    allowances: [],
    otherRegularPay: '0',
  };

  const monthInputs: PayrollMonthInputs = {
    month: '2026-10',
    standardWorkingDays: '26',
    unpaidLeaveDays: '6',
  };

  it('does not double-prorate a per_worked_day allowance when prorateWithBase is false', () => {
    const meal = calculatePerWorkedDayAllowance({
      code: 'lunch',
      dailyRate: '40000',
      workedDays: '20',
      prorateCapDays: '26',
      month: '2026-10',
    });
    expect(meal.amount).toBe('800000');

    const withPerDay = calculatePayroll(
      {
        ...baseEmployment,
        allowances: [
          {
            label: 'An trua theo ngay cong',
            amount: meal.amount,
            type: 'meal_cash',
            namedInContract: false,
            code: 'lunch',
            exemptAmount: meal.taxExemptAmount,
            prorateWithBase: false,
          },
        ],
      },
      monthInputs,
    );
    // Base wage 13,000,000 * 20 / 26 = 10,000,000; per-worked-day lunch stays full 800,000 (not 800,000 * 20 / 26).
    expect(withPerDay.breakdown.pay.baseWage).toBe('10000000');
    expect(withPerDay.breakdown.pay.allowances).toEqual([{ label: 'An trua theo ngay cong', paid: '800000' }]);
    expect(withPerDay.breakdown.pay.unpaidReduction).toBe('3000000');
    expect(withPerDay.breakdown.tax.exemptMealCash).toBe('800000');
    expect(withPerDay.gross).toBe('10800000');
  });

  it('preserves existing proration behavior when prorateWithBase is omitted (flat_monthly default)', () => {
    const withFlat = calculatePayroll(
      {
        ...baseEmployment,
        allowances: [
          {
            label: 'An trua co dinh',
            amount: '1040000',
            type: 'meal_cash',
            namedInContract: false,
            code: 'lunch',
            exemptAmount: '1040000',
          },
        ],
      },
      monthInputs,
    );
    // 1,040,000 * 20 / 26 = 800,000
    expect(withFlat.breakdown.pay.allowances).toEqual([{ label: 'An trua co dinh', paid: '800000' }]);
    expect(withFlat.breakdown.tax.exemptMealCash).toBe('800000');
  });
});
