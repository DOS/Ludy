// Bank statement import (issue #326, ADR-0021 section 6): the lines of a bank's Excel or CSV export, read in the
// browser and sent as plain strings, then checked and deduplicated by the finance module. The module decides every
// rule; the SPA only finds the columns and shows the answer.
import { z } from 'zod';
import { zOpenForeignInvoice, zVoucherCode } from './cash-voucher.ts';
import { zCloseMonth } from './finance-month-close.ts';
import { PAYROLL_PAYMENT_KINDS } from './hr-payroll.ts';
import {
  BANK_MATCH_REASONS,
  zAccountCode,
  zBankMatchedBy,
  zBaseCurrency,
  zConfidenceReasonCode,
  zConfidenceScore,
  zConfidenceTier,
  zId,
  zLocalDate,
  zMoney,
  zPdfBankCode,
  zVoucherAmount,
  zVoucherType,
} from './schemas.ts';

// A month of a busy account has a few thousand lines; the cap keeps a request well under the API's body limit.
export const BANK_IMPORT_MAX_ROWS = 5000;

// Days after a member's decision (import or skip) when the staged rows of a bank statement (counterparty names, descriptions, the other side's account numbers) are deleted from the Inbox's
// extraction versions (#2195, the pattern of MARKETPLACE_ORIGINAL_RETENTION_DAYS). The decision's summary, the file and its original, and the lines already booked stay. The database
// (ludy_finance.bank_statement_rows_*) refuses anything shorter than 90, so a bug in the job can never delete early.
export const BANK_STATEMENT_ROWS_RETENTION_DAYS = 90;

// One line of the file as read, cells as text: a number cell's stored value as is (an Excel date is its serial
// number), a text cell as typed. moneyIn is the statement's credit ("ghi có"), moneyOut its debit ("ghi nợ"); a file
// with one signed amount column sends it as moneyIn. balance and reference are '' when the file has no such column.
// rowNo is the file's row number, for messages.
export const zBankStatementRow = z.object({
  rowNo: z.number().int().positive(),
  date: z.string().max(40),
  description: z.string().max(1000),
  moneyIn: z.string().max(50),
  moneyOut: z.string().max(50),
  balance: z.string().max(50),
  reference: z.string().max(100),
  // The other side's account number as the file prints it (#2402); absent or '' when the file has no such column.
  counterpartyAccount: z.string().max(40).optional(),
});
export type BankStatementRow = z.infer<typeof zBankStatementRow>;

export const zBankStatementImport = z.object({
  // A bank account of the org: a 112 account or a sub-account under one.
  bankAccount: zAccountCode,
  filename: z.string().max(200),
  rows: z.array(zBankStatementRow).min(1).max(BANK_IMPORT_MAX_ROWS),
  // The legal entity whose books the lines go to (#1280), as in zLegalEntityChoice.
  legalEntityId: zId.optional(),
});
export type BankStatementImport = z.infer<typeof zBankStatementImport>;

// Deterministic read-only PDF bank statement parse contract (Wave 7B-2B, #10905):
// reads an uploaded PDF through the extraction sandbox and returns detected bank code,
// running-balance verification metadata, and parsed rows for human preview before staging/import.
export const zBankStatementParsePdfInput = z.object({
  fileId: zId,
  legalEntityId: zId.optional(),
});
export type BankStatementParsePdfInput = z.infer<typeof zBankStatementParsePdfInput>;

export const zBankStatementParsePdfResult = z.object({
  fileId: zId,
  fileName: z.string().min(1).max(255),
  bankCode: zPdfBankCode,
  accountNumberMask: z.string().max(40).nullable(),
  openingBalance: z.string().max(50).nullable(),
  closingBalance: z.string().max(50).nullable(),
  balanceVerified: z.boolean(),
  balanceMismatchCount: z.number().int().nonnegative(),
  rows: z.array(zBankStatementRow).max(BANK_IMPORT_MAX_ROWS),
  warnings: z.array(z.string().max(500)).max(120),
});
export type BankStatementParsePdfResult = z.infer<typeof zBankStatementParsePdfResult>;

export const BANK_ROW_ERRORS = [
  // Not a day: dd/mm/yyyy (a time may follow), yyyy-mm-dd, or an Excel date.
  'DATE_INVALID',
  // Not a number, negative where a side is expected, more than 2 decimals, or too large.
  'AMOUNT_INVALID',
  // Neither money in nor money out.
  'AMOUNT_MISSING',
  // Both money in and money out on one line.
  'AMOUNT_BOTH',
  'BALANCE_INVALID',
] as const;
export type BankRowError = (typeof BANK_ROW_ERRORS)[number];

// new: stored by the import. duplicate: the account already has this line (same reference, date and amount, or same
// date, amount, balance and occurrence), or the file repeats it. ambiguous: no reference and no balance, and an earlier
// import has a line of the same date and amount; stored, flagged for a person to decide. conflict (#2191): the line's
// reference is one the account (or the file) already has, but with another date or amount, so it is not the same
// transaction twice and is never dropped as a duplicate: stored without a key and flagged, as an ambiguous line is.
export const BANK_LINE_STATUSES = ['new', 'duplicate', 'ambiguous', 'conflict'] as const;
export type BankLineStatus = (typeof BANK_LINE_STATUSES)[number];

// The line a conflicting one clashes with: the date and signed amount the account already holds under its reference.
export const zBankLineClash = z.object({ date: zLocalDate, amount: zMoney });
export type BankLineClash = z.infer<typeof zBankLineClash>;

export const zBankImportPreview = z.object({
  bankAccount: z.string(),
  // The file's order as found: statements list either the oldest or the newest line first.
  order: z.enum(['oldest_first', 'newest_first']),
  rows: z.array(
    z.object({
      rowNo: z.number().int().positive(),
      date: zLocalDate.nullable(),
      description: z.string(),
      // Signed: money in positive, money out negative. Null when the row has an amount error.
      amount: zMoney.nullable(),
      balance: zMoney.nullable(),
      reference: z.string().nullable(),
      // Null for a row with errors.
      status: z.enum(BANK_LINE_STATUSES).nullable(),
      // For a conflict: the line already there under the same reference (the first, when the account holds several).
      clash: zBankLineClash.nullable(),
      errors: z.array(z.enum(BANK_ROW_ERRORS)),
    }),
  ),
  counts: z.object({
    new: z.number().int().nonnegative(),
    duplicate: z.number().int().nonnegative(),
    ambiguous: z.number().int().nonnegative(),
    conflict: z.number().int().nonnegative(),
    invalid: z.number().int().nonnegative(),
  }),
  // Where the account's running balance would not follow from the lines once these are stored: the line's balance
  // is not the balance before it plus its amount. rowNo is the file row, or null for a line stored earlier. A break
  // means a line is missing, doubled or out of order; the import goes ahead and the screen shows it.
  breaks: z.array(z.object({ date: zLocalDate, rowNo: z.number().int().positive().nullable(), expected: zMoney, balance: zMoney })),
  from: zLocalDate.nullable(),
  to: zLocalDate.nullable(),
  // No row has an error: the import can go ahead.
  ok: z.boolean(),
  // Set when the account is fed from a cut-over day on (#4218): the file's lines on or after `from` are skipped (shown as
  // duplicates), `leftOut` of them.
  feed: z.object({ from: zLocalDate, leftOut: z.number().int().nonnegative() }).optional(),
});
export type BankImportPreview = z.infer<typeof zBankImportPreview>;

