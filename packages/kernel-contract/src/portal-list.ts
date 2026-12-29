// The tax portal's purchase-invoice list (issue #465): an .xlsx the accountant exports from hoadondientu.gdt.gov.vn,
// imported per VAT period and reconciled with the purchase documents and pending proposals Ludy holds. The rules
// are in @ludy/mod-finance (domain/portal-reconcile.ts); these are the shapes the API and the SPA share.
import { z } from 'zod';
import { zId, zLocalDate, zMoney, zVatPeriod } from './schemas.ts';

// How the portal describes an invoice (Trạng thái hóa đơn), read into these. replaced and cancelled no longer count.
export const PORTAL_INVOICE_STATUSES = ['original', 'replacement', 'adjustment', 'replaced', 'adjusted', 'cancelled', 'unknown'] as const;
export type PortalInvoiceStatus = (typeof PORTAL_INVOICE_STATUSES)[number];

// Which of the org's invoices a list is about: the purchases (the org is the buyer, the portal's "mua vào" export) or
// its sales (the org is the seller, "bán ra", #2141). The same import and comparison serve both.
export const PORTAL_LIST_DIRECTIONS = ['purchase', 'sale'] as const;
export type PortalListDirection = (typeof PORTAL_LIST_DIRECTIONS)[number];

export const PORTAL_LIST_STATUSES = ['pending', 'done', 'failed'] as const;
export type PortalListStatus = (typeof PORTAL_LIST_STATUSES)[number];

// declared_late (#560): a Ludy document of an earlier invoice date, posted in this period after its own month was
// locked (#478). The VAT working declares it here; the portal lists it under its invoice date, in an earlier period.
// unvalued (#2157): a portal row with blank VAT and blank total that matches a booked document in Ludy with matching
// currency, so amounts could not be compared and it must not be counted as matched.
export const RECONCILE_OUTCOMES = ['matched', 'in_inbox', 'amount_mismatch', 'missing', 'void_in_ludy', 'void', 'not_on_portal', 'declared_late', 'unvalued'] as const;
export type ReconcileOutcome = (typeof RECONCILE_OUTCOMES)[number];

export const RECONCILE_DIFFERENCES = ['total', 'vat', 'currency'] as const;
export type ReconcileDifference = (typeof RECONCILE_DIFFERENCES)[number];

// Invoice channel classified from CQT check_result or TT78 4th series character 'M' (#8833).
export const PORTAL_INVOICE_CHANNELS = ['einvoice', 'pos_cash_register'] as const;
export type PortalInvoiceChannel = (typeof PORTAL_INVOICE_CHANNELS)[number];

// CQT check_result classification (#8833): coded e-invoice, uncoded received, or POS cash register coded.
export const PORTAL_CHECK_RESULT_KINDS = ['coded', 'uncoded_received', 'pos_coded'] as const;
export type PortalCheckResultKind = (typeof PORTAL_CHECK_RESULT_KINDS)[number];

// Inline deterministic compliance warnings attached to reconciled items (#8833).
export const PORTAL_RECONCILE_WARNING_CODES = ['seller_mst_checksum', 'vat_8_outside_window'] as const;
export type PortalReconcileWarningCode = (typeof PORTAL_RECONCILE_WARNING_CODES)[number];

// Deterministic A/B/C/D document categorization for CQT reconciliation noise suppression (#8834):
// - A: standard domestic e-invoices / POS invoices reconciled 3-way against CQT Portal.
// - B: state budget (NSNN) tax/fee receipts (reconciled 2-way Files vs Books, excluded from CQT not_on_portal).
// - C: customs / foreign supplier documents (reconciled 2-way Files vs Books, excluded from CQT not_on_portal).
// - D: 01/TNDN / cash vouchers / bank fees / internal vouchers without VAT invoice (reconciled 2-way).
export const PORTAL_DOC_CATEGORIES = ['A', 'B', 'C', 'D'] as const;
export type PortalDocCategory = (typeof PORTAL_DOC_CATEGORIES)[number];

