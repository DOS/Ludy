// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese-diacritic-insensitive search, aging-band filter, exact decimal.js KPI summary,
// and formula-safe UTF-8 BOM RFC 4180 CRLF CSV export for Doubtful-Debt Receivables Review (#12571).
import type { ReceivableReview, ReceivableReviewBand } from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const RECEIVABLE_REVIEW_CSV_UTF8_BOM = '\uFEFF';
export const RECEIVABLE_REVIEW_CSV_REVOKE_DELAY_MS = 1000;

const RECEIVABLE_REVIEW_OVERDUE_BANDS = [
  'under_6_months',
  'months_6_to_12',
  'years_1_to_2',
  'years_2_to_3',
  'years_3_plus',
] as const;

export const RECEIVABLE_REVIEW_FILTER_BANDS = ['all', ...RECEIVABLE_REVIEW_OVERDUE_BANDS] as const;
export type ReceivableReviewBandFilter = (typeof RECEIVABLE_REVIEW_FILTER_BANDS)[number];

export type ReceivableReviewInvoiceRow = ReceivableReview['invoices'][number];
type ReceivableReviewBandRow = ReceivableReview['bands'][number];

interface ReceivableReviewFilters {
  query?: string | undefined;
  band?: ReceivableReviewBandFilter | undefined;
  formatInvoiceLabel?: ((invoice: ReceivableReviewInvoiceRow) => string) | undefined;
}

interface ReceivableReviewFilteredSummary {
  invoiceCount: number;
  customerCount: number;
  overdueExposure: string;
  referenceAllowance: string;
}

export interface ReceivableReviewCsvLabels {
  headers: {
    asOf: string;
    customer: string;
    invoice: string;
    invoiceDate: string;
    dueDate: string;
    daysOverdue: string;
    monthsOverdue: string;
    band: string;
    currency: string;
    amountDue: string;
    referencePercent: string;
    referenceAllowance: string;
  };
  bandLabel: (band: ReceivableReviewBand) => string;
  invoiceLabel: (invoice: ReceivableReviewInvoiceRow) => string;
}

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus invisible Unicode format/control/filler characters
// before testing for spreadsheet formula triggers (=, +, -, @, \t, \r, \n).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive substring search:
 * decomposes NFD combining marks, maps d/D with stroke to d, lowercases, and collapses whitespace.
 */
export function normalizeReceivableReviewSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Filters overdue receivables by aging band and multi-token diacritic-insensitive search
 * across customer name, invoice series/number, opening label, and due/invoice dates.
 * Pure and synchronous so CSV export can evaluate directly against live input with zero lag.
 */
export function filterReceivableReviewInvoices(
  invoices: readonly ReceivableReviewInvoiceRow[],
  filters: ReceivableReviewFilters = {},
): ReceivableReviewInvoiceRow[] {
  const band = filters.band ?? 'all';
  const normalizedQuery = normalizeReceivableReviewSearchText(filters.query ?? '');
  const tokens = normalizedQuery ? normalizedQuery.split(' ') : [];

  return invoices.filter((invoice) => {
    if (band !== 'all' && invoice.band !== band) return false;
    if (tokens.length === 0) return true;

    const invoiceText = filters.formatInvoiceLabel
      ? filters.formatInvoiceLabel(invoice)
      : `${invoice.series} ${invoice.number}`.trim();
    const haystack = normalizeReceivableReviewSearchText(
      [
        invoice.partyName,
        invoice.series,
        invoice.number,
        invoiceText,
        invoice.dueDate,
        invoice.date,
      ]
        .filter((part) => part.length > 0)
        .join(' '),
    );
    return tokens.every((token) => haystack.includes(token));
  });
}

function parseFiniteDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !SAFE_SIGNED_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function canonicalDecimalString(dec: DecimalValue): string {
  return dec.isZero() ? '0' : dec.toFixed();
}

function buildReferencePercentMap(
  bands: readonly ReceivableReviewBandRow[],
): Map<ReceivableReviewBand, string | null> {
  const map = new Map<ReceivableReviewBand, string | null>();
  for (const row of bands) {
    map.set(row.band, row.referencePercent);
  }
  return map;
}

/**
 * Computes exact decimal.js KPI totals over filtered overdue invoices (zero JS float math):
 * invoice count, distinct customer count, filtered overdue exposure, and filtered reference allowance.
 */
