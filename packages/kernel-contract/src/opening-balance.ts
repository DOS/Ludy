// Opening balances from Excel (issue #320): the trial balance at a date, read from the template in the browser and
// sent as plain strings, checked by the finance module and posted as one opening entry. The module decides every rule;
// the SPA only shows the answer.
import { z } from 'zod';
import { zId, zLocalDate, zMoney } from './schemas.ts';

// A trial balance of a small firm has tens to a few hundred accounts; the cap keeps a request well under the API's
// body limit.
export const OPENING_BALANCE_MAX_ROWS = 1000;

// One row of the sheet as read, cells as text. An amount is a number cell's stored value as is, or a text cell after
// normalizeAmountText; the module parses and checks it. rowNo is the sheet's row number, for messages.
// The party (#689) is optional and only for receivables (131) and payables (331) rows: a customer or vendor by tax
// code, or by name when it has none. A template without the party columns sends neither.
// Open invoices behind a 131 or 331 party line (#6905) are optional too: invoiceNumber and issueDate (plus optional
// dueDate) let one party repeat across rows, which are summed into one journal line and saved as opening_invoice rows.
export const zOpeningBalanceRow = z.object({
  rowNo: z.number().int().positive(),
  accountCode: z.string().max(50),
  accountName: z.string().max(200),
  debit: z.string().max(50),
  credit: z.string().max(50),
  partyTaxCode: z.string().max(50).optional(),
  partyName: z.string().max(200).optional(),
  invoiceNumber: z.string().max(100).optional(),
  issueDate: z.string().max(50).optional(),
  dueDate: z.string().max(50).optional(),
});
export type OpeningBalanceRow = z.infer<typeof zOpeningBalanceRow>;

export const zOpeningBalanceImport = z.object({
  // The balances as at the end of this day; the entry is dated on it.
  asOf: zLocalDate,
  rows: z.array(zOpeningBalanceRow).max(OPENING_BALANCE_MAX_ROWS),
  // Each legal entity has its own opening entry (#1280): legalEntityId as in zLegalEntityChoice.
  legalEntityId: zId.optional(),
});
export type OpeningBalanceImport = z.infer<typeof zOpeningBalanceImport>;

// Problems of one row. An amount is a whole number of VND, as text or a number cell.
export const OPENING_ROW_ERRORS = [
  // Amounts but no account code.
  'ACCOUNT_MISSING',
  // Not an account of the org's chart of accounts.
  'ACCOUNT_UNKNOWN',
  // An account the org no longer uses.
  'ACCOUNT_INACTIVE',
  // The same account on more than one row (for 131 and 331, the same account and party).
  'ACCOUNT_DUPLICATE',
  // A party on an account that is not a receivable or a payable (131, 331 and their sub-accounts).
  'PARTY_NOT_ALLOWED',
  // A party tax code that is not one (10 digits, 10 digits and a 3-digit branch, or 12 digits).
  'PARTY_TAX_CODE_INVALID',
  // Invoice details on an account that is not 131* or 331* (#6905).
  'INVOICE_NOT_ALLOWED',
  // Invoice details on a 131* or 331* row without a customer or vendor (#6905).
  'INVOICE_PARTY_REQUIRED',
  // Invoice details on the wrong side (credit on 131*, debit on 331*, or both debit and credit) (#6905).
  'INVOICE_WRONG_SIDE',
  // Missing or overly long (> 50 chars) invoice number when invoice date or due date is given (#6905).
  'INVOICE_NUMBER_REQUIRED',
  // Missing issue date when invoice number or due date is given (#6905).
  'INVOICE_ISSUE_DATE_REQUIRED',
  // Issue date or due date is not a valid calendar date (#6905).
  'INVOICE_DATE_INVALID',
  // Issue date is after the opening balance date (#6905).
  'INVOICE_ISSUE_AFTER_OPENING',
  // Due date is before the issue date (#6905).
  'INVOICE_DUE_BEFORE_ISSUE',
  // Same invoice number appears more than once for the same account and party (#6905).
  'INVOICE_DUPLICATE',
  // An invoice row has no positive amount (#6905).
  'INVOICE_AMOUNT_REQUIRED',
  // Not a number.
  'AMOUNT_INVALID',
  'AMOUNT_NEGATIVE',
  // VND has no decimals.
  'AMOUNT_FRACTION',
  'AMOUNT_TOO_LARGE',
] as const;
export type OpeningRowError = (typeof OPENING_ROW_ERRORS)[number];