// The lines of a staged statement (#2191), as they stand against the account now: what the member who decides sees before
// importing. Every conflict comes first, then the file's order; about STATEMENT_LINES_SHOWN lines come back (more when
// there are more conflicts than that), `total` being all.
export const STATEMENT_LINES_SHOWN = 300;
export const zStatementLines = z.object({
  lines: zBankImportPreview.shape.rows,
  total: z.number().int().nonnegative(),
  conflicts: z.number().int().nonnegative(),
  feed: zBankImportPreview.shape.feed,
});
export type StatementLines = z.infer<typeof zStatementLines>;

export const zBankImportResult = z.object({
  importId: zId,
  counts: zBankImportPreview.shape.counts,
  breaks: zBankImportPreview.shape.breaks,
  feed: zBankImportPreview.shape.feed,
});
export type BankImportResult = z.infer<typeof zBankImportResult>;

// The number of a bank account (#2183): what an owner or admin records on a bank account of an entity so a statement file
// that names the number goes to that account without a bank feed. Typed as the bank prints it (spaces, dots or dashes
// between digit groups are dropped); the module keeps the digits, 6 to 20 of them. One number belongs to one bank account
// of an org; a bank account may have several numbers.
export const zBankAccountNumberSet = z.object({
  bankAccount: zAccountCode,
  accountNumber: z.string().trim().min(1).max(40),
  // The entity whose books the account belongs to (as zLegalEntityChoice): the default one when omitted.
  legalEntityId: zId.optional(),
  // The bank the number is at, a code of the bank list (#6709): the payment reminder's VietQR names the bank by it. Omitted: none is said (an existing record keeps the bank it has). null: no bank, said on purpose (#6732): an
  // existing record loses the bank it has, and the QR stays off with none.
  bankCode: z.string().regex(/^[A-Z0-9]{2,12}$/).nullable().optional(),
});
export type BankAccountNumberSet = z.infer<typeof zBankAccountNumberSet>;

export const zBankAccountNumberView = z.object({
  id: zId,
  bankAccount: z.string(),
  // The digits; shown in full to the managers who record it, masked everywhere else (audit rows, the statement card).
  accountNumber: z.string(),
  legalEntityId: zId,
  createdAt: z.string(),
  // The bank code the owner recorded (#6709), null for none; left out by a server that does not know it yet.
  bankCode: z.string().nullable().optional(),
});
export type BankAccountNumberView = z.infer<typeof zBankAccountNumberView>;

// A batch of bank transactions from a feed (ADR-0039, #2044): one bank account of one legal entity, each line as the
// provider reports it, in any order. The finance module checks and stores them as it does a statement's lines
// (ADR-0021 section 6). Every line carries the bank's reference, which makes its key: a feed pulls overlapping windows
// and may start mid-day, where the balance key's occurrence count would store a line twice or drop one, so a line
// without a reference is not a feed line. An adapter maps the bank's own reference (the one statement files print),
// so a transaction that comes again, from the feed or in a file, is stored once. The worker sends it
// (finance.bank.ingest, a system command); people never do.
export const BANK_FEED_MAX_LINES = 5000;
export const zBankFeedCurrency = z.string().regex(/^[A-Z]{3}$/);
export const zBankFeedLine = z.object({
  date: zLocalDate,
  description: z.string().max(1000),
  // Signed: money in positive, money out negative; at most 2 decimals, never zero.
  amount: zMoney,
  balance: zMoney.nullable(),
  reference: z.string().trim().min(1).max(100),
  // ISO 4217 3-letter uppercase currency code when reported by the provider (#12927).
  currency: zBankFeedCurrency.optional(),
});
export type BankFeedLine = z.infer<typeof zBankFeedLine>;
export const zBankFeedIngest = z.strictObject({
  bankAccount: zAccountCode,
  legalEntityId: zId,
  // The adapter the lines came from, as a channel connection names its provider (ADR-0025).
  source: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  lines: z.array(zBankFeedLine).min(1).max(BANK_FEED_MAX_LINES),
});
export type BankFeedIngest = z.infer<typeof zBankFeedIngest>;

// What became of a statement line (#326, stage 2a): nothing yet, a báo Có or báo Nợ proposal waiting for approval, or
// the posted voucher that settles it. A voucher whose entry was reversed settles nothing, so its line is open again.
export const zBankLineState = z.discriminatedUnion('status', [
  z.object({ status: z.literal('open') }),
  z.object({ status: z.literal('proposed'), proposalId: zId }),
  z.object({ status: z.literal('matched'), voucherId: zId, code: zVoucherCode, linkId: zId.optional() }),
]);
export type BankLineState = z.infer<typeof zBankLineState>;

export const zBankLine = z.object({
  id: zId,
  date: zLocalDate,
  description: z.string(),
  amount: zMoney,
  balance: zMoney.nullable(),
  reference: z.string().nullable(),
  ambiguous: z.boolean(),
  importId: zId,
  state: zBankLineState,
});
export type BankLine = z.infer<typeof zBankLine>;

// The stored lines of one bank account for a period, oldest first.
export const zBankLines = z.object({
  bankAccount: z.string(),
  from: zLocalDate,
  to: zLocalDate,
  lines: z.array(zBankLine),
  // Money in and out over the period.
  moneyIn: zMoney,
  moneyOut: zMoney,
});
export type BankLines = z.infer<typeof zBankLines>;

