// SPDX-License-Identifier: AGPL-3.0-only
// The year-end bad-debt provision worksheet (#8159, slice 1; Global pack parity #12439): for one legal entity and a reporting date, the overdue receivables by invoice (the list of #6881), the share of each band, the required provision per invoice
// (the person may override the share of a line, and the override is shown), the allowance balance the books already hold (1110 Global vs 2293 VN) and the top-up or release between them. Read only: nothing is posted or stored. The entry it leads to is
// an ordinary general journal voucher the person fills from the worksheet and an owner approves in the Inbox (finance.journal_voucher.record), so no new write path. Plan and citations: docs/plan/bad-debt-provision.md.
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { CASH_FORECAST_DOCUMENTS_MAX } from './finance-cash-forecast.ts';
import { RECEIVABLE_REVIEW_BANDS } from './receivable-review.ts';
import { zBaseCurrency, zId, zLocalDate, zMoney } from './schemas.ts';

export const BAD_DEBT_OVERRIDES_MAX = 200;
// The most invoices one worksheet holds; it is the bound of the underlying read, so a worksheet that hit a bound says so (`truncated`) and offers no entry.
export const BAD_DEBT_ROWS_MAX = CASH_FORECAST_DOCUMENTS_MAX;

// A share typed for one invoice: a percent from 0 to 100 with at most two decimals, as a decimal string.
export const zBadDebtPercent = z.string().regex(/^(100(\.0{1,2})?|\d{1,2}(\.\d{1,2})?)$/, 'percent from 0 to 100');
export const zBadDebtOverride = z.strictObject({ documentId: zId, percent: zBadDebtPercent });
export type BadDebtOverride = z.infer<typeof zBadDebtOverride>;

export const zBadDebtProvisionInput = z.strictObject({
  // The reporting date; never after today (a later day is today). Left out: today.
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
  // A share per invoice that replaces the table's (Circular 48/2019/TT-BTC Art. 6 cl. 2 pt. c: a debt not yet due, or a loss the business estimates itself). One per invoice; a duplicate or an invoice not on the list is refused.
  overrides: z.array(zBadDebtOverride).max(BAD_DEBT_OVERRIDES_MAX).default([]),
});
export type BadDebtProvisionInput = z.infer<typeof zBadDebtProvisionInput>;

export const zBadDebtRule = z.strictObject({
  // The text the rates come from, shown next to each band.
  source: z.string(),
  validFrom: zLocalDate,
  validTo: zLocalDate,
  // The reporting date is after validTo: the worksheet still computes, and says that the circular may have been replaced.
  expired: z.boolean(),
});

export const zBadDebtRow = z.strictObject({
  documentId: zId,
  partyId: zId,
  partyName: z.string().max(300),
  series: z.string(),
  number: z.string(),
  dueDate: zLocalDate,
  amountDue: zMoney,
  daysOverdue: z.number().int(),
  monthsOverdue: z.number().int().min(0),
  band: z.enum(RECEIVABLE_REVIEW_BANDS),
  // The table's share of the band as a whole percent string, null where the circular sets none (under six months).
  tablePercent: z.string().nullable(),
  // The share used: the override when there is one, else the table's, else "0".
  percent: z.string(),
  overridden: z.boolean(),
  // amountDue x percent, rounded half up to whole dong.
  provision: zMoney,
});

export const BAD_DEBT_KINDS = ['top_up', 'release', 'none'] as const;

export const zBadDebtAccounts = z.strictObject({
  expense: z.string().min(1),
  provision: z.string().min(1),
});
export type BadDebtAccounts = z.infer<typeof zBadDebtAccounts>;

export const zBadDebtProvision = z.strictObject({
  asOf: zLocalDate,
  legalEntityId: zId,
  // Active entity accounting regime on asOf, org book currency, and resolved expense/provision accounts
  // (Global: 6200 / 1110; Vietnam TT133/TT99: 642 / 2293). Optional for backward compatibility.
  regime: zAccountingRegime.optional(),
  bookCurrency: zBaseCurrency.optional(),
  accounts: zBadDebtAccounts.optional(),
  rule: zBadDebtRule,
  rows: z.array(zBadDebtRow),
  // The sum of the rows' provisions.
  required: zMoney,
  // The 2293 balance in the books on the date (credit less debit).
  existing: zMoney,
  // required less existing: positive is a top-up (expense, credit 2293), negative a release (debit 2293, reduces the expense), nil nothing.
  difference: zMoney,
  kind: z.enum(BAD_DEBT_KINDS),
  // The invoices overridden.
  overrideCount: z.number().int().min(0),
  // The 131 balance no invoice covers: it has no due date and is in no band.
  undated: zMoney,
  // A bound of the read was hit: the rows cover what was read, so no entry is offered.
  truncated: z.boolean(),
  // Always true until the accountant confirms the rates and the entry (#61): the screen says so on its face. Nothing is posted.
  provisional: z.literal(true),
});
export type BadDebtProvision = z.infer<typeof zBadDebtProvision>;
export type BadDebtRow = z.infer<typeof zBadDebtRow>;

// The key of the entry made from the worksheet: a tag in the voucher's description, as the FX revaluation's is (fxRevalKey). The server refuses a second entry, or a second proposal, for the same legal entity and reporting
// date while one stands or waits (finance.journal_voucher.prepare and the approval), and the card reads it to show the entry instead of the button. The date is the reporting date, not the voucher's date.
export const badDebtKey = (asOf: string): string => `[bad-debt:${asOf}]`;

const BAD_DEBT_KEY = /\[bad-debt:(\d{4}-\d{2}-\d{2})\]/;

// The reporting date a description's key names, or null for a description with none (or a date that is not one).
export function parseBadDebtKey(description: string): string | null {
  const date = BAD_DEBT_KEY.exec(description)?.[1];
  if (!date) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date ? null : date;
}
