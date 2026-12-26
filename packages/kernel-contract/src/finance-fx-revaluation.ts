// SPDX-License-Identifier: AGPL-3.0-only
// The year-end revaluation worksheet of foreign-currency balances (#6896, slice 1): for one legal entity and a reporting date, every open foreign-currency item with its VND book value, the rate the user
// types per currency, the revalued VND amount and the difference. Read only: nothing is posted, nothing is stored, and the worksheet says so on its face. Rates are never fixed or fetched. Plan and
// citations: docs/plan/fx-revaluation.md (TT133/2016 Điều 52 and Điều 11 khoản 6; TT99/2025 Phụ lục II, tài khoản 413, and Điều 5). The rule is ONE rate for assets and liabilities, the average of the bank's
// buying and selling transfer rates, of the bank the business usually uses; the difference goes through 413 (netted, then 515 or 635) under TT133 and straight to 515 or 635 under TT99.
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { zAccountCode, zExchangeRate, zId, zLocalDate, zMoney } from './schemas.ts';

// A three-letter currency code; handlers enforce currency !== orgBookCurrency(ctx) dynamically.
const zForeignCurrency = z.string().regex(/^[A-Z]{3}$/);

export const FX_REVALUATION_RATES_MAX = 20;
export const FX_REVALUATION_ITEMS_MAX = 50;
export const FX_REVALUATION_EXCLUDED_MAX = 200;
// Open invoices read per side; more than this is not given (the worksheet says so), never cut silently.
export const FX_REVALUATION_INVOICES_MAX = 500;

export const zFxRevaluationRate = z.object({ currency: zForeignCurrency, rate: zExchangeRate });

// A balance the ledger cannot give (it keeps VND only): cash and bank in foreign currency, loans, deposits and margins. `bookVnd` is what the books hold for it; left out, the ledger's balance of the account on the date is used.
export const zFxRevaluationItem = z.object({
  account: zAccountCode,
  currency: zForeignCurrency,
  label: z.string().trim().max(200).optional(),
  // The foreign balance, a positive amount (or zero).
  foreignBalance: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/, 'decimal string'),
  bookVnd: zMoney.optional(),
});
export type FxRevaluationItem = z.infer<typeof zFxRevaluationItem>;

export const zFxRevaluationInput = z.object({
  asOf: zLocalDate,
  legalEntityId: zId.optional(),
  // One rate per currency, typed by the user.
  rates: z.array(zFxRevaluationRate).max(FX_REVALUATION_RATES_MAX).default([]),
  // The bank whose rate was used: shown on the worksheet and never used in a calculation (TT99 asks for it in the notes).
  bankName: z.string().trim().max(200).optional(),
  items: z.array(zFxRevaluationItem).max(FX_REVALUATION_ITEMS_MAX).default([]),
  // Open invoices the user leaves out (for example a receivable already provisioned as doubtful, which TT99 does not revalue).
  excludedDocumentIds: z.array(zId).max(FX_REVALUATION_EXCLUDED_MAX).default([]),
});
export type FxRevaluationInput = z.infer<typeof zFxRevaluationInput>;

export const FX_REVALUATION_OUTCOMES = ['gain', 'loss', 'none', 'needs_rate'] as const;
export const zFxRevaluationOutcome = z.enum(FX_REVALUATION_OUTCOMES);
export type FxRevaluationOutcome = z.infer<typeof zFxRevaluationOutcome>;

// invoice: an open foreign-currency purchase (331) or sale (131) invoice, from the books. typed: a row the user entered.
export const zFxRevaluationRow = z.object({
  source: z.enum(['invoice', 'typed']),
  side: z.enum(['asset', 'liability']),
  account: z.string(),
  documentId: zId.nullable(),
  // The party of an invoice row, for the 131 or 331 line of an entry posted from the worksheet (#6934); null for a typed row.
  partyId: zId.nullable(),
  label: z.string(),
  currency: z.string(),
  foreignBalance: zMoney,
  bookVnd: zMoney,
  // Where the VND book value comes from: the invoice (what is left of it), the ledger balance of the typed account on the date, or typed.
  bookSource: z.enum(['invoice', 'ledger', 'typed']),
  rate: zExchangeRate.nullable(),
  revaluedVnd: zMoney.nullable(),
  // Revalued less book for an asset, book less revalued for a liability: above zero is a gain, below zero a loss. Null while the currency has no rate.
  difference: zMoney.nullable(),
  outcome: zFxRevaluationOutcome,
  // The user left it out: listed, never counted.
  excluded: z.boolean(),
});
export type FxRevaluationRow = z.infer<typeof zFxRevaluationRow>;

// What the rule leaves out of the revaluation: listed on the screen, never computed. TT133 Điều 52 khoản 1.5 and TT99 Phụ lục II TK 413 mục 1.3.b; `provisioned` is TT99 only (TK 413 mục 1.5.1).
export const FX_NOT_REVALUED = ['prepaid_to_suppliers', 'prepaid_expenses', 'advances_from_customers', 'deferred_revenue', 'provisioned_receivables'] as const;
export const zFxNotRevalued = z.enum(FX_NOT_REVALUED);
export type FxNotRevalued = z.infer<typeof zFxNotRevalued>;

export const zFxRevaluationTotals = z.object({ gain: zMoney, loss: zMoney, net: zMoney });
export type FxRevaluationTotals = z.infer<typeof zFxRevaluationTotals>;

export const zFxRevaluation = z.object({
  asOf: zLocalDate,
  legalEntityId: zId,
  // The books the entity keeps on the date, and where the difference goes under them: TT133 through 413 (netted, then closed to 515 or 635), TT99 straight to 515 or 635, international regimes straight to 7050 or 7150.
  regime: zAccountingRegime,
  destination: z.enum(['tt133_413_net', 'tt99_direct', 'intl_direct']),
  bankName: z.string().nullable(),
  // The currencies found in the rows, each with the rate typed (null when none): the screen asks for one rate per currency.
  currencies: z.array(z.object({ currency: z.string(), rate: zExchangeRate.nullable() })),
  rows: z.array(zFxRevaluationRow),
  // Counted rows only (not excluded, with a rate): per currency and over all, in VND.
  byCurrency: z.array(z.object({ currency: z.string(), gain: zMoney, loss: zMoney, net: zMoney })),
  totals: zFxRevaluationTotals,
  // Rows that wait for a rate (not excluded).
  needsRate: z.number().int().nonnegative(),
  // Open invoices found past FX_REVALUATION_INVOICES_MAX on either side: the worksheet is then incomplete and says so.
  truncated: z.boolean(),
  notRevalued: z.array(zFxNotRevalued),
  // Always true until the accountant confirms the rule and the worksheet (số liệu tạm): the screen says so on its face. Nothing is posted.
  provisional: z.literal(true),
});
export type FxRevaluation = z.infer<typeof zFxRevaluation>;

// The key of the entry made from the worksheet (#6934): a tag in the voucher's description, as the CIT entry's and the VAT offset's are. The server refuses a second entry, or a second proposal, for the same legal entity and
// reporting date while one stands or waits (finance.journal_voucher.prepare and the approval), and the card reads it to show the entry instead of the button. The date is the reporting date, not the voucher's date.
export const fxRevalKey = (asOf: string): string => `[fx-reval:${asOf}]`;

const FX_REVAL_KEY = /\[fx-reval:(\d{4}-\d{2}-\d{2})\]/;

// The reporting date a description's key names, or null for a description with none (or a date that is not one).
export function parseFxRevalKey(description: string): string | null {
  const date = FX_REVAL_KEY.exec(description)?.[1];
  if (!date) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date ? null : date;
}