export function summarizeReceivableReviewInvoices(
  invoices: readonly ReceivableReviewInvoiceRow[],
  bands: readonly ReceivableReviewBandRow[],
): ReceivableReviewFilteredSummary {
  const percentByBand = buildReferencePercentMap(bands);
  const customerIds = new Set<string>();
  let overdueExposure = new Decimal(0);
  let referenceAllowance = new Decimal(0);

  for (const invoice of invoices) {
    customerIds.add(invoice.partyId);
    const amount = parseFiniteDecimal(invoice.amountDue);
    if (!amount) continue;
    overdueExposure = overdueExposure.plus(amount);
    const pctRaw = percentByBand.get(invoice.band) ?? null;
    const pct = parseFiniteDecimal(pctRaw);
    if (pct) {
      referenceAllowance = referenceAllowance.plus(amount.times(pct).dividedBy(100));
    }
  }

  return {
    invoiceCount: invoices.length,
    customerCount: customerIds.size,
    overdueExposure: canonicalDecimalString(overdueExposure),
    referenceAllowance: canonicalDecimalString(referenceAllowance),
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode format/control/filler characters.
 */
export function neutralizeReceivableReviewCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Neutralizes formula payloads and quotes every text cell per RFC 4180 so locale delimiters
 * or embedded quotes/newlines cannot split or inject spreadsheet cells.
 */
export function escapeReceivableReviewCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeReceivableReviewCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats an amount as a canonical decimal.js string (zero JS float math).
 * Non-numeric or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatReceivableReviewDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const dec = parseFiniteDecimal(trimmed);
  if (!dec) {
    return escapeReceivableReviewCsvCell(raw);
  }
  const canonical = canonicalDecimalString(dec);
  return SAFE_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeReceivableReviewCsvCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM (\uFEFF) RFC 4180 CRLF CSV export for filtered overdue receivables.
 */
export function buildReceivableReviewCsv(
  invoices: readonly ReceivableReviewInvoiceRow[],
  options: {
    asOf: string;
    currency: string;
    bands: readonly ReceivableReviewBandRow[];
    labels: ReceivableReviewCsvLabels;
  },
): string {
  const { asOf, bands, labels } = options;
  const currency = options.currency.trim().toUpperCase() || 'VND';
  const percentByBand = buildReferencePercentMap(bands);

  const headerCells = [
    labels.headers.asOf,
    labels.headers.customer,
    labels.headers.invoice,
    labels.headers.invoiceDate,
    labels.headers.dueDate,
    labels.headers.daysOverdue,
    labels.headers.monthsOverdue,
    labels.headers.band,
    labels.headers.currency,
    labels.headers.amountDue,
    labels.headers.referencePercent,
    labels.headers.referenceAllowance,
  ];
  const lines: string[] = [headerCells.map(escapeReceivableReviewCsvCell).join(',')];

  for (const invoice of invoices) {
    const amount = parseFiniteDecimal(invoice.amountDue);
    const pctRaw = percentByBand.get(invoice.band) ?? null;
    const pct = parseFiniteDecimal(pctRaw);
    const allowanceCell =
      amount && pct ? formatReceivableReviewDecimalCell(canonicalDecimalString(amount.times(pct).dividedBy(100))) : '';
    const daysCell =
      Number.isInteger(invoice.daysOverdue) && invoice.daysOverdue >= 0 ? String(invoice.daysOverdue) : '0';
    const monthsCell =
      Number.isInteger(invoice.monthsOverdue) && invoice.monthsOverdue >= 0 ? String(invoice.monthsOverdue) : '0';

    const row = [
      escapeReceivableReviewCsvCell(asOf),
      escapeReceivableReviewCsvCell(invoice.partyName),
      escapeReceivableReviewCsvCell(labels.invoiceLabel(invoice)),
      escapeReceivableReviewCsvCell(invoice.date),
      escapeReceivableReviewCsvCell(invoice.dueDate),
      daysCell,
      monthsCell,
      escapeReceivableReviewCsvCell(labels.bandLabel(invoice.band)),
      escapeReceivableReviewCsvCell(currency),
      formatReceivableReviewDecimalCell(invoice.amountDue),
      pctRaw !== null ? formatReceivableReviewDecimalCell(pctRaw) : '',
      allowanceCell,
    ];
    lines.push(row.join(','));
  }

  return `${RECEIVABLE_REVIEW_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeReceivableReviewFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = normalizeReceivableReviewSearchText(withoutInvisible)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeReceivableReviewCsvFilename(
  rawFilename: string,
  fallbackBase = 'receivable-review',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeReceivableReviewFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function receivableReviewCsvFilename(options: {
  orgSlug?: string | undefined;
  asOf?: string | undefined;
  band?: ReceivableReviewBandFilter | undefined;
  partial?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug
    ? sanitizeReceivableReviewFilenameSegment(options.orgSlug, '')
    : '';
  const asOfSegment = options.asOf && SAFE_DATE_RE.test(options.asOf) ? options.asOf : '';
  const bandSegment =
    options.band && options.band !== 'all'
      ? sanitizeReceivableReviewFilenameSegment(options.band, '', 24)
      : '';
  const partialSegment = options.partial ? 'partial' : '';

  const parts = [
    slugSegment,
    'receivable-review',
    asOfSegment,
    bandSegment,
    partialSegment,
  ].filter((part) => part.length > 0);

  return sanitizeReceivableReviewCsvFilename(`${parts.join('-')}.csv`);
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

/**
 * Triggers a browser CSV download with a sanitized filename and deferred URL.revokeObjectURL
 * cleanup so browsers finish reading the Blob before revocation.
 */
export function downloadReceivableReviewCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeReceivableReviewCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  let revokeScheduled = false;

  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.rel = 'noopener noreferrer';
    if (anchor.style && typeof anchor.style === 'object') {
      anchor.style.display = 'none';
    }
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
    return true;
  } finally {
    try {
      if (anchor && typeof anchor.remove === 'function') {
        anchor.remove();
      } else if (anchor?.parentNode && typeof anchor.parentNode.removeChild === 'function') {
        anchor.parentNode.removeChild(anchor);
      }
    } catch {
      // Best-effort DOM cleanup so click errors are not masked.
    }
    if (clicked) {
      try {
        if (typeof setTimeout === 'function') {
          setTimeout(() => {
            revokeObjectUrlSafely(url);
          }, RECEIVABLE_REVIEW_CSV_REVOKE_DELAY_MS);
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
