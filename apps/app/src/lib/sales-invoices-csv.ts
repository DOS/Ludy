// SPDX-License-Identifier: AGPL-3.0-only
// Pure quick-filter, multi-currency decimal.js summary, and formula-safe UTF-8 BOM RFC-4180 CRLF
// CSV export helpers for the Sales Invoices register (/$slug/sales-invoices).
import { isEInvoiceEodOverdue, type EInvoiceDraftSummary } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const SALES_INVOICES_CSV_UTF8_BOM = '\uFEFF';

export const SALES_INVOICE_QUICK_FILTERS = ['all', 'needs_attention', 'corrections'] as const;
export type SalesInvoiceQuickFilter = (typeof SALES_INVOICE_QUICK_FILTERS)[number];

export interface SalesInvoiceQuickFilterCounts {
  all: number;
  needs_attention: number;
  corrections: number;
}

export interface SalesInvoiceCurrencySummary {
  currency: string;
  count: number;
  countedRows: number;
  replacedExcludedCount: number;
  pendingReplacementExcludedCount: number;
  draftCount: number;
  issuedCount: number;
  needsAttentionCount: number;
  correctionCount: number;
  total: string;
}

export interface SalesInvoicesSummary {
  count: number;
  countedRows: number;
  replacedExcludedCount: number;
  pendingReplacementExcludedCount: number;
  draftCount: number;
  issuedCount: number;
  needsAttentionCount: number;
  correctionCount: number;
  byCurrency: readonly SalesInvoiceCurrencySummary[];
}

export interface SalesInvoicesCsvLabels {
  headers: {
    date: string;
    buyer: string;
    buyerKind: string;
    series: string;
    seriesKind: string;
    invoiceNumber: string;
    total: string;
    currency: string;
    status: string;
    eodTransmission: string;
    issueCount: string;
    correction: string;
    notes: string;
  };
  consumerName: string;
  buyerKinds: Readonly<Record<EInvoiceDraftSummary['buyerKind'], string>>;
  resolveStateLabel: (state: string) => string;
  resolveSeriesKindLabel?: ((kind: EInvoiceDraftSummary['seriesKind'], symbol: string | null) => string) | undefined;
  resolveEodLabel?: ((row: EInvoiceDraftSummary) => string) | undefined;
  resolveErrorLabel?: ((errorCode: string) => string) | undefined;
  corrections: Readonly<Record<'adjustment' | 'replacement', string>>;
  replacedNote: string;
  truncatedRowLabel: string;
  truncatedNotice: string;
}

export interface BuildSalesInvoicesCsvInput {
  rows: readonly EInvoiceDraftSummary[];
  defaultCurrency: string;
  isGlobal: boolean;
  isTruncated: boolean;
  labels: SalesInvoicesCsvLabels;
}