// The most lines finance.bank.platform_lines returns for a range; a fuller answer says `truncated`.
export const BANK_PLATFORM_LINES_LIMIT = 500;
// The statement lines of all of a legal entity's bank and card accounts in a range whose description names one of the
// given names (an ad platform's, slice D2 of Ads), newest first: the line, the account it is on and what became of it.
export const zBankPlatformLines = z.object({
  from: zLocalDate,
  to: zLocalDate,
  lines: z.array(
    z.object({
      id: zId,
      bankAccount: z.string(),
      date: zLocalDate,
      description: z.string(),
      amount: zMoney,
      state: zBankLineState,
    }),
  ),
  truncated: z.boolean(),
});
export type BankPlatformLines = z.infer<typeof zBankPlatformLines>;

export const zBankLineCandidate = z.object({
  party: z.object({ id: zId, name: z.string(), taxCode: z.string().nullable() }),
  reason: z.enum(BANK_MATCH_REASONS),
  invoice: z.object({ series: z.string(), number: z.string() }).optional(),
});
export type BankLineCandidate = z.infer<typeof zBankLineCandidate>;

// Internal transfer between two of the org's own bank accounts (112x <-> 112y, two paired statement lines) or cash
// deposit/withdrawal between cash box 111 and a bank account 112 (single statement line, #6764).
export const BANK_INTERNAL_TRANSFER_BATCH_MAX = 50;
export const zBankInternalTransferCandidate = z.strictObject({
  kind: z.literal('bank_to_bank'),
  counterBankLineId: zId,
  counterBankAccount: zAccountCode,
  counterBankAccountName: z.string(),
  counterDate: zLocalDate,
  counterDescription: z.string(),
  amount: zMoney,
  daysApart: z.number().int().min(0).max(2),
});
export type BankInternalTransferCandidate = z.infer<typeof zBankInternalTransferCandidate>;

export const zBankCashTransferCandidate = z.strictObject({
  kind: z.enum(['cash_deposit', 'cash_withdrawal']),
  counterAccount: zAccountCode,
  counterAccountName: z.string(),
  amount: zMoney,
});
export type BankCashTransferCandidate = z.infer<typeof zBankCashTransferCandidate>;

export const zBankInternalTransferMatch = z.strictObject({
  bankLineId: zId,
  pairs: z.array(zBankInternalTransferCandidate),
  cashTransfer: zBankCashTransferCandidate.nullable(),
});
export type BankInternalTransferMatch = z.infer<typeof zBankInternalTransferMatch>;

export const zBankInternalTransferMatchesInput = z.strictObject({
  bankLineIds: z.array(zId).max(BANK_INTERNAL_TRANSFER_BATCH_MAX),
});
export type BankInternalTransferMatchesInput = z.infer<typeof zBankInternalTransferMatchesInput>;

export const zBankInternalTransferMatches = z.strictObject({
  matches: z.array(zBankInternalTransferMatch),
});
export type BankInternalTransferMatches = z.infer<typeof zBankInternalTransferMatches>;

export const BANK_VOUCHER_LINK_WINDOW_DAYS = 7;

// An already-posted, unreversed, unlinked bank voucher that matches an open bank statement line (#8168).
export const zBankLinkableVoucher = z.object({
  id: zId,
  code: zVoucherCode,
  type: zVoucherType,
  date: zLocalDate,
  amount: zMoney,
  description: z.string(),
  party: z.object({ id: zId, name: z.string() }).nullable(),
  journalEntryId: zId,
  daysApart: z.number().int().min(0).max(BANK_VOUCHER_LINK_WINDOW_DAYS),
});
export type BankLinkableVoucher = z.infer<typeof zBankLinkableVoucher>;

export const zBankLinkableVouchers = z.object({
  bankLineId: zId,
  vouchers: z.array(zBankLinkableVoucher),
});
export type BankLinkableVouchers = z.infer<typeof zBankLinkableVouchers>;

export const zBankLinkVoucherInput = z.object({
  bankLineId: zId,
  voucherId: zId,
  legalEntityId: zId.optional(),
});
export type BankLinkVoucherInput = z.infer<typeof zBankLinkVoucherInput>;

export const zBankLinkVoucherResult = z.object({
  linkId: zId,
  bankLineId: zId,
  voucherId: zId,
  code: zVoucherCode,
});
export type BankLinkVoucherResult = z.infer<typeof zBankLinkVoucherResult>;

export const zBankUnlinkVoucherInput = z
  .object({
    bankLineId: zId.optional(),
    linkId: zId.optional(),
  })
  .refine((v) => Boolean(v.bankLineId) || Boolean(v.linkId), {
    message: 'bankLineId or linkId is required',
  });
export type BankUnlinkVoucherInput = z.infer<typeof zBankUnlinkVoucherInput>;

export const zBankUnlinkVoucherResult = z.object({
  linkId: zId,
  bankLineId: zId,
  voucherId: zId,
});
export type BankUnlinkVoucherResult = z.infer<typeof zBankUnlinkVoucherResult>;

export const OPEN_BANKING_MATCH_RULES = [
  'tingee_va_intent',
  'invoice_ref_exact',
  'gateway_fee_split',
  'counterparty_amount_window',
] as const;
export const zOpenBankingMatchRule = z.enum(OPEN_BANKING_MATCH_RULES);
export type OpenBankingMatchRule = z.infer<typeof zOpenBankingMatchRule>;

export const OPEN_BANKING_PROVIDERS = ['wise', 'stripe', 'plaid', 'gocardless', 'tingee'] as const;
export const zOpenBankingProvider = z.enum(OPEN_BANKING_PROVIDERS);
export type OpenBankingProvider = z.infer<typeof zOpenBankingProvider>;

// Deterministic Open Banking / Tingee VA reconciliation proposal hint (#13002, Wave 27-3).
// Strictly proposal-only: never auto-posts or bypasses human approval.
export const zOpenBankingMatchHint = z.object({
  rule: zOpenBankingMatchRule,
  provider: zOpenBankingProvider.nullable(),
  confidence: zConfidenceTier,
  score: zConfidenceScore,
  currency: z.string().regex(/^[A-Z]{3}$/),
  intentId: zId.optional(),
  daysApart: z.number().int().nonnegative().optional(),
});
export type OpenBankingMatchHint = z.infer<typeof zOpenBankingMatchHint>;