// Why a row of the sheet that names an invoice was not read (the same reasons as @ludy/extract-contract's
// PORTAL_LIST_SKIP_REASONS; modules/finance/test/portal-reconcile.test.ts checks they agree).
export const PORTAL_LIST_SKIP_REASONS = ['no_tax_code', 'bad_tax_code', 'no_number', 'no_series', 'bad_date', 'bad_amount', 'too_long'] as const;
export type PortalListSkipReason = (typeof PORTAL_LIST_SKIP_REASONS)[number];

// Lists imported for one period while not removed; more is refused (the portal exports a month at a time, per tab).
export const MAX_PORTAL_LISTS_PER_PERIOD = 12;

export const zPortalList = z.object({
  id: zId,
  period: zVatPeriod,
  direction: z.enum(PORTAL_LIST_DIRECTIONS),
  fileId: zId,
  filename: z.string(),
  status: z.enum(PORTAL_LIST_STATUSES),
  error: z.string().nullable(),
  rowCount: z.number().int().nonnegative().nullable(),
  listFrom: zLocalDate.nullable(),
  listTo: zLocalDate.nullable(),
  // Rows that name an invoice but could not be read: the comparison is incomplete while there are any.
  skippedCount: z.number().int().nonnegative(),
  skipped: z.array(z.object({ rowNo: z.number().int().positive(), reason: z.enum(PORTAL_LIST_SKIP_REASONS) })),
  // Rows left out because they are not the org's purchases: its own sales, and invoices naming another buyer (#506).
  // Expected on a mixed export; a misread buyer code would hide an invoice, so the screen shows them. On a sales list
  // (#2141) the counts mean the other way round: ownSalesCount is rows naming the org as buyer (its purchases),
  // otherBuyerCount rows of another seller.
  ownSalesCount: z.number().int().nonnegative(),
  otherBuyerCount: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
});
export type PortalListView = z.infer<typeof zPortalList>;

export const zPortalRow = z.object({
  listId: zId,
  rowNo: z.number().int().positive(),
  sellerTaxCode: z.string(),
  sellerName: z.string(),
  // The buyer's tax code and name on a sales list's row (null on a purchase row, and where the list has none).
  buyerTaxCode: z.string().nullable(),
  buyerName: z.string().nullable(),
  template: z.string().nullable(),
  series: z.string(),
  number: z.string(),
  issueDate: zLocalDate,
  currency: z.string(),
  subtotal: zMoney.nullable(),
  vatAmount: zMoney.nullable(),
  total: zMoney.nullable(),
  status: z.enum(PORTAL_INVOICE_STATUSES),
  statusLabel: z.string().nullable(),
  checkResult: z.string().nullable().optional(),
});

export const zLudyInvoice = z.object({
  kind: z.enum(['document', 'proposal']),
  id: zId,
  sellerTaxCode: z.string().nullable(),
  sellerName: z.string(),
  // The customer of a recorded sale (null on a purchase); on a sale sellerTaxCode is null and sellerName empty: the seller is the org and a recorded sale does not say which branch issued it.
  buyerTaxCode: z.string().nullable(),
  buyerName: z.string().nullable(),
  template: z.string().nullable(),
  series: z.string(),
  number: z.string(),
  issueDate: zLocalDate,
  currency: z.string(),
  vatAmount: zMoney,
  total: zMoney,
  sourceFileId: zId.nullable(),
  // A recorded document's posting date, the date of its journal entry, which picks its VAT period (#478); null for a
  // proposal.
  postingDate: zLocalDate.nullable(),
  // True when a foreign-currency invoice lacks stored original foreign amounts (#963), so raw VND book figures are not
  // compared against foreign portal numbers.
  foreignAmountsMissing: z.boolean().optional(),
});