type DecimalInstance = InstanceType<typeof Decimal>;

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
// Leading ASCII whitespace, C0/C1 controls, or Unicode format/invisible chars spreadsheets may strip before evaluating a formula.
const LEADING_FORMULA_MASK_RE = /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]+/u;
// Strict canonical signed decimal string (optional leading '-', no leading '+', no scientific notation or formula operators).
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
// Base-10 decimal syntax only (rejects hex/binary/octal/scientific inputs).
const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const CSV_NEEDS_QUOTING_RE = /[",;\t\r\n]/;
const BLOB_REVOKE_DELAY_MS = 10_000;

function parseFiniteDecimal(raw: string | null | undefined): DecimalInstance | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !STRICT_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function toCanonicalDecimalString(dec: DecimalInstance): string {
  if (dec.isZero()) return '0';
  const fixed = dec.toFixed();
  const stripped = fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
  return NEGATIVE_ZERO_RE.test(stripped) || stripped === '' ? '0' : stripped;
}

function normalizeCanonicalDecimal(raw: string): string {
  if (NEGATIVE_ZERO_RE.test(raw)) return '0';
  if (!raw.includes('.')) return raw;
  const stripped = raw.replace(/\.?0+$/, '');
  return stripped === '-0' || stripped === '' ? '0' : stripped;
}

export function resolveSalesInvoiceCurrency(
  currency: string | null | undefined,
  defaultCurrency = 'VND',
): string {
  const rowCode = currency?.trim().toUpperCase();
  if (rowCode && ISO_CURRENCY_RE.test(rowCode)) return rowCode;
  const fallback = defaultCurrency?.trim().toUpperCase();
  if (fallback && ISO_CURRENCY_RE.test(fallback)) return fallback;
  return 'VND';
}

/**
 * True when an invoice requires human action before or after issuance:
 * - validation issues on a draft (`issueCount > 0`),
 * - provider/tax-authority failure or rejection (`state` is `failed`/`rejected`),
 * - held or returned submission (`errorCode !== null` while `draft`, `submitting`, or `pending`;
 *   excludes `issued` + `FILES_UNAVAILABLE` which retries automatically),
 * - failed or overdue end-of-day tax transmission on an issued cash-register invoice.
 */
export function isSalesInvoiceNeedsAttention(
  row: Pick<
    EInvoiceDraftSummary,
    | 'state'
    | 'issueCount'
    | 'errorCode'
    | 'eodTransmissionState'
    | 'seriesKind'
    | 'seriesSymbol'
    | 'issuedAt'
    | 'date'
  >,
  now?: Date,
): boolean {
  if (row.issueCount > 0) return true;
  if (row.state === 'failed' || row.state === 'rejected') return true;
  if (
    row.errorCode !== null &&
    (row.state === 'draft' || row.state === 'submitting' || row.state === 'pending')
  ) {
    return true;
  }
  if (row.state === 'issued' && row.eodTransmissionState === 'failed') return true;
  if (isEInvoiceEodOverdue(row, now)) return true;
  return false;
}

export function isSalesInvoiceCorrection(
  row: Pick<EInvoiceDraftSummary, 'correction'>,
): boolean {
  return row.correction?.kind === 'adjustment' || row.correction?.kind === 'replacement';
}

export function countSalesInvoiceQuickFilters(
  rows: readonly Pick<
    EInvoiceDraftSummary,
    | 'state'
    | 'issueCount'
    | 'errorCode'
    | 'eodTransmissionState'
    | 'seriesKind'
    | 'seriesSymbol'
    | 'issuedAt'
    | 'date'
    | 'correction'
  >[],
  now?: Date,
): SalesInvoiceQuickFilterCounts {
  let needsAttention = 0;
  let corrections = 0;
  for (const row of rows) {
    if (isSalesInvoiceNeedsAttention(row, now)) needsAttention += 1;
    if (isSalesInvoiceCorrection(row)) corrections += 1;
  }
  return {
    all: rows.length,
    needs_attention: needsAttention,
    corrections,
  };
}

export function filterSalesInvoices<
  T extends Pick<
    EInvoiceDraftSummary,
    | 'state'
    | 'date'
    | 'buyerName'
    | 'seriesSymbol'
    | 'seriesKind'
    | 'issuedNumber'
    | 'issuedAt'
    | 'currency'
    | 'issueCount'
    | 'errorCode'
    | 'eodTransmissionState'
    | 'correction'
  >,
>(
  rows: readonly T[],
  filters: {
    quickFilter: SalesInvoiceQuickFilter;
    state: string;
    query: string;
    isGlobal?: boolean | undefined;
    now?: Date | undefined;
  },
): T[] {
  const term = filters.query.trim().toLowerCase();
  if (filters.quickFilter === 'all' && filters.state === 'all' && term === '') {
    return [...rows];
  }
  return rows.filter((row) => {
    if (filters.quickFilter === 'needs_attention' && !isSalesInvoiceNeedsAttention(row, filters.now)) return false;
    if (filters.quickFilter === 'corrections' && !isSalesInvoiceCorrection(row)) return false;
    if (filters.state !== 'all' && row.state !== filters.state) return false;
    if (term === '') return true;
    // Match ISO currency only on exact 3-letter code so Vietnamese searches like "vn" (VNPT/VNG) do not match every VND row.
    if (term.length === 3 && (row.currency ?? '').trim().toLowerCase() === term) return true;
    const haystack = [
      row.buyerName ?? '',
      filters.isGlobal ? '' : (row.seriesSymbol ?? ''),
      row.issuedNumber ?? '',
      row.date,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(term);
  });
}

/**
 * Computes loaded filtered sales invoice totals strictly via decimal.js (zero JS float math),
 * grouped per currency with deterministic ordering (defaultCurrency first, then ASCII alphabetical).
 * Replaced originals and unissued replacement drafts whose original is also in the active set are
 * excluded from monetary sums by default to prevent double-counting, and disclosed in counts.
 */
export function summarizeSalesInvoices(
  rows: readonly Pick<
    EInvoiceDraftSummary,
    | 'id'
    | 'state'
    | 'total'
    | 'currency'
    | 'issueCount'
    | 'errorCode'
    | 'eodTransmissionState'
    | 'seriesKind'
    | 'seriesSymbol'
    | 'issuedAt'
    | 'date'
    | 'correction'
    | 'replaced'
  >[],
  options: {
    defaultCurrency?: string | undefined;
    includeReplaced?: boolean | undefined;
    now?: Date | undefined;
  } = {},
): SalesInvoicesSummary {
  const defaultCurrency = resolveSalesInvoiceCurrency(options.defaultCurrency, 'VND');
  const includeReplaced = options.includeReplaced === true;

  const activeOriginalIds = new Set<string>();
  if (!includeReplaced) {
    for (const row of rows) {
      if (!row.replaced) activeOriginalIds.add(row.id);
    }
  }

  interface Bucket {
    currency: string;
    count: number;
    countedRows: number;
    replacedExcludedCount: number;
    pendingReplacementExcludedCount: number;
    draftCount: number;
    issuedCount: number;
    needsAttentionCount: number;
    correctionCount: number;
    total: DecimalInstance;
  }

  const buckets = new Map<string, Bucket>();
  let totalCountedRows = 0;
  let totalReplacedExcluded = 0;
  let totalPendingReplacementExcluded = 0;
  let totalDraftCount = 0;
  let totalIssuedCount = 0;
  let totalNeedsAttention = 0;
  let totalCorrectionCount = 0;

  for (const row of rows) {
    const currency = resolveSalesInvoiceCurrency(row.currency, defaultCurrency);
    let bucket = buckets.get(currency);
    if (!bucket) {
      bucket = {
        currency,
        count: 0,
        countedRows: 0,
        replacedExcludedCount: 0,
        pendingReplacementExcludedCount: 0,
        draftCount: 0,
        issuedCount: 0,
        needsAttentionCount: 0,
        correctionCount: 0,
        total: new Decimal(0),
      };
      buckets.set(currency, bucket);
    }

    bucket.count += 1;
    if (row.state === 'draft') {
      bucket.draftCount += 1;
      totalDraftCount += 1;
    } else if (row.state === 'issued') {
      bucket.issuedCount += 1;
      totalIssuedCount += 1;
    }
    if (isSalesInvoiceNeedsAttention(row, options.now)) {
      bucket.needsAttentionCount += 1;
      totalNeedsAttention += 1;
    }
    if (isSalesInvoiceCorrection(row)) {
      bucket.correctionCount += 1;
      totalCorrectionCount += 1;
    }

    if (!includeReplaced && row.replaced) {
      bucket.replacedExcludedCount += 1;
      totalReplacedExcluded += 1;
      continue;
    }

    if (
      !includeReplaced &&
      row.state !== 'issued' &&
      row.correction?.kind === 'replacement' &&
      activeOriginalIds.has(row.correction.originalDraftId)
    ) {
      bucket.pendingReplacementExcludedCount += 1;
      totalPendingReplacementExcluded += 1;
      continue;
    }

    bucket.countedRows += 1;
    totalCountedRows += 1;

    const totalDec = parseFiniteDecimal(row.total);
    if (totalDec !== null) {
      bucket.total = bucket.total.plus(totalDec);
    }
  }

  const byCurrency: SalesInvoiceCurrencySummary[] = [...buckets.values()]
    .sort((a, b) => {
      if (a.currency === defaultCurrency && b.currency !== defaultCurrency) return -1;
      if (b.currency === defaultCurrency && a.currency !== defaultCurrency) return 1;
      return a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0;
    })
    .map((bucket) => ({
      currency: bucket.currency,
      count: bucket.count,
      countedRows: bucket.countedRows,
      replacedExcludedCount: bucket.replacedExcludedCount,
      pendingReplacementExcludedCount: bucket.pendingReplacementExcludedCount,
      draftCount: bucket.draftCount,
      issuedCount: bucket.issuedCount,
      needsAttentionCount: bucket.needsAttentionCount,
      correctionCount: bucket.correctionCount,
      total: toCanonicalDecimalString(bucket.total),
    }));

  return {
    count: rows.length,
    countedRows: totalCountedRows,
    replacedExcludedCount: totalReplacedExcluded,
    pendingReplacementExcludedCount: totalPendingReplacementExcluded,
    draftCount: totalDraftCount,
    issuedCount: totalIssuedCount,
    needsAttentionCount: totalNeedsAttention,
    correctionCount: totalCorrectionCount,
    byCurrency,
  };
}

/**
 * Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`)
 * both raw and after leading ASCII whitespace, control, or Unicode invisible/format chars.
 */
export function neutralizeSalesInvoiceCsvText(raw: string): string {
  if (raw.length === 0) return '';
  const unmasked = raw.replace(LEADING_FORMULA_MASK_RE, '');
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(unmasked)
  ) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Escapes a text cell per RFC 4180 after neutralizing spreadsheet formula triggers.
 */
export function escapeSalesInvoiceCsvTextCell(raw: string | null | undefined): string {
  const safe = neutralizeSalesInvoiceCsvText(raw ?? '');
  if (CSV_NEEDS_QUOTING_RE.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Formats a numeric amount as a canonical decimal string without JS float drift,
 * neutralizing any malformed or formula-like string as escaped text.
 */
export function formatSalesInvoiceCsvDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (CANONICAL_DECIMAL_RE.test(trimmed)) {
    return normalizeCanonicalDecimal(trimmed);
  }
  const unmasked = raw.replace(LEADING_FORMULA_MASK_RE, '');
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(trimmed) ||
    FORMULA_INJECTION_PREFIX_RE.test(unmasked)
  ) {
    return escapeSalesInvoiceCsvTextCell(raw);
  }
  const parsed = parseFiniteDecimal(trimmed);
  if (parsed !== null) {
    const canonical = toCanonicalDecimalString(parsed);
    if (CANONICAL_DECIMAL_RE.test(canonical)) return canonical;
  }
  return escapeSalesInvoiceCsvTextCell(raw);
}

function formatNonNegativeIntCell(value: number): string {
  return Number.isInteger(value) && value >= 0 ? String(value) : '0';
}

/**
 * Builds a formula-safe UTF-8 BOM RFC-4180 CRLF CSV of the filtered sales invoices,
 * omitting VN-only e-invoice series and tax-authority transmission columns for Global orgs,
 * and appending an explicit truncation disclosure row whenever `isTruncated` is true.
 */
export function buildSalesInvoicesCsv(input: BuildSalesInvoicesCsvInput): string {
  const defaultCurrency = resolveSalesInvoiceCurrency(input.defaultCurrency, 'VND');
  const h = input.labels.headers;
  const headerCells = input.isGlobal
    ? [
        h.date,
        h.buyer,
        h.buyerKind,
        h.invoiceNumber,
        h.total,
        h.currency,
        h.status,
        h.issueCount,
        h.correction,
        h.notes,
      ]
    : [
        h.date,
        h.buyer,
        h.buyerKind,
        h.series,
        h.seriesKind,
        h.invoiceNumber,
        h.total,
        h.currency,
        h.status,
        h.eodTransmission,
        h.issueCount,
        h.correction,
        h.notes,
      ];

  const lines: string[] = [headerCells.map(escapeSalesInvoiceCsvTextCell).join(',')];

  for (const row of input.rows) {
    const currency = resolveSalesInvoiceCurrency(row.currency, defaultCurrency);
    const buyerName = row.buyerName ?? input.labels.consumerName;
    const buyerKindLabel = input.labels.buyerKinds[row.buyerKind] ?? row.buyerKind;
    const statusLabel = input.labels.resolveStateLabel(row.state);
    const correctionLabel = row.correction ? (input.labels.corrections[row.correction.kind] ?? row.correction.kind) : '';
    const noteParts: string[] = [];
    if (row.replaced) noteParts.push(input.labels.replacedNote);
    if (row.errorCode !== null) {
      noteParts.push(input.labels.resolveErrorLabel ? input.labels.resolveErrorLabel(row.errorCode) : row.errorCode);
    }
    const notesText = noteParts.join('; ');

    if (input.isGlobal) {
      lines.push(
        [
          escapeSalesInvoiceCsvTextCell(row.date),
          escapeSalesInvoiceCsvTextCell(buyerName),
          escapeSalesInvoiceCsvTextCell(buyerKindLabel),
          escapeSalesInvoiceCsvTextCell(row.issuedNumber ?? ''),
          formatSalesInvoiceCsvDecimalCell(row.total),
          escapeSalesInvoiceCsvTextCell(currency),
          escapeSalesInvoiceCsvTextCell(statusLabel),
          formatNonNegativeIntCell(row.issueCount),
          escapeSalesInvoiceCsvTextCell(correctionLabel),
          escapeSalesInvoiceCsvTextCell(notesText),
        ].join(','),
      );
    } else {
      const seriesKindLabel = input.labels.resolveSeriesKindLabel
        ? input.labels.resolveSeriesKindLabel(row.seriesKind, row.seriesSymbol)
        : (row.seriesKind ?? '');
      const eodLabel = input.labels.resolveEodLabel ? input.labels.resolveEodLabel(row) : '';
      lines.push(
        [
          escapeSalesInvoiceCsvTextCell(row.date),
          escapeSalesInvoiceCsvTextCell(buyerName),
          escapeSalesInvoiceCsvTextCell(buyerKindLabel),
          escapeSalesInvoiceCsvTextCell(row.seriesSymbol ?? ''),
          escapeSalesInvoiceCsvTextCell(seriesKindLabel),
          escapeSalesInvoiceCsvTextCell(row.issuedNumber ?? ''),
          formatSalesInvoiceCsvDecimalCell(row.total),
          escapeSalesInvoiceCsvTextCell(currency),
          escapeSalesInvoiceCsvTextCell(statusLabel),
          escapeSalesInvoiceCsvTextCell(eodLabel),
          formatNonNegativeIntCell(row.issueCount),
          escapeSalesInvoiceCsvTextCell(correctionLabel),
          escapeSalesInvoiceCsvTextCell(notesText),
        ].join(','),
      );
    }
  }

  if (input.isTruncated) {
    const emptyMiddle = Array.from({ length: headerCells.length - 2 }, () => '');
    lines.push(
      [
        escapeSalesInvoiceCsvTextCell(input.labels.truncatedRowLabel),
        ...emptyMiddle,
        escapeSalesInvoiceCsvTextCell(input.labels.truncatedNotice),
      ].join(','),
    );
  }

  return `${SALES_INVOICES_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function sanitizeSalesInvoicesCsvSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const cleaned = (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeSalesInvoicesCsvFilename(
  rawFilename: string,
  fallbackBase = 'sales-invoices-export',
): string {
  const stripped = rawFilename.trim().replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const slugged = sanitizeSalesInvoicesCsvSegment(stripped, fallbackBase, 120);
  return sanitizeDownloadFilename(`${slugged}.csv`);
}

export function salesInvoicesCsvFilename(options: {
  todayIso: string;
  quickFilter?: SalesInvoiceQuickFilter | undefined;
  state?: string | undefined;
  orgSlug?: string | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeSalesInvoicesCsvSegment(options.orgSlug, '') : '';
  const dateSegment = /^\d{4}-\d{2}-\d{2}$/.test(options.todayIso) ? options.todayIso : 'export';
  const suffixes: string[] = [];
  if (options.quickFilter && options.quickFilter !== 'all') {
    suffixes.push(sanitizeSalesInvoicesCsvSegment(options.quickFilter, 'filtered'));
  }
  if (options.state && options.state !== 'all') {
    suffixes.push(sanitizeSalesInvoicesCsvSegment(options.state, 'state'));
  }
  const filterSuffix = suffixes.length > 0 ? `-${suffixes.join('-')}` : '';
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return sanitizeSalesInvoicesCsvFilename(`${prefix}sales-invoices${filterSuffix}-${dateSegment}.csv`);
}

function revokeObjectUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && URL !== null && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Best-effort cleanup.
    }
  }
}

export function downloadSalesInvoicesCsv(filename: string, csvContent: string): boolean {
  if (
    typeof document === 'undefined' ||
    document === null ||
    typeof document.createElement !== 'function' ||
    !document.body ||
    typeof document.body.appendChild !== 'function' ||
    typeof URL === 'undefined' ||
    URL === null ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }

  const safeFilename = sanitizeSalesInvoicesCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let clicked = false;
  let revokeScheduled = false;
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = safeFilename;
    link.rel = 'noopener noreferrer';
    if (link.style && typeof link.style === 'object') {
      link.style.display = 'none';
    }
    document.body.appendChild(link);
    try {
      link.click();
      clicked = true;
    } finally {
      try {
        if (typeof link.remove === 'function') {
          link.remove();
        } else if (link.parentNode && typeof link.parentNode.removeChild === 'function') {
          link.parentNode.removeChild(link);
        }
      } catch {
        // Best-effort DOM cleanup so click errors are not masked.
      }
    }
    return true;
  } finally {
    if (clicked) {
      try {
        if (typeof setTimeout === 'function') {
          setTimeout(() => revokeObjectUrlSafely(url), BLOB_REVOKE_DELAY_MS);
          revokeScheduled = true;
        }
      } catch {
        // Fall through to immediate revoke below.
      }
    }
    if (!revokeScheduled) {
      revokeObjectUrlSafely(url);
    }
  }
}
