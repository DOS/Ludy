// SPDX-License-Identifier: AGPL-3.0-only
// Cash on hand below zero (#6769) as pure functions: the days of a month on which a cash account ends the day below zero, the first day a cash payment would take it below zero, and the warning's words. The reads
// are checked in apps/kernel/test/finance-cash-negative.db.test.ts.
import { describe, expect, it } from 'vitest';
import { firstNegativeAfter, negativeCashCheck, negativeCashDays, type DailyCash } from '../src/domain/cash-balance.ts';

const day = (account: string, date: string, net: string): DailyCash => ({ account, day: date, net });

describe('negativeCashDays', () => {
  it('counts every day of the month the balance ends below zero, a negative balance that lasts counting on each day', () => {
    // Paid 3,000,000 on the 5th before the 4,000,000 received on the 9th: negative on the 5th, 6th, 7th and 8th, back to 1,000,000 on the 9th.
    const rows = [day('1111', '2026-10-05', '-3000000'), day('1111', '2026-10-09', '4000000')];
    expect(negativeCashDays(rows, '2026-10-01', '2026-10-31')).toEqual(['2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08']);
  });

  it('carries the balance in from the months before, and reads nothing after the month', () => {
    // 2,000,000 in on 28 September, 2,500,000 out on 2 October: negative from the 2nd. A receipt on 1 November does not change October.
    const rows = [day('1111', '2026-09-28', '2000000'), day('1111', '2026-10-02', '-2500000'), day('1111', '2026-11-01', '9000000')];
    const october = negativeCashDays(rows, '2026-10-01', '2026-10-31');
    expect(october[0]).toBe('2026-10-02');
    expect(october).toHaveLength(30);
    // A balance already below zero on the first day counts from the first day.
    expect(negativeCashDays([day('1111', '2026-09-30', '-1')], '2026-10-01', '2026-10-03')).toEqual(['2026-10-01', '2026-10-02', '2026-10-03']);
  });

  it('judges each cash account on its own: a positive account does not cover a negative one, and a day is counted once', () => {
    const rows = [day('1111', '2026-10-03', '5000000'), day('1112', '2026-10-03', '-100'), day('1112', '2026-10-04', '-200'), day('1111', '2026-10-04', '-9000000')];
    expect(negativeCashDays(rows, '2026-10-01', '2026-10-05')).toEqual(['2026-10-03', '2026-10-04', '2026-10-05']);
  });

  it('reads a balance of exactly zero and no movement as not negative', () => {
    expect(negativeCashDays([day('1111', '2026-10-02', '100'), day('1111', '2026-10-02', '-100')], '2026-10-01', '2026-10-31')).toEqual([]);
    expect(negativeCashDays([], '2026-10-01', '2026-10-31')).toEqual([]);
  });
});

describe('firstNegativeAfter', () => {
  const rows = [{ day: '2026-10-01', net: '5000000' }, { day: '2026-10-10', net: '-2000000' }, { day: '2026-10-20', net: '1000000' }];

  it('is null when the balance stays at or above zero on its date and every later day', () => {
    expect(firstNegativeAfter(rows, '2026-10-05', '3000000')).toBeNull();
    // Exactly empty is not negative.
    expect(firstNegativeAfter([{ day: '2026-10-01', net: '5000000' }], '2026-10-05', '5000000')).toBeNull();
    expect(firstNegativeAfter([], '2026-10-05', '0')).toBeNull();
  });

  it('is the payment date when the cash is short that day, with the balance left', () => {
    expect(firstNegativeAfter(rows, '2026-10-05', '6000000')).toEqual({ day: '2026-10-05', balance: '-1000000' });
    // Nothing in the books before the date: the whole payment is the shortfall.
    expect(firstNegativeAfter(rows, '2026-09-20', '700000')).toEqual({ day: '2026-09-20', balance: '-700000' });
  });

  it('is a later day when the payment dated early takes the cash from a day that was fine until then', () => {
    // 5,000,000 on hand on the 5th, 3,000,000 left on the 10th after the 2,000,000 paid out: a 4,000,000 payment on the 5th is fine that day and short from the 10th.
    expect(firstNegativeAfter(rows, '2026-10-05', '4000000')).toEqual({ day: '2026-10-10', balance: '-1000000' });
  });
});

describe('negativeCashCheck', () => {
  it('is a non-blocking warning of its own, outside the anomaly family, that names the account, the first day and the shortfall', () => {
    const check = negativeCashCheck({ account: '1111', day: '2026-10-05', balance: '-1234567' });
    expect(check).toMatchObject({ id: 'cash_balance', status: 'warn', code: 'cash_balance.negative', params: { account: '1111', date: '2026-10-05', amount: '1234567' } });
    // An anomaly id would make the proposal approved one by one and would be read by the pay run's cash check.
    expect(check.id.startsWith('anomaly')).toBe(false);
    expect(check.message).toContain('1.234.567 đồng');
    expect(check.message).toContain('05/10/2026');
  });
});