export const zReconcileItem = z.object({
  outcome: z.enum(RECONCILE_OUTCOMES),
  portal: zPortalRow.nullable(),
  ludy: zLudyInvoice.nullable(),
  differences: z.array(z.enum(RECONCILE_DIFFERENCES)),
  withoutTaxCode: z.boolean(),
  outsidePeriod: z.boolean(),
  duplicateRows: z.number().int().nonnegative(),
  duplicateInLudy: z.boolean(),
  // The Ludy document is dated in (or, matched to a row of this period's lists, before) this period but posted after
  // it (#478): the VAT working declares it in the period of its posting date (ludy.postingDate), flagged declared_late
  // there, not in this one (#560).
  declaredInLaterPeriod: z.boolean(),
  channel: z.enum(PORTAL_INVOICE_CHANNELS).optional(),
  checkResultKind: z.enum(PORTAL_CHECK_RESULT_KINDS).nullable().optional(),
  warnings: z.array(z.enum(PORTAL_RECONCILE_WARNING_CODES)).optional(),
  docCategory: z.enum(PORTAL_DOC_CATEGORIES).optional(),
});

// Deterministic 3-way VND totals and variances: CQT Portal vs Uploaded Files/Inbox vs Posted Books (#8833).
export const zPortalThreeWayVndTotals = z.object({
  portalTotalVnd: zMoney,
  portalVatVnd: zMoney,
  filesTotalVnd: zMoney,
  filesVatVnd: zMoney,
  booksTotalVnd: zMoney,
  booksVatVnd: zMoney,
  portalMinusFilesVnd: zMoney,
  portalMinusBooksVnd: zMoney,
  filesMinusBooksVnd: zMoney,
  portalCount: z.number().int().nonnegative(),
  filesCount: z.number().int().nonnegative(),
  booksCount: z.number().int().nonnegative(),
  excludedForeignCount: z.number().int().nonnegative(),
});
export type PortalThreeWayVndTotals = z.infer<typeof zPortalThreeWayVndTotals>;

export const zPortalChannelCounts = z.object({
  all: z.number().int().nonnegative(),
  einvoice: z.number().int().nonnegative(),
  posCashRegister: z.number().int().nonnegative(),
  coded: z.number().int().nonnegative(),
  uncodedReceived: z.number().int().nonnegative(),
  posCoded: z.number().int().nonnegative(),
});
export type PortalChannelCounts = z.infer<typeof zPortalChannelCounts>;

export const zPortalCategoryCounts = z.object({
  A: z.number().int().nonnegative(),
  B: z.number().int().nonnegative(),
  C: z.number().int().nonnegative(),
  D: z.number().int().nonnegative(),
});
export type PortalCategoryCounts = z.infer<typeof zPortalCategoryCounts>;

export const zPortalReconcileInput = z.object({
  period: zVatPeriod,
  legalEntityId: zId.optional(),
  direction: z.enum(PORTAL_LIST_DIRECTIONS).optional(),
  channel: z.enum(PORTAL_INVOICE_CHANNELS).optional(),
  checkResultKind: z.enum(PORTAL_CHECK_RESULT_KINDS).optional(),
  docCategory: z.enum(PORTAL_DOC_CATEGORIES).optional(),
});
export type PortalReconcileInput = z.infer<typeof zPortalReconcileInput>;

export const zPortalExportXlsxOutput = z.object({
  filename: z.string(),
  mimeType: z.string(),
  xlsxBase64: z.string(),
  rowCount: z.number().int().nonnegative(),
});
export type PortalExportXlsxOutput = z.infer<typeof zPortalExportXlsxOutput>;