// Problems of the entry as a whole.
export const OPENING_ENTRY_ERRORS = [
  // No row has an amount.
  'NO_BALANCES',
  // Total debit and total credit differ.
  'UNBALANCED',
  // The org already has an opening entry that is not reversed.
  'OPENING_EXISTS',
  // Other entries are dated on or before the date: the opening balances must come first.
  'AFTER_ENTRIES',
] as const;
export type OpeningEntryError = (typeof OPENING_ENTRY_ERRORS)[number];

const zBookTotalAmount = z.string().regex(/^-?\d{1,24}(?:\.\d{1,4})?$/, 'book-currency amount');

export const zOpeningBalancePreview = z.object({
  asOf: zLocalDate,
  rows: z.array(
    z.object({
      rowNo: z.number().int().positive(),
      accountCode: z.string(),
      // The name in the chart of accounts, or the one in the file when the code is not in the chart.
      accountName: z.string(),
      // Parsed amounts, or null when the cell is not a valid amount.
      debit: zMoney.nullable(),
      credit: zMoney.nullable(),
      // The row's party as read (#689): the tax code normalized when it is valid, as written otherwise.
      partyTaxCode: z.string().nullable(),
      partyName: z.string().nullable(),
      // The row's open invoice details as read (#6905): normalized YYYY-MM-DD when valid, as written otherwise.
      invoiceNumber: z.string().nullable(),
      issueDate: z.string().nullable(),
      dueDate: z.string().nullable(),
      // No amount on either side: the row is left out of the entry.
      skipped: z.boolean(),
      errors: z.array(z.enum(OPENING_ROW_ERRORS)),
    }),
  ),
  // Book-currency totals (up to 4 decimals). Each amount fits an amount column, but their sum over many rows may not, so no 16-digit limit here.
  totals: z.object({ debit: zBookTotalAmount, credit: zBookTotalAmount, difference: zBookTotalAmount }),
  errors: z.array(z.enum(OPENING_ENTRY_ERRORS)),
  // The opening entry in force (not reversed), which must be reversed before another is posted.
  openingEntry: z.object({ id: zId, entryDate: zLocalDate }).nullable(),
  // The earliest entry that is not an opening entry or its reversal.
  firstEntryDate: zLocalDate.nullable(),
  // The number of journal lines the entry would have.
  lines: z.number().int().nonnegative(),
  // The number of opening invoices that will be saved with the entry (#6905).
  invoices: z.number().int().nonnegative(),
  ok: z.boolean(),
});
export type OpeningBalancePreview = z.infer<typeof zOpeningBalancePreview>;

// A text cell as people type amounts in Vietnam: spaces and thousands separators ("1.500.000", "1,500,000",
// "1 500 000") are dropped, since VND has no decimals; a lone "-" means none. Anything else is returned compacted for
// the module to judge ("1.5" is refused there as a fraction, "1,5" as not a number). Number cells never go through
// this: their stored value is sent as it is, so 1.125 stays a fraction instead of becoming 1125.
// The first group has no leading zero: "0.500" is a fraction, not five hundred.
const GROUPED = /^[1-9]\d{0,2}(?:([.,])\d{3})(?:\1\d{3})*$/;
export function normalizeAmountText(text: string): string {
  const compact = text.replace(/[\s  ]/g, '');
  if (compact === '' || compact === '-') return '';
  return GROUPED.test(compact) ? compact.replace(/[.,]/g, '') : compact;
}
