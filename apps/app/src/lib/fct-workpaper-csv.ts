// SPDX-License-Identifier: AGPL-3.0-only
// Pure Vietnamese-diacritic-insensitive search, status filtering, deterministic decimal.js
// exposure/date sorting, filtered tax subtotals, and formula-safe UTF-8 BOM RFC 4180 CRLF
// Form 01/NTNN Audit Workpaper CSV export helpers (issue #12880).
// All monetary arithmetic and sorting run exclusively through decimal.js (@ludy/l10n-vn).
import type {
  FctAssessmentStatusContract,
  FctAssessmentViewContract,
  FctServiceCategoryContract,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { formatPercentRate } from './fct.ts';
import { sanitizeDownloadFilename } from './save-file.ts';

export const FCT_WORKPAPER_CSV_UTF8_BOM = '\uFEFF';
export const FCT_WORKPAPER_CSV_REVOKE_DELAY_MS = 1000;

export const FCT_STATUS_FILTERS = ['all', 'draft', 'posted', 'voided'] as const;
export type FctStatusFilter = (typeof FCT_STATUS_FILTERS)[number];

export const FCT_SORT_ORDERS = ['highestTotalFct', 'highestBaseVnd', 'invoiceDate'] as const;
export type FctSortOrder = (typeof FCT_SORT_ORDERS)[number];

const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_PERIOD_RE = /^(?:20\d{2}|2100)-(?:0[1-9]|1[0-2]|Q[1-4])$/;
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus C0/C1 controls, lone surrogates, Unicode format/bidi chars,
// invisible fillers, and Unicode Tags before testing for spreadsheet formula triggers.
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;

export interface FctStatusCounts {
  readonly all: number;
  readonly draft: number;
  readonly posted: number;
  readonly voided: number;
}

export interface FctFilteredSubtotals {
  readonly filteredCount: number;
  readonly totalCount: number;
  readonly includedCount: number;
  readonly excludedVoidedCount: number;
  readonly voidedOnly: boolean;
  readonly baseVnd: string;
  readonly vatAmountVnd: string;
  readonly citAmountVnd: string;
  readonly totalTaxVnd: string;
}

export interface FctWorkpaperCsvLabels {
  readonly headers: {
    readonly contractor: string;
    readonly invoice: string;
    readonly invoiceDate: string;
    readonly contractMode: string;
    readonly category: string;
    readonly rates: string;
    readonly baseVnd: string;
    readonly vatAmountVnd: string;
    readonly citAmountVnd: string;
    readonly totalTaxVnd: string;
    readonly status: string;
  };
  readonly unnamedContractor: string;
  readonly categoryLabel: (category: FctServiceCategoryContract) => string;
  readonly statusLabel: (status: FctAssessmentStatusContract) => string;
  readonly summaryRowLabel: (subtotals: FctFilteredSubtotals) => string;
}

export interface BuildFctWorkpaperCsvInput {
  readonly assessments: readonly FctAssessmentViewContract[];
  readonly subtotals: FctFilteredSubtotals;
  readonly labels: FctWorkpaperCsvLabels;
}

/**
 * Normalizes Vietnamese and Latin text for case- and diacritic-insensitive live search:
 * decomposes NFD combining marks, maps d/D with stroke (đ/Đ) to d, lowercases, and collapses whitespace.
 */
export function normalizeFctSearchText(raw: string | null | undefined): string {
  return (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Parses a strict finite decimal string via decimal.js (never JS Number/parseFloat).
 */
export function parseFctDecimal(raw: string | null | undefined): DecimalValue | null {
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

function canonicalDecimal(dec: DecimalValue): string {
  if (dec.isZero()) return '0';
  const fixed = dec.toFixed();
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

/**
 * Formats an assessment's invoice series and number for display, search, and CSV export
 * without exposing raw database UUIDs.
 */
export function formatFctInvoiceRef(
  row: Pick<FctAssessmentViewContract, 'invoiceSeries' | 'invoiceNumber'>,
): string {
  const series = row.invoiceSeries?.trim() ?? '';
  const num = row.invoiceNumber?.trim() ?? '';
  if (series !== '' && num !== '') return `${series}-${num}`;
  return num || series;
}

/**
 * Counts assessments by status for status filter chips (All / Draft / Posted / Void).
 */
export function countFctAssessmentsByStatus(
  assessments: readonly FctAssessmentViewContract[],
): FctStatusCounts {
  let draft = 0;
  let posted = 0;
  let voided = 0;
  for (const row of assessments) {
    if (row.status === 'draft') draft += 1;
    else if (row.status === 'posted') posted += 1;
    else if (row.status === 'voided') voided += 1;
  }
  return {
    all: assessments.length,
    draft,
    posted,
    voided,
  };
}

/**
 * Filters FCT assessments by status chip and Vietnamese-diacritic-insensitive multi-token search
 * across foreign contractor name, invoice series/number, and Circular 103 service category.
 */
export function filterFctAssessments(
  assessments: readonly FctAssessmentViewContract[],
  options: {
    readonly status: FctStatusFilter;
    readonly query?: string | null | undefined;
    readonly categoryLabel?: ((category: FctServiceCategoryContract) => string) | undefined;
    readonly unnamedContractorLabel?: string | undefined;
  },
): readonly FctAssessmentViewContract[] {
  const byStatus =
    options.status === 'all'
      ? assessments
      : assessments.filter((row) => row.status === options.status);

  const normalizedQuery = normalizeFctSearchText(options.query);
  if (normalizedQuery === '') return byStatus;
  const tokens = normalizedQuery.split(' ').filter((token) => token.length > 0);
  if (tokens.length === 0) return byStatus;

  return byStatus.filter((row) => {
    const contractorText = row.partyName?.trim() || options.unnamedContractorLabel || '';
    const invoiceRef = formatFctInvoiceRef(row);
    const localizedCategory = options.categoryLabel ? options.categoryLabel(row.serviceCategory) : '';
    const haystack = normalizeFctSearchText(
      [
        contractorText,
        row.invoiceSeries ?? '',
        row.invoiceNumber ?? '',
        invoiceRef,
        row.serviceCategory,
        row.serviceCategory.replaceAll('_', ' '),
        localizedCategory,
      ].join(' '),
    );
    return tokens.every((token) => haystack.includes(token));
  });
}

function compareDateDesc(aDate: string | null | undefined, bDate: string | null | undefined): number {
  const a = aDate?.trim() ?? '';
  const b = bDate?.trim() ?? '';
  if (a === b) return 0;
  if (a === '') return 1;
  if (b === '') return -1;
  return b.localeCompare(a);
}

/**
 * Deterministically sorts FCT assessments using pre-parsed decimal.js values (O(N) Schwartzian transform).
 * Supports highestTotalFct, highestBaseVnd, and invoiceDate (latest first).
 */
export function sortFctAssessments(
  assessments: readonly FctAssessmentViewContract[],
  sortOrder: FctSortOrder,
): readonly FctAssessmentViewContract[] {
  const mapped = assessments.map((row) => ({
    row,
    totalTax: parseFctDecimal(row.totalTaxVnd) ?? new Decimal(0),
    baseVnd: parseFctDecimal(row.baseVnd) ?? new Decimal(0),
  }));

  mapped.sort((a, b) => {
    if (sortOrder === 'highestTotalFct') {
      const taxDiff = b.totalTax.comparedTo(a.totalTax);
      if (taxDiff !== 0) return taxDiff;
      const baseDiff = b.baseVnd.comparedTo(a.baseVnd);
      if (baseDiff !== 0) return baseDiff;
      const dateDiff = compareDateDesc(a.row.invoiceDate, b.row.invoiceDate);
      if (dateDiff !== 0) return dateDiff;
      return a.row.id.localeCompare(b.row.id);
    }

    if (sortOrder === 'highestBaseVnd') {
      const baseDiff = b.baseVnd.comparedTo(a.baseVnd);
      if (baseDiff !== 0) return baseDiff;
      const taxDiff = b.totalTax.comparedTo(a.totalTax);
      if (taxDiff !== 0) return taxDiff;
      const dateDiff = compareDateDesc(a.row.invoiceDate, b.row.invoiceDate);
      if (dateDiff !== 0) return dateDiff;
      return a.row.id.localeCompare(b.row.id);
    }

    const dateDiff = compareDateDesc(a.row.invoiceDate, b.row.invoiceDate);
    if (dateDiff !== 0) return dateDiff;
    const createdDiff = compareDateDesc(a.row.createdAt, b.row.createdAt);
    if (createdDiff !== 0) return createdDiff;
    const taxDiff = b.totalTax.comparedTo(a.totalTax);
    if (taxDiff !== 0) return taxDiff;
    return a.row.id.localeCompare(b.row.id);
  });

  return mapped.map((entry) => entry.row);
}

/**
 * Applies status filter, live diacritic-insensitive search, and deterministic decimal.js sort in one pure pass.
 */
export function selectFctAssessments(
  assessments: readonly FctAssessmentViewContract[],
  options: {
    readonly status: FctStatusFilter;
    readonly query?: string | null | undefined;
    readonly sortOrder: FctSortOrder;
    readonly categoryLabel?: ((category: FctServiceCategoryContract) => string) | undefined;
    readonly unnamedContractorLabel?: string | undefined;
  },
): readonly FctAssessmentViewContract[] {
  const filtered = filterFctAssessments(assessments, options);
  return sortFctAssessments(filtered, options.sortOrder);
}

/**
 * Computes exact decimal.js subtotals (Base VND, FCT VAT, FCT CIT, Total FCT) for the visible rows.
 * Matches backend Form 01/NTNN accounting semantics: voided rows are excluded from payable subtotals
 * unless the user explicitly isolates the 'voided' status filter.
 */
export function computeFctFilteredSubtotals(options: {
  readonly visibleAssessments: readonly FctAssessmentViewContract[];
  readonly totalCount: number;
  readonly statusFilter: FctStatusFilter;
}): FctFilteredSubtotals {
  const voidedOnly = options.statusFilter === 'voided';
  let baseVnd = new Decimal(0);
  let vatAmountVnd = new Decimal(0);
  let citAmountVnd = new Decimal(0);
  let totalTaxVnd = new Decimal(0);
  let includedCount = 0;
  let excludedVoidedCount = 0;

  for (const row of options.visibleAssessments) {
    if (!voidedOnly && row.status === 'voided') {
      excludedVoidedCount += 1;
      continue;
    }
    const base = parseFctDecimal(row.baseVnd) ?? new Decimal(0);
    const vat = parseFctDecimal(row.vatAmountVnd) ?? new Decimal(0);
    const cit = parseFctDecimal(row.citAmountVnd) ?? new Decimal(0);
    const total = parseFctDecimal(row.totalTaxVnd) ?? vat.plus(cit);
    baseVnd = baseVnd.plus(base);
    vatAmountVnd = vatAmountVnd.plus(vat);
    citAmountVnd = citAmountVnd.plus(cit);
    totalTaxVnd = totalTaxVnd.plus(total);
    includedCount += 1;
  }

  return {
    filteredCount: options.visibleAssessments.length,
    totalCount: options.totalCount,
    includedCount,
    excludedVoidedCount,
    voidedOnly,
    baseVnd: canonicalDecimal(baseVnd),
    vatAmountVnd: canonicalDecimal(vatAmountVnd),
    citAmountVnd: canonicalDecimal(citAmountVnd),
    totalTaxVnd: canonicalDecimal(totalTaxVnd),
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode control/format/filler characters.
 */
export function neutralizeFctCsvFormula(raw: string): string {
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
 * Neutralizes formula payloads and quotes every text cell per RFC 4180.
 */
export function escapeFctCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeFctCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats a VND monetary decimal string via decimal.js without floating-point drift.
 * Preserves any sub-unit decimals if present so exported rows always tie out to subtotals.
 * Non-numeric or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatFctCsvMoneyCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const dec = parseFctDecimal(trimmed);
  if (!dec) {
    return escapeFctCsvCell(raw);
  }
  if (dec.isZero()) return '0';
  const formatted = dec.toFixed(dec.decimalPlaces());
  return SAFE_SIGNED_DECIMAL_RE.test(formatted) ? formatted : escapeFctCsvCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM (\uFEFF) RFC 4180 CRLF Form 01/NTNN Audit Workpaper CSV
 * with zero raw UUIDs and a decimal.js filtered summary row aligned to the 11-column grid.
 */
export function buildFctWorkpaperCsv(input: BuildFctWorkpaperCsvInput): string {
  const { labels, subtotals } = input;
  const headerCells = [
    labels.headers.contractor,
    labels.headers.invoice,
    labels.headers.invoiceDate,
    labels.headers.contractMode,
    labels.headers.category,
    labels.headers.rates,
    labels.headers.baseVnd,
    labels.headers.vatAmountVnd,
    labels.headers.citAmountVnd,
    labels.headers.totalTaxVnd,
    labels.headers.status,
  ];

  const lines: string[] = [headerCells.map(escapeFctCsvCell).join(',')];

  for (const row of input.assessments) {
    const contractor = row.partyName?.trim() || labels.unnamedContractor;
    const invoice = formatFctInvoiceRef(row);
    const rates = `${formatPercentRate(row.vatRate)} / ${formatPercentRate(row.citRate)}`;
    const cells = [
      escapeFctCsvCell(contractor),
      escapeFctCsvCell(invoice),
      escapeFctCsvCell(row.invoiceDate ?? ''),
      escapeFctCsvCell(row.contractMode.toUpperCase()),
      escapeFctCsvCell(labels.categoryLabel(row.serviceCategory)),
      escapeFctCsvCell(rates),
      formatFctCsvMoneyCell(row.baseVnd),
      formatFctCsvMoneyCell(row.vatAmountVnd),
      formatFctCsvMoneyCell(row.citAmountVnd),
      formatFctCsvMoneyCell(row.totalTaxVnd),
      escapeFctCsvCell(labels.statusLabel(row.status)),
    ];
    lines.push(cells.join(','));
  }

  // Filtered summary row aligned to the exact 11-column grid for clean Excel / Sheets tie-out.
  lines.push(
    [
      escapeFctCsvCell(labels.summaryRowLabel(subtotals)),
      '',
      '',
      '',
      '',
      '',
      formatFctCsvMoneyCell(subtotals.baseVnd),
      formatFctCsvMoneyCell(subtotals.vatAmountVnd),
      formatFctCsvMoneyCell(subtotals.citAmountVnd),
      formatFctCsvMoneyCell(subtotals.totalTaxVnd),
      '',
    ].join(','),
  );

  return `${FCT_WORKPAPER_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeFilenameSegment(raw: string | null | undefined, maxLength = 48): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  return withoutInvisible
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
}

export function sanitizeFctWorkpaperCsvFilename(
  rawFilename: string,
  fallbackBase = 'fct-01ntnn-workpaper',
): string {
  const withoutExt = rawFilename.replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const base = sanitizeFilenameSegment(withoutExt, 120) || fallbackBase;
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function fctWorkpaperCsvFilename(options: {
  readonly orgSlug?: string | undefined;
  readonly period?: string | undefined;
  readonly status?: FctStatusFilter | undefined;
  readonly filtered?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeFilenameSegment(options.orgSlug) : '';
  const periodSegment =
    options.period && SAFE_PERIOD_RE.test(options.period.trim())
      ? options.period.trim().toLowerCase()
      : '';
  const statusSegment = options.status && options.status !== 'all' ? options.status : '';
  const filteredSegment = options.filtered ? 'filtered' : '';
  const parts = [
    slugSegment,
    'fct-01ntnn-workpaper',
    periodSegment,
    statusSegment,
    filteredSegment,
  ].filter((part) => part.length > 0);
  return sanitizeFctWorkpaperCsvFilename(`${parts.join('-')}.csv`, 'fct-01ntnn-workpaper');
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
export function downloadFctWorkpaperCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeFctWorkpaperCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  let url: string | null = null;
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  let revokeScheduled = false;

  try {
    url = URL.createObjectURL(blob);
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
  } catch {
    return false;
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
    if (url !== null) {
      if (clicked) {
        try {
          if (typeof setTimeout === 'function') {
            const urlToRevoke = url;
            setTimeout(() => {
              revokeObjectUrlSafely(urlToRevoke);
            }, FCT_WORKPAPER_CSV_REVOKE_DELAY_MS);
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
}