export const zPortalReconciliation = z.object({
  direction: z.enum(PORTAL_LIST_DIRECTIONS),
  period: z.object({ period: zVatPeriod, kind: z.enum(['month', 'quarter']), from: zLocalDate, to: zLocalDate }),
  lists: z.array(zPortalList),
  summary: z.object({
    portalInvoices: z.number().int().nonnegative(),
    matched: z.number().int().nonnegative(),
    unvaluedCount: z.number().int().nonnegative(),
    inInbox: z.number().int().nonnegative(),
    amountMismatch: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    voidInLudy: z.number().int().nonnegative(),
    void: z.number().int().nonnegative(),
    notOnPortal: z.number().int().nonnegative(),
    declaredLate: z.number().int().nonnegative(),
    duplicateRows: z.number().int().nonnegative(),
  }),
  // At most a fixed number of items per outcome (the first ones, what needs work first); the summary counts all of
  // them. truncated: some outcome has more items than are listed.
  items: z.array(zReconcileItem),
  truncated: z.boolean(),
  threeWayVnd: zPortalThreeWayVndTotals.optional(),
  channelCounts: zPortalChannelCounts.optional(),
  categoryCounts: zPortalCategoryCounts.optional(),
});
export type PortalReconciliation = z.infer<typeof zPortalReconciliation>;

// Deterministic 3-way reconciliation across GDT CQT portal rows, Ludy books, and bank statement lines (Wave 66d, #7956).
export const THREE_WAY_OUTCOMES = [
  'matched_3way',
  'missing_in_books',
  'missing_in_cqt',
  'amount_mismatch',
  'unpaid_or_unmatched_bank',
] as const;
export type ThreeWayOutcome = (typeof THREE_WAY_OUTCOMES)[number];

export const THREE_WAY_SETTLEMENT_STATUSES = ['paid', 'partial', 'unpaid'] as const;
export type ThreeWaySettlementStatus = (typeof THREE_WAY_SETTLEMENT_STATUSES)[number];

export const THREE_WAY_BANK_MATCH_REASONS = ['invoice_number', 'tax_code_amount', 'counterparty_amount'] as const;
export type ThreeWayBankMatchReason = (typeof THREE_WAY_BANK_MATCH_REASONS)[number];

export const zThreeWayBankMatch = z.object({
  bankLineId: zId,
  bankAccount: z.string(),
  valueDate: zLocalDate,
  amount: zMoney,
  description: z.string(),
  reference: z.string().nullable(),
  linkedVoucherId: zId.nullable(),
  reason: z.enum(THREE_WAY_BANK_MATCH_REASONS),
});
export type ThreeWayBankMatch = z.infer<typeof zThreeWayBankMatch>;

export const zThreeWayReconcileItem = z.object({
  outcome: z.enum(THREE_WAY_OUTCOMES),
  twoWayOutcome: z.enum(RECONCILE_OUTCOMES),
  settlementStatus: z.enum(THREE_WAY_SETTLEMENT_STATUSES),
  portal: zPortalRow.nullable(),
  ludy: zLudyInvoice.nullable(),
  bankMatches: z.array(zThreeWayBankMatch),
  currency: z.string(),
  cqtAmount: zMoney.nullable(),
  booksAmount: zMoney.nullable(),
  bankAmount: zMoney,
  bankRemainingAmount: zMoney.nullable(),
  differences: z.array(z.enum(RECONCILE_DIFFERENCES)),
});
export type ThreeWayReconcileItem = z.infer<typeof zThreeWayReconcileItem>;

export const zThreeWayReconcileSummary = z.object({
  totalItems: z.number().int().nonnegative(),
  matched3way: z.number().int().nonnegative(),
  missingInBooks: z.number().int().nonnegative(),
  missingInCqt: z.number().int().nonnegative(),
  amountMismatch: z.number().int().nonnegative(),
  unpaidOrUnmatchedBank: z.number().int().nonnegative(),
  unmatchedBankLines: z.number().int().nonnegative(),
  totalCqtAmount: zMoney,
  totalBooksAmount: zMoney,
  totalBankMatchedAmount: zMoney,
});
export type ThreeWayReconcileSummary = z.infer<typeof zThreeWayReconcileSummary>;

export const zPortalThreeWayInput = z.object({
  period: zVatPeriod,
  legalEntityId: zId.optional(),
  direction: z.enum(PORTAL_LIST_DIRECTIONS).optional(),
  graceDays: z.number().int().min(0).max(90).optional(),
});
export type PortalThreeWayInput = z.infer<typeof zPortalThreeWayInput>;

