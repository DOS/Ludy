// SPDX-License-Identifier: AGPL-3.0-only
// The staff advances still open (#6916) as pure functions: nothing here reads the database. The read (advance-list.ts) hands over each person's balance and the date of their oldest advance not yet settled (found in the
// database over all of the person's lines: First In, First Out, the credits, however late, settle the oldest advances first); this file counts the days it has been open and puts the list in its fixed order. Circular
// 133/2016/TT-BTC Art. 21 keeps the account per person and per advance and sets no day count, so `daysOpen` is only a number to show. Money is decimal.js, never JS numbers.
import type { StaffAdvance } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { canonical } from './money.ts';

// Whole days from one date to a later one (0 when the same day or earlier).
export function daysBetween(from: string, to: string): number {
  const a = Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, Number(from.slice(8, 10)));
  const b = Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, Number(to.slice(8, 10)));
  return Math.max(0, Math.round((b - a) / 86_400_000));
}

export interface PersonAdvance {
  partyId: string;
  name: string;
  // The person's debit minus credit of 141 up to the day read, a decimal string.
  balance: string;
  // The date of the oldest advance their credits do not cover whole, or null when the rule finds none.
  oldestDate: string | null;
}

// The open advances of the persons with a debit balance, oldest unsettled first, ties by the larger balance, then name and id so the order never changes between two reads; a person with no date goes last.
export function buildStaffAdvances(people: readonly PersonAdvance[], asOf: string): { persons: StaffAdvance[]; total: string } {
  const rows = people
    .filter((p) => new Decimal(p.balance).greaterThan(0))
    .map((p) => ({ partyId: p.partyId, name: p.name.slice(0, 300), balance: canonical(new Decimal(p.balance)), oldestDate: p.oldestDate, isOverdue: p.oldestDate === null ? false : daysBetween(p.oldestDate, asOf) > 30, daysOpen: p.oldestDate === null ? null : daysBetween(p.oldestDate, asOf) }));
  rows.sort((a, b) => (a.oldestDate ?? '9999-12-31').localeCompare(b.oldestDate ?? '9999-12-31') || new Decimal(b.balance).comparedTo(a.balance) || a.name.localeCompare(b.name) || a.partyId.localeCompare(b.partyId));
  return { persons: rows, total: canonical(rows.reduce((sum, r) => sum.plus(r.balance), new Decimal(0))) };
}
