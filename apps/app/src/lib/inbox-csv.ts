// SPDX-License-Identifier: AGPL-3.0-only
// Search, proposal-kind filter, exact value totals and the audit CSV of the Finance Approvals Inbox (/$slug/inbox,
// #12347). Everything here only narrows, adds up or exports the page kernel.inbox.list returned: it decides no approval.
import {
  ADVANCE_REFUND_KIND,
  ADVANCE_REQUEST_KIND,
  EXPENSE_CLAIM_KIND,
  JOURNAL_VOUCHER_KIND,
  SUPPLIER_PAYMENT_KIND,
  type ConfidenceTier,
  type SignatureStatus,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import {
  RECURRING_SALES_INVOICES_CSV_UTF8_BOM as CSV_UTF8_BOM,
  downloadRecurringSalesInvoicesCsv,
  escapeRecurringCsvTextCell as textCell,
  formatRecurringCsvDecimalCell as decimalCell,
  sanitizeRecurringCsvSegment,
} from './recurring-sales-invoices-csv.ts';
import { REVERSAL_KIND } from './reversal.ts';
import { highConfidenceSelectable, type InboxTab } from './review.ts';
import { sanitizeDownloadFilename } from './save-file.ts';
import { foldWord } from './search-fold.ts';
import { VOUCHER_KIND } from './vouchers.ts';

// The most rows kernel.inbox.list returns, newest first: a page this long may leave older proposals out.
export const INBOX_LIST_LIMIT = 200;

// An invoice read into a proposal, a purchase or a sale (its direction says which).
const INVOICE_KIND = 'finance.purchase';

export const INBOX_KIND_FILTERS = ['all', 'purchases', 'vouchers', 'journal', 'advances', 'reversals'] as const;
export type InboxKindFilter = (typeof INBOX_KIND_FILTERS)[number];

const FILTER_OF_KIND: ReadonlyMap<string, Exclude<InboxKindFilter, 'all'>> = new Map([
  [INVOICE_KIND, 'purchases'],
  [VOUCHER_KIND, 'vouchers'],
  [SUPPLIER_PAYMENT_KIND, 'vouchers'],
  [JOURNAL_VOUCHER_KIND, 'journal'],
  [ADVANCE_REQUEST_KIND, 'advances'],
  [ADVANCE_REFUND_KIND, 'advances'],
  [EXPENSE_CLAIM_KIND, 'advances'],
  [REVERSAL_KIND, 'reversals'],
]);

// What the CSV calls a proposal: finer than the filters, so a sale is never read as a purchase.
export const INBOX_CSV_KINDS = [
  'purchase',
  'sale',
  'voucher',
  'supplierPayment',
  'journal',
  'advanceRequest',
  'advanceRefund',
  'expenseClaim',
  'reversal',
  'other',
] as const;
export type InboxCsvKind = (typeof INBOX_CSV_KINDS)[number];

const CSV_KIND_OF: ReadonlyMap<string, InboxCsvKind> = new Map([
  [VOUCHER_KIND, 'voucher'],
  [SUPPLIER_PAYMENT_KIND, 'supplierPayment'],
  [JOURNAL_VOUCHER_KIND, 'journal'],
  [ADVANCE_REQUEST_KIND, 'advanceRequest'],
  [ADVANCE_REFUND_KIND, 'advanceRefund'],
  [EXPENSE_CLAIM_KIND, 'expenseClaim'],
  [REVERSAL_KIND, 'reversal'],
]);

// The fields of a list item these helpers read.
export interface InboxCsvItem {
  id: string;
  kind: string;
  status: string;
  title: string;
  direction: 'sale' | 'purchase' | null;
  sellerName: string | null;
  buyerName: string | null;
  partyName?: string | null | undefined;
  total: string | null;
  currency?: string | null | undefined;
  issueDate: string | null;
  failedChecks: number;
  warnChecks: number;
  anomalyChecks?: number | undefined;
  unclassifiedLines: number;
  signatureStatus: SignatureStatus | null;
  duplicateOf: string | null;
  createdAt: string;
  requestedByAgent: { name: string } | null;
  requestedByMcp?: { client: string } | null | undefined;
  voided: boolean;
  confidenceTier?: ConfidenceTier | undefined;
}

export function matchesInboxKind(item: { kind: string }, filter: InboxKindFilter): boolean {
  return filter === 'all' || FILTER_OF_KIND.get(item.kind) === filter;
}

// How many proposals each kind filter would show. A kind no filter names (an Engage reply, an ads request) counts in 'all' only.
export function countInboxKinds(items: ReadonlyArray<{ kind: string }>): Record<InboxKindFilter, number> {
  const counts: Record<InboxKindFilter, number> = { all: items.length, purchases: 0, vouchers: 0, journal: 0, advances: 0, reversals: 0 };
  for (const item of items) {
    const filter = FILTER_OF_KIND.get(item.kind);
    if (filter) counts[filter] += 1;
  }
  return counts;
}

// The words of a query, Vietnamese marks and case ignored. No word means no search.
export function inboxSearchTokens(query: string): string[] {
  return foldWord(query).split(/\s+/).filter((token) => token !== '');
}

// Every word must be found in the proposal's parties or its title, which carries the invoice or voucher number and the description.
export function matchesInboxSearch(
  item: Pick<InboxCsvItem, 'title' | 'sellerName' | 'buyerName' | 'partyName'>,
  tokens: readonly string[],
): boolean {
  if (tokens.length === 0) return true;
  const text = foldWord([item.sellerName, item.buyerName, item.partyName, item.title].filter(Boolean).join(' '));
  return tokens.every((token) => text.includes(token));
}

export interface InboxCurrencyTotal {
  currency: string;
  total: string;
}

export interface InboxExposure {
  count: number;
  // One exact sum for each currency, the book currency first; amounts in different currencies are never added together.
  totals: InboxCurrencyTotal[];
  // Proposals left out of the sums: with no readable amount (a reversal has none), or voided and so no longer in the books.
  withoutAmount: number;
  voided: number;
}

const itemCurrency = (item: { currency?: string | null | undefined }, bookCurrency: string): string => item.currency || bookCurrency;

const AMOUNT = /^-?\d+(?:\.\d+)?$/;

function exposure(items: readonly InboxCsvItem[], bookCurrency: string): InboxExposure {
  const sums = new Map<string, InstanceType<typeof Decimal>>();
  let withoutAmount = 0;
  let voided = 0;
  for (const item of items) {
    if (item.voided) {
      voided += 1;
    } else if (item.total === null || !AMOUNT.test(item.total)) {
      withoutAmount += 1;
    } else {
      const currency = itemCurrency(item, bookCurrency);
      sums.set(currency, (sums.get(currency) ?? new Decimal(0)).plus(item.total));
    }
  }
  const totals = [...sums]
    .sort(([a], [b]) => Number(b === bookCurrency) - Number(a === bookCurrency) || a.localeCompare(b, 'en'))
    .map(([currency, sum]) => ({ currency, total: sum.toFixed() }));
  return { count: items.length, totals, withoutAmount, voided };
}

export interface InboxSummary {
  visible: InboxExposure;
  // The high-confidence proposals a bulk approval would take, by the same rule as its "select" button.
  ready: InboxExposure;
  unverifiedSignatures: number;
}

export function summarizeInbox(items: readonly InboxCsvItem[], bookCurrency: string): InboxSummary {
  return {
    visible: exposure(items, bookCurrency),
    ready: exposure(highConfidenceSelectable(items, REVERSAL_KIND), bookCurrency),
    unverifiedSignatures: items.filter((item) => item.signatureStatus === 'unverified').length,
  };
}

export const INBOX_CSV_COLUMNS = [
  'party',
  'title',
  'kind',
  'status',
  'issueDate',
  'entity',
  'total',
  'currency',
  'confidence',
  'signature',
  'failedChecks',
  'warnChecks',
  'anomalyChecks',
  'unclassifiedLines',
  'duplicate',
  'requestedBy',
  'received',
  'id',
] as const;
export type InboxCsvColumn = (typeof INBOX_CSV_COLUMNS)[number];

export interface InboxCsvLabels {
  headers: Readonly<Record<InboxCsvColumn, string>>;
  kinds: Readonly<Record<InboxCsvKind, string>>;
  confidence: Readonly<Record<ConfidenceTier, string>>;
  // An invoice read from a PDF or a photo has no signature to verify, which is not an unverified one.
  signatures: Readonly<Record<SignatureStatus, string>>;
  status: (item: InboxCsvItem) => string;
  yes: string;
  no: string;
}

const csvKind = (item: InboxCsvItem): InboxCsvKind =>
  item.kind === INVOICE_KIND ? (item.direction === 'sale' ? 'sale' : 'purchase') : (CSV_KIND_OF.get(item.kind) ?? 'other');

// The other party, or nothing: the title has its own column and never stands in for a party that is not known.
const csvParty = (item: InboxCsvItem): string | null =>
  item.kind === INVOICE_KIND ? (item.direction === 'sale' ? item.buyerName : item.sellerName) : (item.partyName ?? null);

// The listed proposals as RFC 4180 text with a BOM: names and titles come from uploaded files, so every text cell is
// neutralized against spreadsheet formulas, and amounts are canonical decimal strings.
export function buildInboxCsv<T extends InboxCsvItem>(input: {
  items: readonly T[];
  bookCurrency: string;
  entityOf: (item: T) => string;
  labels: InboxCsvLabels;
}): string {
  const { labels } = input;
  const cells = (item: T): Record<InboxCsvColumn, string> => ({
    party: textCell(csvParty(item)),
    title: textCell(item.title),
    kind: textCell(labels.kinds[csvKind(item)]),
    status: textCell(labels.status(item)),
    issueDate: textCell(item.issueDate),
    entity: textCell(input.entityOf(item)),
    total: decimalCell(item.total),
    currency: item.total === null ? '' : textCell(itemCurrency(item, input.bookCurrency)),
    confidence: item.confidenceTier ? textCell(labels.confidence[item.confidenceTier]) : '',
    signature: item.signatureStatus ? textCell(labels.signatures[item.signatureStatus]) : '',
    failedChecks: String(item.failedChecks),
    warnChecks: String(item.warnChecks),
    anomalyChecks: String(item.anomalyChecks ?? 0),
    unclassifiedLines: String(item.unclassifiedLines),
    duplicate: textCell(item.duplicateOf !== null ? labels.yes : labels.no),
    requestedBy: textCell(item.requestedByAgent?.name || item.requestedByMcp?.client),
    received: textCell(item.createdAt),
    id: textCell(item.id),
  });
  const rows = input.items.map((item) => {
    const row = cells(item);
    return INBOX_CSV_COLUMNS.map((column) => row[column]).join(',');
  });
  return `${CSV_UTF8_BOM}${[INBOX_CSV_COLUMNS.map((column) => textCell(labels.headers[column])).join(','), ...rows].join('\r\n')}`;
}

export function inboxCsvFilename(options: { orgSlug: string; tab: InboxTab; kind: InboxKindFilter; todayIso: string }): string {
  const parts = [sanitizeRecurringCsvSegment(options.orgSlug, ''), 'approvals', options.tab, options.kind === 'all' ? '' : options.kind, options.todayIso];
  return sanitizeDownloadFilename(`${parts.filter((part) => part !== '').join('-')}.csv`);
}

// Saves the file; false when the browser cannot. The object URL is revoked later, once the download has started.
export const downloadInboxCsv = downloadRecurringSalesInvoicesCsv;
