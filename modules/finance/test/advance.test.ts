// SPDX-License-Identifier: AGPL-3.0-only
// The staff advances still open (#6916) as pure functions: the oldest advance a person's credits do not cover (First In, First Out), the days it has been open, and the fixed order of the list (oldest first, ties by the larger
// balance, then name and id). The read and the database are in finance-advance-list.db.test.ts.
import { describe, expect, it } from 'vitest';
import { buildStaffAdvances, daysBetween, oldestOpenAdvance, type PersonMovements } from '../src/domain/advance.ts';

const adv = (date: string, debit: string) => ({ date, debit, credit: '0' });
const settle = (date: string, credit: string) => ({ date, debit: '0', credit });

describe('oldestOpenAdvance', () => {
  it('is the first advance when nothing is settled', () => {
    expect(oldestOpenAdvance([adv('2026-01-10', '500'), adv('2026-02-10', '300')])).toEqual({ date: '2026-01-10', left: '500' });
  });
  it('is still the first advance after a partial settlement, with what is left of it', () => {
    expect(oldestOpenAdvance([adv('2026-01-10', '500'), settle('2026-01-20', '200'), adv('2026-02-10', '300')])).toEqual({ date: '2026-01-10', left: '300' });
  });
  it('moves to the second advance when one credit covers the first whole', () => {
    expect(oldestOpenAdvance([adv('2026-01-10', '500'), adv('2026-02-10', '300'), settle('2026-03-01', '500')])).toEqual({ date: '2026-02-10', left: '300' });
  });
  it('lets one credit span two advances', () => {
    expect(oldestOpenAdvance([adv('2026-01-10', '500'), adv('2026-02-10', '300'), adv('2026-03-10', '200'), settle('2026-03-15', '900')])).toEqual({ date: '2026-03-10', left: '100' });
  });
  it('is null when the credits cover every advance exactly, or more', () => {
    expect(oldestOpenAdvance([adv('2026-01-10', '500'), settle('2026-01-20', '500')])).toBeNull();
    expect(oldestOpenAdvance([adv('2026-01-10', '500'), settle('2026-01-20', '600')])).toBeNull();
    expect(oldestOpenAdvance([])).toBeNull();
  });
  it('works with decimals', () => {
    expect(oldestOpenAdvance([adv('2026-01-10', '100.10'), settle('2026-01-20', '0.04')])).toEqual({ date: '2026-01-10', left: '100.06' });
  });
});

describe('daysBetween', () => {
  it('counts whole days, across months and leap years, and never goes below 0', () => {
    expect(daysBetween('2026-01-10', '2026-01-10')).toBe(0);
    expect(daysBetween('2026-01-31', '2026-03-01')).toBe(29);
    expect(daysBetween('2024-02-28', '2024-03-01')).toBe(2);
    expect(daysBetween('2026-12-31', '2026-01-01')).toBe(0);
  });
});

const person = (partyId: string, name: string, balance: string, movements: PersonMovements['movements']): PersonMovements => ({ partyId, name, balance, movements });

describe('buildStaffAdvances', () => {
  const asOf = '2026-12-06';
  it('lists only the persons with a debit balance, with the oldest unsettled date and the days open', () => {
    const built = buildStaffAdvances(
      [
        person('b', 'An', '300', [adv('2026-01-10', '500'), settle('2026-01-20', '200')]),
        person('a', 'Bình', '0', [adv('2026-02-01', '100'), settle('2026-02-02', '100')]),
        person('c', 'Chi', '-50', [adv('2026-02-01', '100'), settle('2026-02-02', '150')]),
      ],
      asOf,
    );
    expect(built.persons).toEqual([{ partyId: 'b', name: 'An', balance: '300', oldestDate: '2026-01-10', daysOpen: 330 }]);
    expect(built.total).toBe('300');
  });

  it('orders oldest first, ties by the larger balance, then name and id', () => {
    const built = buildStaffAdvances(
      [
        person('3', 'Cúc', '100', [adv('2026-03-01', '100')]),
        person('2', 'Bảo', '500', [adv('2026-03-01', '500')]),
        person('1', 'An', '100', [adv('2026-03-01', '100')]),
        person('4', 'Dũng', '50', [adv('2026-02-01', '50')]),
        person('0', 'An', '100', [adv('2026-03-01', '100')]),
      ],
      asOf,
    );
    expect(built.persons.map((p) => p.partyId)).toEqual(['4', '2', '0', '1', '3']);
    expect(built.total).toBe('850');
  });

  it('falls back to the first line read when the lines show no unsettled advance, and has no date, sorted last, when no line of the person was read', () => {
    const built = buildStaffAdvances([person('b', 'Bình', '9000', []), person('a', 'An', '100', [settle('2026-02-01', '5'), adv('2026-02-02', '5')])], asOf);
    expect(built.persons.map((p) => [p.partyId, p.oldestDate, p.daysOpen])).toEqual([['a', '2026-02-01', 308], ['b', null, null]]);
  });
});