export const zPortalThreeWayReconciliation = z.object({
  direction: z.enum(PORTAL_LIST_DIRECTIONS),
  period: z.object({ period: zVatPeriod, kind: z.enum(['month', 'quarter']), from: zLocalDate, to: zLocalDate }),
  graceDays: z.number().int().min(0).max(90),
  lists: z.array(zPortalList),
  summary: zThreeWayReconcileSummary,
  items: z.array(zThreeWayReconcileItem),
  truncated: z.boolean(),
});
export type PortalThreeWayReconciliation = z.infer<typeof zPortalThreeWayReconciliation>;

// Ly's metered, strictly zero-PII 3-way reconciliation discrepancy brief (Wave 36-2, #13684).
// Carries bucket counts and severities only: zero party names, MSTs, emails, invoice numbers, or monetary amounts.
export const PORTAL_THREE_WAY_BRIEF_SEVERITIES = ['clean', 'info', 'warning', 'critical'] as const;
export type PortalThreeWayBriefSeverity = (typeof PORTAL_THREE_WAY_BRIEF_SEVERITIES)[number];

export const PORTAL_THREE_WAY_BRIEF_BUCKETS = [
  'missing_in_books',
  'missing_in_cqt',
  'amount_mismatch',
  'unpaid_or_unmatched_bank',
  'unmatched_bank_lines',
] as const;
export type PortalThreeWayBriefBucket = (typeof PORTAL_THREE_WAY_BRIEF_BUCKETS)[number];

export const zPortalThreeWayBriefInput = z.strictObject({
  period: zVatPeriod,
  legalEntityId: zId.optional(),
  direction: z.enum(PORTAL_LIST_DIRECTIONS).optional(),
  graceDays: z.number().int().min(0).max(90).optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type PortalThreeWayBriefInput = z.infer<typeof zPortalThreeWayBriefInput>;

export const zPortalThreeWayBriefBucketItem = z.object({
  bucket: z.enum(PORTAL_THREE_WAY_BRIEF_BUCKETS),
  count: z.number().int().nonnegative(),
  severity: z.enum(PORTAL_THREE_WAY_BRIEF_SEVERITIES),
});
export type PortalThreeWayBriefBucketItem = z.infer<typeof zPortalThreeWayBriefBucketItem>;

export const zPortalThreeWayBriefOut = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed', 'quiet']),
  severity: z.enum(PORTAL_THREE_WAY_BRIEF_SEVERITIES),
  summary: z.string(),
  buckets: z.array(zPortalThreeWayBriefBucketItem),
  fallback: z.boolean(),
  tainted: z.boolean(),
});
export type PortalThreeWayBriefOut = z.infer<typeof zPortalThreeWayBriefOut>;

// Asking the client company for its missing purchase invoices by email (issue #669). The mail goes to the org's contact
// email (Settings); reminderDay is the day of the month (1 to 28) of the monthly reminder, null when it is off.
export const MISSING_INVOICE_REMINDER_DAY_MAX = 28;
export const MISSING_INVOICE_MAIL_STATUSES = ['queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'ambiguous'] as const;
export const zMissingInvoiceStatus = z.object({
  contactEmail: z.string().nullable(),
  reminderDay: z.number().int().min(1).max(MISSING_INVOICE_REMINDER_DAY_MAX).nullable(),
  // The latest requests and reminders, newest first. periods and count are empty and null once the mail's merge data
  // is gone (30 days after its final status).
  mails: z.array(
    z.object({
      id: zId,
      kind: z.enum(['request', 'reminder']),
      status: z.enum(MISSING_INVOICE_MAIL_STATUSES),
      periods: z.array(zVatPeriod),
      count: z.number().int().nonnegative().nullable(),
      createdAt: z.iso.datetime(),
      sentAt: z.iso.datetime().nullable(),
    }),
  ),
});
export type MissingInvoiceStatusView = z.infer<typeof zMissingInvoiceStatus>;
