// SPDX-License-Identifier: AGPL-3.0-only
// The staff advances still open (#6916) as pure functions: nothing here reads the database. The read (advance-list.ts) hands over each person's 141 lines in order; this file finds the oldest advance not yet settled
// (First In, First Out: the person's credits, however late, settle the oldest advances first), the days it has been open and the fixed order of the list. Circular 133/2016/TT-BTC Art. 21 keeps the account per person and per
// advance and sets no day count, so `daysOpen` is only a number to show. Money is decimal.js, never JS numbers.
import type { StaffAdvance } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { canonical } from './money.ts';

export interface AdvanceMovement {
  // YYYY-MM-DD
  date: string;
  debit: string;
  credit: string;
}

// The date of the first advance (debit, in the order given) that the person's credits do not cover whole, with what is left of it; null when the credits cover every advance. The movements are in date order; a line
// with both sides counts both.
export function oldestOpenAdvance(movements: readonly AdvanceMovement[]): { date: string; left: string } | null {
  let credits = movements.reduce((sum, m) => sum.plus(m.credit), new Decimal(0));
  for (const m of movements) {
    const debit = new Decimal(m.debit);
    if (debit.isZero()) continue;
    if (credits.greaterThanOrEqualTo(debit)) {
      credits = credits.minus(debit);
      continue;
    }
    return { date: m.date, left: canonical(debit.minus(credits)) };
  }
  return null;
}

// Whole days from one date to a later one (0 when the same day or earlier).
export function daysBetween(from: string, to: string): number {
  const a = Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, Number(from.slice(8, 10)));
  const b = Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, Number(to.slice(8, 10)));
  return Math.max(0, Math.round((b - a) / 86_400_000));
}

export interface PersonMovements {
  partyId: string;
  name: string;
  // The person's debit minus credit of 141 up to the day read, a decimal string.
  balance: string;
  movements: readonly AdvanceMovement[];
}

// The open advances of the persons with a debit balance, oldest unsettled first, ties by the larger balance, then name and id so the order never changes between two reads. A person whose lines do not show an
// unsettled advance falls back to the date of their first line read; a person none of whose lines was read (the read was cut) has no date: null, sorted last, never a guess.
export function buildStaffAdvances(people: readonly PersonMovements[], asOf: string): { persons: StaffAdvance[]; total: string } {
  const open = people.filter((p) => new Decimal(p.balance).greaterThan(0));
  const rows = open.map((p) => {
    const oldest = oldestOpenAdvance(p.movements);
    const date = oldest?.date ?? p.movements[0]?.date ?? null;
    return { partyId: p.partyId, name: p.name.slice(0, 300), balance: canonical(new Decimal(p.balance)), oldestDate: date, daysOpen: date === null ? null : daysBetween(date, asOf) };
  });
  rows.sort((a, b) => (a.oldestDate ?? '9999-12-31').localeCompare(b.oldestDate ?? '9999-12-31') || new Decimal(b.balance).comparedTo(a.balance) || a.name.localeCompare(b.name) || a.partyId.localeCompare(b.partyId));
  return { persons: rows, total: canonical(rows.reduce((sum, r) => sum.plus(r.balance), new Decimal(0))) };
}