// The báo Có or báo Nợ a statement line makes (finance.bank.line_voucher), for the voucher form: the line, the voucher's
// fixed fields (type, date, bank account and amount follow the line) and the party suggested, if one stands out.
// voucher is null when the line cannot make one: an amount with fractions of a dong.
export const zBankLineVoucher = z.object({
  bankAccount: zAccountCode,
  line: zBankLine,
  voucher: z
    .object({
      type: zVoucherType,
      date: zLocalDate,
      amount: zVoucherAmount,
      // Lý do: the statement's description, cut to what a voucher holds.
      description: z.string().min(1).max(300),
      // 131 for money in, 331 for money out.
      counterAccount: zAccountCode,
    })
    .nullable(),
  suggested: zBankLineCandidate.nullable(),
  candidates: z.array(zBankLineCandidate),
  // Open foreign-currency invoices matching the candidate parties or invoice number in the description (#963).
  foreignInvoices: z.array(zOpenForeignInvoice).optional(),
  // Internal bank-to-bank transfer pairs or cash deposit/withdrawal hint (#6764).
  internalTransfer: zBankInternalTransferMatch.optional(),
  // Already-posted unlinked bank vouchers matching this line's account, direction, amount and +-7d window (#8168).
  existingVouchers: z.array(zBankLinkableVoucher).optional(),
  // Deterministic 3-tier confidence triage (#8838): 'high' never auto-posts or bypasses human confirmation.
  confidenceTier: zConfidenceTier.optional(),
  confidenceScore: zConfidenceScore.optional(),
  confidenceReasons: z.array(zConfidenceReasonCode).optional(),
  // Deterministic Open Banking & Tingee VA reconciliation proposal hint (#13002).
  openBankingHint: zOpenBankingMatchHint.optional(),
});
export type BankLineVoucher = z.infer<typeof zBankLineVoucher>;

// Why an open line needs a look instead of a one-click group (#2385), from the deterministic checks: several parties
// could be meant, only a weak reason (the name, the open balance) points at one, no open invoice of the party equals the
// amount (a partial payment, a bank fee in it), or another line of the same statement names the same invoice.
export const BANK_LOOK_WHY = ['several', 'weak', 'no_invoice', 'duplicate'] as const;
export type BankLookWhy = (typeof BANK_LOOK_WHY)[number];

// An open line with its voucher, sorted into a group by finance.bank.match_groups. A clean line has one exact candidate
// and no warning: the party's tax code or the invoice number is in the description, exactly one party fits, the party's
// open balance covers the amount and one open invoice of it equals the amount. Everything else is `look`, with the
// first reason that kept it out of a clean group.
export const zBankMatchLine = zBankLineVoucher.extend({
  group: z.enum(['clean', 'look']),
  why: z.enum(BANK_LOOK_WHY).nullable(),
});
export type BankMatchLine = z.infer<typeof zBankMatchLine>;

export const zBankMatchGroups = z.object({
  clean: z.array(zBankMatchLine),
  look: z.array(zBankMatchLine),
  // More lines than one read looks at (BANK_SUGGESTIONS_MAX): the period holds lines this answer leaves out.
  more: z.boolean(),
});
export type BankMatchGroups = z.infer<typeof zBankMatchGroups>;

// A line a voucher settles, listed after the fact (#2385): the line, its voucher, who approved it and when, how the party
// was found, and whether the voucher was reversed since (a reversed voucher frees its line).
export const zBankMatchedLine = z.object({
  line: zBankLine,
  voucher: z.object({ id: zId, code: z.string(), type: zVoucherType, date: zLocalDate, amount: zMoney, journalEntryId: zId }),
  party: z.object({ id: zId, name: z.string() }).nullable(),
  proposalId: zId.nullable(),
  // The member who approved the voucher's proposal, while they are a member; null for a voucher posted without one.
  approvedBy: z.object({ name: z.string() }).nullable(),
  approvedAt: z.iso.datetime({ offset: true }).nullable(),
  // Null for a voucher made before the match was recorded, or entered without a line's suggestion.
  matchedBy: zBankMatchedBy.nullable(),
  reversal: z.object({ id: zId, entryDate: zLocalDate }).nullable(),
  // Set when the line was settled via bank_line_voucher_link rather than cash_voucher.bank_line_id (#8168).
  linkId: zId.optional(),
});
export type BankMatchedLine = z.infer<typeof zBankMatchedLine>;

export const zBankMatched = z.object({ items: z.array(zBankMatchedLine), more: z.boolean() });
export type BankMatched = z.infer<typeof zBankMatched>;

// The open statement lines of each bank account (no voucher, none waiting for approval), which the Inbox lists as lines
// to resolve (#326, stage 2b): how many, how many were flagged as ambiguous at import, and the oldest one's date.
export const zBankOpenLines = z.object({
  accounts: z.array(z.object({ bankAccount: z.string(), open: z.number().int().nonnegative(), ambiguous: z.number().int().nonnegative(), oldest: zLocalDate })),
});
export type BankOpenLines = z.infer<typeof zBankOpenLines>;

// A text cell of an amount as banks print them, made plain for the module. Spaces, a "VND", "đ" or "₫" suffix and a
// leading "+" are dropped; "" or "-" means none. With both "." and "," the one written last is the decimal point
// ("1,500,000.50", "1.500.000,50"). With one kind only, groups of three are thousands ("1.500.000", "1,500"), and a
// lone comma followed by other than three digits is a decimal comma ("1,5"). Anything else is returned compacted for
// the module to judge. Number cells never go through this: their stored value is sent as it is.
const STATEMENT_GROUPED = /^-?[1-9]\d{0,2}(?:([.,])\d{3})(?:\1\d{3})*$/;
export function normalizeStatementAmount(text: string): string {
  let compact = text.replace(/[\s  ]/g, '').replace(/(?:VND|VNĐ|đ|₫)$/i, '');
  if (compact.startsWith('+')) compact = compact.slice(1);
  if (compact === '' || compact === '-') return '';
  const lastDot = compact.lastIndexOf('.');
  const lastComma = compact.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    const decimal = lastDot > lastComma ? '.' : ',';
    const group = decimal === '.' ? ',' : '.';
    return compact.split(group).join('').replace(decimal, '.');
  }
  if (STATEMENT_GROUPED.test(compact)) return compact.replace(/[.,]/g, '');
  if (lastComma >= 0 && compact.indexOf(',') === lastComma) return compact.replace(',', '.');
  return compact;
}

// A statement read from a file waits for a member with its rows kept in the run's result (#2142): at most this many UTF-8
// bytes of rows (as JSON), so a file cannot park an unbounded amount in the database. Over it the file is refused with the reason
// (BANK_IMPORT_MAX_ROWS caps the count: a month of a busy account is far below both).
export const STAGED_STATEMENT_MAX_BYTES = 4 * 1024 * 1024;

