// SPDX-License-Identifier: AGPL-3.0-only
// The cash count worksheet (kiểm quỹ, #8158 slice 1), read only: the book balance of each cash account (111) of one legal entity on a date. What was counted, the difference and the voucher it starts are worked
// out in the SPA from the amount a person types; the finance module only answers what the books hold.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const zCashCountWorksheetInput = z.object({ date: zLocalDate, legalEntityId: zId.optional() });
export type CashCountWorksheetInput = z.infer<typeof zCashCountWorksheetInput>;

export const zCashCountAccount = z.object({
  // 111, 1111, 1112 or a sub-account, as the ledger holds it.
  account: z.string(),
  // Debits less credits of the account's lines dated up to the date, a decimal string (positive: cash on hand).
  bookBalance: z.string(),
  // False for a foreign-currency or gold account: its count needs a rate and its own form, so this slice does not offer it.
  supported: z.boolean(),
});

export const zCashCountWorksheet = z.object({
  date: zLocalDate,
  legalEntityId: zId,
  // The books the entity keeps on the date: 'tt133' or 'tt99' for a company, 'household' for a household business.
  books: z.enum(['tt133', 'tt99', 'household']),
  // False when the entity keeps no cash book to read a balance from (a household not on the income method): the accounts are then empty and the screen shows the balance blank.
  bookAvailable: z.boolean(),
  accounts: z.array(zCashCountAccount),
});
export type CashCountWorksheet = z.infer<typeof zCashCountWorksheet>;
