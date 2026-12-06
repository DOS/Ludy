// SPDX-License-Identifier: AGPL-3.0-only
// The staff advances (tạm ứng, account 141) still open per person (#6916, slice 1), read only: who holds how much and since when, so a bookkeeper can settle them. Nothing is posted, settled or stored. Circular 133/2016/TT-BTC
// Art. 21 keeps the account per person and per advance (debit = advanced, credit = settled, returned or deducted from pay, debit balance = not yet settled) and sets no number of days: `daysOpen` is a plain display number, never
// a deadline or a warning. Circular 99/2025/TT-BTC for the account was not read in its primary text; it waits for the accountant on #61.
import { z } from 'zod';
import { zId, zLocalDate, zMoney } from './schemas.ts';

// The most persons one answer lists, and the most ledger lines read to find the oldest unsettled advance of each; one more than a bound tells it was hit (`truncated`).
export const STAFF_ADVANCES_PERSONS_MAX = 500;
export const STAFF_ADVANCES_LINES_MAX = 10_000;

export const zStaffAdvancesInput = z.strictObject({
  // The day the read is as of; never after today (a later day is today). Left out: today.
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
});
export type StaffAdvancesInput = z.infer<typeof zStaffAdvancesInput>;

const zStaffAdvance = z.strictObject({
  partyId: zId,
  name: z.string().max(300),
  // What the person still holds: debit minus credit of their 141 lines, a decimal string above zero.
  balance: zMoney,
  // The date of the oldest advance not yet settled (the person's credits settle the oldest advances first) and the whole days from it to the day read. Both null when none of the person's lines was read (the read was cut,
  // `truncated`): the date is then unknown, never guessed.
  oldestDate: zLocalDate.nullable(),
  daysOpen: z.number().int().min(0).nullable(),
});

export const zStaffAdvances = z.strictObject({
  asOf: zLocalDate,
  legalEntityId: zId,
  // Oldest unsettled first, ties by the larger balance, then name and id.
  persons: z.array(zStaffAdvance),
  total: zMoney,
  // The 141 balance of lines that name no person (signed): nobody to settle it against.
  unnamed: zMoney,
  // Persons whose 141 balance is a credit (settled or returned more than was advanced: the company owes them): how many and the sum of their credits.
  overSettled: z.strictObject({ count: z.number().int().min(0), total: zMoney }),
  // A bound was hit: the answer is of the largest balances and the newest lines.
  truncated: z.boolean(),
});
export type StaffAdvances = z.infer<typeof zStaffAdvances>;
export type StaffAdvance = z.infer<typeof zStaffAdvance>;