// A statement's amount cell as the text the module judges: a number cell's stored value as it is (it may carry an
// exponent, Excel writes 1E+16), a typed text made plain by normalizeStatementAmount. A text with an exponent ("1e3")
// is sent as a value the module refuses instead of 1000. Used by the browser import and by a file a statement came in.
export function statementAmountText(cell: { kind: string; value: string } | undefined): string {
  if (!cell) return '';
  if (cell.kind === 'number') return cell.value;
  const text = normalizeStatementAmount(cell.value);
  return /[eE]/.test(text) ? '?' : text;
}

// A bank feed provider's id as its channel connections name it (ADR-0039): `bank_` and the adapter (`bank_sandbox`),
// under the channel layer's provider pattern. The Social screens leave these connections out.
const BANK_FEED_PROVIDER_ID = /^bank_[a-z0-9_]{1,27}$/;
// How many days back a provider's first pull reaches (the adapters' own windows: packages/bank-feed tingee.ts FIRST_PULL_DAYS, the
// sandbox's SANDBOX_FIRST_DAYS). A cut-over day (#4218) earlier than that would skip file lines the feed never fetches, so the
// earliest day an owner may name is today (Vietnam) minus these days.
export const BANK_FEED_FIRST_PULL_DAYS: Readonly<Record<string, number>> = { bank_sandbox: 7, bank_tingee: 31, bank_sepay: 31, bank_wise: 31, bank_stripe: 31, bank_plaid: 31, bank_gocardless: 31 };

export const isBankFeedProviderId = (provider: string): boolean => BANK_FEED_PROVIDER_ID.test(provider);

// Connects a Tingee account (#2045): the Client ID and Secret Token the org made in its own Tingee portal. The secret is sealed by the API and opened only by the worker; it is never returned, logged or
// put in an error. A control character in either value is refused (the database would refuse the row).
const zTingeeCredentialText = z.string().trim().min(1).max(200).regex(/^[^\p{Cc}]+$/u);
export const zBankFeedConnectTingee = z.strictObject({
  clientId: zTingeeCredentialText,
  secretToken: zTingeeCredentialText,
  displayName: z.string().trim().min(1).max(200).optional(),
});
export type BankFeedConnectTingee = z.infer<typeof zBankFeedConnectTingee>;

// Stateless pre-save probe for a Tingee credential draft (#8835): never persisted or echoed.
export const zBankFeedTestTingee = z.strictObject({
  clientId: zTingeeCredentialText,
  secretToken: zTingeeCredentialText,
});
export type BankFeedTestTingee = z.infer<typeof zBankFeedTestTingee>;

// Connects a SePay account (S2 of #5492): the API token the org made in its own SePay dashboard (Company Settings, API Access), and optionally the Secret Key of the webhook it set there. Both are sealed by the API and
// opened only by the worker; they are never returned, logged or put in an error. The token is printable ASCII (it goes into a header); a control character in either value is refused.
export const zBankFeedConnectSepay = z.strictObject({
  apiToken: z.string().trim().min(1).max(200).regex(/^[\x21-\x7e]+$/),
  webhookSecret: z.string().trim().min(1).max(200).regex(/^[^\p{Cc}]+$/u).optional(),
  displayName: z.string().trim().min(1).max(200).optional(),
});
export type BankFeedConnectSepay = z.infer<typeof zBankFeedConnectSepay>;

// Stateless pre-save probe for a SePay credential draft (#8835): never persisted or echoed.
export const zBankFeedTestSepay = z.strictObject({
  apiToken: z.string().trim().min(1).max(200).regex(/^[\x21-\x7e]+$/),
  webhookSecret: z.string().trim().min(1).max(200).regex(/^[^\p{Cc}]+$/u).optional(),
});
export type BankFeedTestSepay = z.infer<typeof zBankFeedTestSepay>;

const zAsciiSecret = z.string().trim().min(1).max(300).regex(/^[\x21-\x7e]+$/);

// Connects a Wise Business read-only API token (Wave 26-2, #12947).
export const zBankFeedConnectWise = z.strictObject({
  apiToken: zAsciiSecret,
  displayName: z.string().trim().min(1).max(200).optional(),
});
export type BankFeedConnectWise = z.infer<typeof zBankFeedConnectWise>;

// Connects a Stripe restricted read-only key (rk_live_ or rk_test_; full sk_ keys are refused).
export const zBankFeedConnectStripe = z.strictObject({
  apiToken: z.string().trim().min(1).max(300).regex(/^rk_(live|test)_[A-Za-z0-9_]+$/),
  displayName: z.string().trim().min(1).max(200).optional(),
});
export type BankFeedConnectStripe = z.infer<typeof zBankFeedConnectStripe>;

// Starts a strictly read-only Plaid Link flow (`products: ['transactions']`) with CSRF state bound to org + user.
export const zBankFeedPlaidLinkStart = z.strictObject({
  countryCodes: z.array(z.string().trim().regex(/^[A-Za-z]{2}$/)).min(1).max(10).default(['US']),
  clientId: zAsciiSecret.optional(),
  secret: zAsciiSecret.optional(),
});
export type BankFeedPlaidLinkStart = z.infer<typeof zBankFeedPlaidLinkStart>;
export const zBankFeedPlaidLinkStartResult = z.strictObject({
  linkToken: z.string().min(1).max(500),
  state: z.string().min(1).max(200),
  expiresAt: z.string(),
});
export type BankFeedPlaidLinkStartResult = z.infer<typeof zBankFeedPlaidLinkStartResult>;

// Completes a Plaid Link flow: consumes one-time CSRF state, exchanges public_token, and seals the read-only access_token.
export const zBankFeedPlaidLinkComplete = z.strictObject({
  state: z.string().trim().min(1).max(200),
  publicToken: z.string().trim().min(1).max(500).regex(/^[\x21-\x7e]+$/),
  clientId: zAsciiSecret.optional(),
  secret: zAsciiSecret.optional(),
  displayName: z.string().trim().min(1).max(200).optional(),
});
export type BankFeedPlaidLinkComplete = z.infer<typeof zBankFeedPlaidLinkComplete>;

// Lists UK/EU Open Banking institutions available via GoCardless Bank Account Data for an ISO country code.
export const zBankFeedGocardlessInstitutions = z.strictObject({
  country: z.string().trim().regex(/^[A-Za-z]{2}$/),
  secretId: zAsciiSecret.optional(),
  secretKey: zAsciiSecret.optional(),
});
export type BankFeedGocardlessInstitutions = z.infer<typeof zBankFeedGocardlessInstitutions>;
export const zBankFeedGocardlessInstitution = z.strictObject({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(200),
  bic: z.string().max(32),
});
export type BankFeedGocardlessInstitution = z.infer<typeof zBankFeedGocardlessInstitution>;

