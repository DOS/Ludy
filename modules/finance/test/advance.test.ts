// SPDX-License-Identifier: AGPL-3.0-only
// The staff advances still open (#6916) as pure functions: the days an advance has been open and the fixed order of the list (oldest first, ties by the larger balance, then name and id, a person with no date last). The oldest
// unsettled advance itself (First In, First Out) is worked out in the database and tested on a real ledger in finance-advance-list.db.test.ts.
import { describe, expect, it } from 'vitest';
import { buildStaffAdvances, daysBetween, type PersonAdvance } from '../src/domain/advance.ts';

describe('daysBetween', () => {
  it('counts whole days, across months and leap years, and never goes below 0', () => {
    expect(daysBetween('2026-01-10', '2026-01-10')).toBe(0);
    expect(daysBetween('2026-01-31', '2026-03-01')).toBe(29);
    expect(daysBetween('2024-02-28', '2024-03-01')).toBe(2);
    expect(daysBetween('2026-12-31', '2026-01-01')).toBe(0);
  });
});

const person = (partyId: string, name: string, balance: string, oldestDate: string | null): PersonAdvance => ({ partyId, name, balance, oldestDate });

describe('buildStaffAdvances', () => {
  const asOf = '2026-12-06';
  it('lists only the persons with a debit balance, with the oldest unsettled date and the days open', () => {
    const built = buildStaffAdvances([person('b', 'An', '300', '2026-01-10'), person('a', 'Bình', '0', '2026-02-01'), person('c', 'Chi', '-50', '2026-02-01')], asOf);
    expect(built.persons).toEqual([{ partyId: 'b', name: 'An', balance: '300', oldestDate: '2026-01-10', isOverdue: true, daysOpen: 330 }]);
    expect(built.total).toBe('300');
  });

  it('orders oldest first, ties by the larger balance, then name and id', () => {
    const built = buildStaffAdvances(
      [person('3', 'Cúc', '100', '2026-03-01'), person('2', 'Bảo', '500', '2026-03-01'), person('1', 'An', '100', '2026-03-01'), person('4', 'Dũng', '50', '2026-02-01'), person('0', 'An', '100', '2026-03-01')],
      asOf,
    );
    expect(built.persons.map((p) => p.partyId)).toEqual(['4', '2', '0', '1', '3']);
    expect(built.total).toBe('850');
  });

  it('puts a person with no date last, with no days, never today', () => {
    const built = buildStaffAdvances([person('b', 'Bình', '9000', null), person('a', 'An', '100', '2026-02-01')], asOf);
    expect(built.persons.map((p) => [p.partyId, p.oldestDate, p.isOverdue, p.daysOpen])).toEqual([['a', '2026-02-01', true, 308], ['b', null, false, null]]);
    expect(built.total).toBe('9100');
  });

  it('keeps decimal balances exact', () => {
    expect(buildStaffAdvances([person('a', 'An', '100.10', '2026-02-01'), person('b', 'Bình', '0.20', '2026-02-02')], asOf).total).toBe('100.3');
  });
});