// Starts a GoCardless Bank Account Data read-only OAuth requisition bound to a one-time CSRF state nonce.
export const zBankFeedGocardlessStart = z.strictObject({
  institutionId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  secretId: zAsciiSecret.optional(),
  secretKey: zAsciiSecret.optional(),
  displayName: z.string().trim().min(1).max(200).optional(),
});
export type BankFeedGocardlessStart = z.infer<typeof zBankFeedGocardlessStart>;
export const zBankFeedGocardlessStartResult = z.strictObject({
  authorizeUrl: z.string().url(),
  state: z.string().min(1).max(200),
  requisitionId: z.string().min(1).max(128),
  expiresAt: z.string(),
});
export type BankFeedGocardlessStartResult = z.infer<typeof zBankFeedGocardlessStartResult>;

// Completes a GoCardless Bank Account Data OAuth callback: consumes CSRF state, verifies linked status, and seals requisition.
export const zBankFeedGocardlessComplete = z.strictObject({
  state: z.string().trim().min(1).max(200),
  secretId: zAsciiSecret.optional(),
  secretKey: zAsciiSecret.optional(),
  displayName: z.string().trim().min(1).max(200).optional(),
});
export type BankFeedGocardlessComplete = z.infer<typeof zBankFeedGocardlessComplete>;

// The webhook hook key of a bank feed connection (#4203, Tingee S3, ADR-0039 as amended): a provider that signs its notices with each customer's own secret posts them to an address that carries a key of the connection's
// own. `hookSet` makes the hook or replaces its key (the old address stops at once) and answers the key ONCE: 128 random bits, 22 characters, the path to paste is /api/bank-feed/<provider>/webhook/<key>. Only its SHA-256
// is kept. `hook` is the status, never the key.
export const zBankFeedHookSet = z.strictObject({ connectionId: zId });
export type BankFeedHookSet = z.infer<typeof zBankFeedHookSet>;
// Disconnects a bank feed connection (#4382): revokes the connection, drops its sealed credential, invalidates its webhook address, and prunes cached listed accounts while keeping mapped accounts and imported bank lines.
export const zBankFeedDisconnect = z.strictObject({ connectionId: zId });
export type BankFeedDisconnect = z.infer<typeof zBankFeedDisconnect>;
export const BANK_FEED_HOOK_KEY_LENGTH = 22;
export const zBankFeedHookCreated = z.strictObject({ provider: z.string().regex(/^bank_[a-z0-9_]{1,27}$/), key: z.string().length(BANK_FEED_HOOK_KEY_LENGTH).regex(/^[A-Za-z0-9_-]+$/), created: z.boolean() });
export type BankFeedHookCreated = z.infer<typeof zBankFeedHookCreated>;
export const zBankFeedHookStatus = z.strictObject({
  exists: z.boolean(),
  createdAt: z.string().nullable(),
  rotatedAt: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  // Notices the worker refused in the current hour; ten stop the hook until it is rotated.
  rejectedCount: z.number().int().min(0),
  stopped: z.boolean(),
});
export type BankFeedHookStatus = z.infer<typeof zBankFeedHookStatus>;

// Maps an account a bank feed connection reaches to one of the org's bank accounts in one legal entity (#2044).
export const zBankFeedMap = z.strictObject({
  connectionId: zId,
  externalAccountId: z.string().trim().min(1).max(200),
  bankAccount: zAccountCode,
  legalEntityId: zId.optional(),
  // The day the feed takes over from statement files for this account (#4218): a file's lines on or after it are
  // skipped. Absent leaves the date as it is on a remap; null clears it.
  feedFrom: zLocalDate.nullable().optional(),
});
export type BankFeedMap = z.infer<typeof zBankFeedMap>;

// How the last pull of a mapped account ended (#4244): `ok`, or why it stopped, in a closed list that the database's CHECK keeps too. Fixed sentences on the card say what each means; nothing of a provider's own text is kept.
export const BANK_FEED_PULL_OUTCOMES = ['ok', 'credentials', 'clock', 'rate_limited', 'upstream', 'config', 'bad_page', 'too_many_lines'] as const;
export const zBankFeedPullOutcome = z.enum(BANK_FEED_PULL_OUTCOMES);
export type BankFeedPullOutcome = z.infer<typeof zBankFeedPullOutcome>;
// The most a page's line position may be: a page holds at most 200 transactions (the database's CHECK allows far more, so a provider with larger pages needs no migration).
export const BANK_FEED_MAX_ITEM_INDEX = 100_000;
export const zBankFeedLastPull = z.object({
  outcome: zBankFeedPullOutcome,
  at: z.string(),
  // The refused line's number, 1-based, only for `bad_page`.
  item: z.number().int().min(1).max(BANK_FEED_MAX_ITEM_INDEX + 1).nullable(),
});
export type BankFeedLastPull = z.infer<typeof zBankFeedLastPull>;

export const zBankFeedAccountView = z.object({
  id: zId,
  connectionId: zId,
  provider: z.string(),
  connectionName: z.string(),
  connectionStatus: z.enum(['active', 'expired', 'revoked', 'error']),
  externalAccountId: z.string(),
  bankAccount: z.string(),
  legalEntityId: zId,
  lastSyncedAt: z.string().nullable(),
  // The cut-over day (#4218), or null when statement files and the feed are only deduplicated.
  feedFrom: zLocalDate.nullable(),
  // The earliest day the cut-over may be set to now (#4218): what the date field takes as its minimum; the server refuses an earlier one.
  // Null when the account's cursor cannot be read: no day can be set then.
  feedFromEarliest: zLocalDate.nullable(),
  // How the last pull of this account ended (#4244), or null before the first one: a closed kind and, for a page with a line it cannot read, that line's number (1-based); never a provider's text.
  lastPull: zBankFeedLastPull.nullable(),
});
export type BankFeedAccountView = z.infer<typeof zBankFeedAccountView>;

// A bank feed connection as the owner's screen lists it, mapped accounts or not (#2099): `bankFeeds.accounts` shows only
// what is mapped, so a connection just made, or one that expired with nothing mapped, would never show.
export const zBankFeedConnectionView = z.object({
  id: zId,
  provider: z.string(),
  displayName: z.string(),
  status: z.enum(['active', 'expired', 'revoked', 'error']),
  connectedAt: z.string(),
});
export type BankFeedConnectionView = z.infer<typeof zBankFeedConnectionView>;

// The accounts a bank feed connection reaches, as the worker listed them with its credential (#2044 part 2b).
export const BANK_FEED_MAX_ACCOUNTS = 50;
// accountNumber: left out when the external id is the account's number (the test feed, Tingee); a string when the provider names accounts by an opaque id (SePay) and reports the number apart (digits only: record_accounts keeps it when it is 1 to 32 digits and stores anything else as '', so the id's digits are never read).
export const zBankFeedListedAccount = z.object({
  externalAccountId: z.string().trim().min(1).max(200),
  displayName: z.string().trim().min(1).max(200),
  accountNumber: z.string().trim().max(64).optional(),
  // ISO 4217 3-letter uppercase currency code of the account when reported by the provider (#12927).
  currency: zBankFeedCurrency.nullable().optional(),
});
export type BankFeedListedAccount = z.infer<typeof zBankFeedListedAccount>;
export const zBankFeedRecordAccounts = z.strictObject({ connectionId: zId, accounts: z.array(zBankFeedListedAccount).max(BANK_FEED_MAX_ACCOUNTS) });
// One page a pull brought for a mapped account: the cursor it was pulled from (null for the first), and where the next
// pull starts. A page pulled from a cursor the account has moved past since is refused, so a late sync never moves it
// back.
export const zBankFeedRecordPull = z.strictObject({
  feedAccountId: zId,
  fromCursor: z.string().min(1).max(500).nullable(),
  lines: z.array(zBankFeedLine).max(BANK_FEED_MAX_LINES),
  removedReferences: z.array(z.string().trim().min(1).max(100)).max(BANK_FEED_MAX_LINES).optional(),
  cursor: z.string().min(1).max(500),
});
export type BankFeedRecordPull = z.infer<typeof zBankFeedRecordPull>;

// Why a pull stopped (#4244), recorded by the sync (the worker, as the system) when a call or a page is refused: the connection, the account it concerns (without one, every mapped account of the connection:
// a refusal at the account listing or the credential comes before any pull) and a closed kind. `item` is the refused line's position in the page (0-based), only with `bad_page`. `ok` is not recorded
// here: a good record_pull clears the reason in the same transaction as its lines.
export const zBankFeedRecordOutcome = z
  .strictObject({
    connectionId: zId,
    feedAccountId: zId.optional(),
    // Where the refused page was to start from: the reason is recorded only while the account's cursor is still there, so a late sync cannot write over what a newer pull recorded. Only with `feedAccountId`.
    fromCursor: z.string().min(1).max(500).nullable().optional(),
    kind: zBankFeedPullOutcome.exclude(['ok']),
    item: z.number().int().min(0).max(BANK_FEED_MAX_ITEM_INDEX).optional(),
  })
  .refine((v) => v.item === undefined || v.kind === 'bad_page', { message: 'a line position goes only with bad_page', path: ['item'] })
  .refine((v) => v.fromCursor === undefined || v.feedAccountId !== undefined, { message: 'a cursor goes only with an account', path: ['fromCursor'] });
export type BankFeedRecordOutcome = z.infer<typeof zBankFeedRecordOutcome>;

// The payroll payments a money-out line may be (#2532, payroll plan 6.4): the payments of posted pay runs, not yet recorded or asked for, whose amount equals the line's. Code decides by the amount
// and the direction; `amount_note` says the line's description also names what the payment is (the words for wages, insurance, union fee or tax), which only ranks it. A candidate names the run, the
// month, the kind and the amount, never a person: the person then asks the payment with the line (hr.payroll.payment.prepare, `bankLineId`) and it is approved like any other.
export const BANK_PAYROLL_REASONS = ['amount_note', 'amount'] as const;
export type BankPayrollReason = (typeof BANK_PAYROLL_REASONS)[number];
export const zBankPayrollCandidate = z.strictObject({
  runId: zId,
  month: z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/),
  kind: z.enum(PAYROLL_PAYMENT_KINDS),
  amount: zMoney,
  reason: z.enum(BANK_PAYROLL_REASONS),
});
export type BankPayrollCandidate = z.infer<typeof zBankPayrollCandidate>;
export const zBankPayrollMatch = z.strictObject({ bankLineId: zId, date: zLocalDate, candidates: z.array(zBankPayrollCandidate) });
export type BankPayrollMatch = z.infer<typeof zBankPayrollMatch>;
export const BANK_PAYROLL_MATCH_BATCH_MAX = 100;
export const zBankPayrollMatchesInput = z.strictObject({
  bankLineIds: z.array(zId).max(BANK_PAYROLL_MATCH_BATCH_MAX),
});
export type BankPayrollMatchesInput = z.infer<typeof zBankPayrollMatchesInput>;
export const zBankPayrollMatches = z.strictObject({
  matches: z.array(zBankPayrollMatch),
});
export type BankPayrollMatches = z.infer<typeof zBankPayrollMatches>;

// The coworker's one line on why the line may be that payment (finance.bank.payroll_match gives the candidates, this words one of them): the facts are read again on the server from the line and
// the candidate named, never taken from the caller. `ai` names the state when there is no text (off: no model; busy: too many calls; budget: the AI budget is spent; failed: the call failed or its
// text was refused), and the screen then shows the reason code alone.
export const zBankPayrollExplainAsk = z.strictObject({ bankLineId: zId, runId: zId, kind: z.enum(PAYROLL_PAYMENT_KINDS), lang: z.enum(['vi', 'en']).optional() });
export type BankPayrollExplainAsk = z.infer<typeof zBankPayrollExplainAsk>;
export const zBankPayrollExplanation = z.strictObject({ ai: z.enum(['used', 'off', 'busy', 'budget', 'failed', 'none']), text: z.string().nullable() });
export type BankPayrollExplanation = z.infer<typeof zBankPayrollExplanation>;

// The coworker's one sentence on an open bank line the matcher could not settle (#4219, Tingee S4c): the line and its candidates are read again by the server from the books, never taken from the caller, and the
// model only words that several candidates fit or none stands out. `ai` names the state when there is no text (off: no model; busy: too many calls; budget: the AI budget is spent; failed: the call failed or its
// text was refused; none: the line is not one the matcher left open to choice), and the screen then shows the line as it is. The sentence is a read: it picks no candidate and makes no voucher.
export const zBankCandidatesLineAsk = z.strictObject({ bankLineId: zId, lang: z.enum(['vi', 'en']).optional() });
export type BankCandidatesLineAsk = z.infer<typeof zBankCandidatesLineAsk>;
export const zBankCandidatesLine = z.strictObject({ ai: z.enum(['used', 'off', 'busy', 'budget', 'failed', 'none']), text: z.string().nullable() });
export type BankCandidatesLine = z.infer<typeof zBankCandidatesLine>;

// The accounts a bank line with no party may be booked to (#5421), as finance.bank.account_suggestion reads them in the caller's own transaction: `eligible` false (the line is not open, has a party candidate,
// has fractions of a dong, or its books have no list) means nothing is offered. The description is the statement's own text for the server side only; it reaches a model masked (packages/agent).
export const zBankAccountSuggestRead = z.strictObject({
  eligible: z.boolean(),
  direction: z.enum(['in', 'out']),
  description: z.string(),
  amount: zMoney.optional(),
  bookCurrency: zBaseCurrency.optional(),
  ambiguous: z.boolean().optional(),
  options: z.array(z.strictObject({ code: zAccountCode, name: z.string() })).max(12),
  learned: z.strictObject({ code: zAccountCode, name: z.string() }).nullable(),
  keyword: z.strictObject({ code: zAccountCode, name: z.string() }).nullable(),
  confidenceTier: zConfidenceTier.optional(),
  confidenceScore: zConfidenceScore.optional(),
  confidenceReasons: z.array(zConfidenceReasonCode).optional(),
});
export type BankAccountSuggestRead = z.infer<typeof zBankAccountSuggestRead>;
// What the screen asks and gets (bank.accountSuggest): the account to offer in the voucher form's line, with where it comes from (a learned rule, the built-in keyword list, or the finance coworker's pick from the options), or none.
// `ai` names the state of the model call: used (its pick was accepted), none (no call was needed), off, busy, budget, failed (an unusable answer or an error); a learned or keyword suggestion is shown whatever `ai` says.
export const zBankAccountSuggestionAsk = z.strictObject({ bankLineId: zId });
export type BankAccountSuggestionAsk = z.infer<typeof zBankAccountSuggestionAsk>;
export const zBankAccountSuggestion = z.strictObject({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed', 'none']),
  suggestion: z
    .strictObject({
      account: zAccountCode,
      name: z.string(),
      source: z.enum(['learned', 'keyword', 'ai']),
      confidenceTier: zConfidenceTier.optional(),
      confidenceScore: zConfidenceScore.optional(),
      confidenceReasons: z.array(zConfidenceReasonCode).optional(),
    })
    .nullable(),
});
export type BankAccountSuggestion = z.infer<typeof zBankAccountSuggestion>;

// Post-sign VietQR deposit matching (#4723, eSign Slice 6d): completed non-confidential eSign envelopes whose frozen
// deposit amount equals a money-in bank statement line and whose CK-<CODE> memo token matches case-insensitively as
// a whole token in the statement description/reference. Read-only suggestion that prefills Báo Có without auto-posting.
export const BANK_SIGN_DEPOSIT_REASONS = ['amount_memo', 'amount'] as const;
export type BankSignDepositReason = (typeof BANK_SIGN_DEPOSIT_REASONS)[number];
export const zBankSignDepositCandidate = z.strictObject({
  envelopeId: zId,
  title: z.string(),
  completedAt: z.string(),
  amount: zMoney,
  currency: z.literal('VND'),
  memoToken: z.string(),
  financeBankAccount: z.string().nullable(),
  signerName: z.string().nullable(),
  signerNoticeAt: z.string().nullable(),
  reason: z.enum(BANK_SIGN_DEPOSIT_REASONS),
  voucherType: z.literal('bank_credit'),
  suggestedDebitAccount: z.string(),
  suggestedCreditAccount: z.string(),
});
export type BankSignDepositCandidate = z.infer<typeof zBankSignDepositCandidate>;
export const BANK_SIGN_DEPOSIT_BATCH_MAX = 50;
export const zBankSignDepositMatch = z.strictObject({
  bankLineId: zId,
  date: zLocalDate,
  candidates: z.array(zBankSignDepositCandidate),
});
export type BankSignDepositMatch = z.infer<typeof zBankSignDepositMatch>;
export const zBankSignDepositMatchesInput = z.strictObject({
  bankLineIds: z.array(zId).max(BANK_SIGN_DEPOSIT_BATCH_MAX),
});
export type BankSignDepositMatchesInput = z.infer<typeof zBankSignDepositMatchesInput>;
export const zBankSignDepositMatches = z.strictObject({
  matches: z.array(zBankSignDepositMatch),
});
export type BankSignDepositMatches = z.infer<typeof zBankSignDepositMatches>;

export const zBankSignDepositExplainAsk = z.strictObject({
  bankLineId: zId,
  envelopeId: zId,
  lang: z.enum(['vi', 'en']).optional(),
});
export type BankSignDepositExplainAsk = z.infer<typeof zBankSignDepositExplainAsk>;
export const zBankSignDepositExplanation = z.strictObject({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed', 'none']),
  text: z.string().nullable(),
});
export type BankSignDepositExplanation = z.infer<typeof zBankSignDepositExplanation>;

// Bank ledger vs statement balance check at month end (#6771): compares each 112* bank account's last statement
// running balance on or before the month's last day against the ledger cumulative balance (SUM(debit - credit)) of
// that 112* account at that date. Skips accounts with no statement running_balance. Read only, no posting.
export const BANK_BALANCE_CAUSES = ['manual_voucher', 'duplicate_import', 'missing_statement_page', 'unknown'] as const;
export const zBankBalanceCause = z.enum(BANK_BALANCE_CAUSES);
export type BankBalanceCause = z.infer<typeof zBankBalanceCause>;

export const zBankBalanceCheckInput = z.object({
  month: zCloseMonth,
  bankAccount: zAccountCode.optional(),
  legalEntityId: zId.optional(),
});
export type BankBalanceCheckInput = z.infer<typeof zBankBalanceCheckInput>;

export const zBankAccountBalanceCheck = z.object({
  bankAccount: z.string(),
  asOfDate: zLocalDate,
  statementBalance: zMoney,
  ledgerBalance: zMoney,
  // ledgerBalance - statementBalance; '0' when matched.
  difference: zMoney,
  matched: z.boolean(),
  // Deterministic likely cause when mismatched; null when matched.
  likelyCause: zBankBalanceCause.nullable(),
  manualVoucherCount: z.number().int().nonnegative(),
  duplicateLineCount: z.number().int().nonnegative(),
  balanceBreakCount: z.number().int().nonnegative(),
});
export type BankAccountBalanceCheck = z.infer<typeof zBankAccountBalanceCheck>;

export const zBankBalanceCheck = z.object({
  month: zCloseMonth,
  legalEntityId: zId,
  accounts: z.array(zBankAccountBalanceCheck),
});
export type BankBalanceCheck = z.infer<typeof zBankBalanceCheck>;
