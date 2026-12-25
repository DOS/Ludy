// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Opening Balance Import (#12877):
// - Global-safe local calendar ISO date parity (local date for Global orgs, vietnamToday() for VN orgs)
// - Vietnamese-diacritic-insensitive multi-token live search across account, party, and invoice fields
// - All / Errors / Valid status filter + counts
// - Exact decimal.js (@ludy/l10n-vn) Debit, Credit, and Out-of-Balance totals using CURRENCY_MINOR_UNITS
// - Formula-injection-neutralized UTF-8 BOM RFC 4180 CRLF CSV builders for full pre-posting and filtered/errors-only workpapers
// - Sanitized filename and deferred-revoke browser Blob download helper
import {
  CURRENCY_MINOR_UNITS,
  isCalendarDate,
  vietnamToday,
  type OpeningBalancePreview,
  type OpeningEntryError,
  type OpeningRowError,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const OPENING_BALANCE_CSV_UTF8_BOM = '\uFEFF';
export const OPENING_BALANCE_CSV_REVOKE_DELAY_MS = 10_000;
export const MAX_OPENING_BALANCE_SEARCH_LENGTH = 100;

export const OPENING_BALANCE_ROW_FILTERS = ['all', 'errors', 'valid'] as const;
export type OpeningBalanceRowFilter = (typeof OPENING_BALANCE_ROW_FILTERS)[number];

export type OpeningBalancePreviewRow = OpeningBalancePreview['rows'][number];
export type OpeningBalanceCsvScope = 'all' | 'filtered' | 'errors';

export interface OpeningBalanceFilterState {
  status?: OpeningBalanceRowFilter | undefined;
  query?: string | undefined;
}

export interface OpeningBalanceRowCounts {
  all: number;
  errors: number;
  valid: number;
  skipped: number;
}

export interface OpeningBalanceTotalsSummary {
  currency: string;
  minorUnits: number;
  totalDebit: string;
  totalCredit: string;
  difference: string;
  absDifference: string;
  isBalanced: boolean;
  totalRows: number;
  validRows: number;
  errorRows: number;
  skippedRows: number;
}

export interface OpeningBalanceCsvLabels {
  headers: {
    rowNo: string;
    accountCode: string;
    accountName: string;
    debit: string;
    credit: string;
    currency: string;
    partyTaxCode: string;
    partyName: string;
    invoiceNumber: string;
    issueDate: string;
    dueDate: string;
    status: string;
    errors: string;
  };
  statusValid: string;
  statusError: string;
  totalsRowLabel: string;
  totalsAsOf: string;
  balancedLabel: string;
  outOfBalanceLabel: string;
  formatRowError: (code: OpeningRowError) => string;
  formatEntryError?: ((code: OpeningEntryError) => string) | undefined;
}

export interface BuildOpeningBalanceCsvInput {
  rows: readonly OpeningBalancePreviewRow[];
  asOf: string;
  currency: string;
  isGlobal?: boolean | undefined;
  entryErrors?: readonly OpeningEntryError[] | undefined;
  labels: OpeningBalanceCsvLabels;
}

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Leading ASCII whitespace, C0/C1 controls, and invisible Unicode format/filler characters that spreadsheets
// may strip before evaluating a formula trigger (=, +, -, @, \t, \r, \n).
const LEADING_FORMULA_MASK_RE =
  /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
// Strict canonical signed base-10 decimal string (optional '-', no leading '+', no scientific notation or operators).
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const UNSIGNED_OR_NEGATIVE_DECIMAL_RE = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Formats the caller's local calendar date as YYYY-MM-DD for Global org date parity.
 */
export function localCalendarTodayIso(now: Date = new Date()): string {
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Returns the calendar day immediately following a validated YYYY-MM-DD date string.
 */
export function dayAfterIso(date: string): string {
  const parts = date.split('-').map(Number);
  const y = parts[0] ?? 2000;
  const m = parts[1] ?? 1;
  const d = parts[2] ?? 1;
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/**
 * Resolves the effective chart/regime query date for Opening Balance Import:
 * - When a valid asOf date is selected: dayAfterIso(asOf) (identical for VN and Global)
 * - When no asOf date is selected: localCalendarTodayIso(now) for Global orgs, vietnamToday(now) for VN orgs
 */
export function resolveOpeningBalanceAccountsDate(
  asOf: string,
  isGlobalOrg: boolean,
  now: Date = new Date(),
): string {
  if (isCalendarDate(asOf)) return dayAfterIso(asOf);
  return isGlobalOrg ? localCalendarTodayIso(now) : vietnamToday(now);
}

function normalizeCurrencyCode(raw: string | null | undefined, isGlobal?: boolean): string {
  const trimmed = (raw ?? '').trim().toUpperCase();
  if (ISO_CURRENCY_RE.test(trimmed)) return trimmed;
  return isGlobal ? 'USD' : 'VND';
}

/**
 * Returns ISO 4217 minor units from CURRENCY_MINOR_UNITS (0 for VND/JPY/KRW, 2 for USD/EUR/GBP, 3 for KWD/BHD).
 */
export function openingBalanceCurrencyMinorUnits(
  currency: string | null | undefined,
  isGlobal?: boolean,
): number {
  const code = (currency ?? '').trim().toUpperCase();
  if (code.length > 0 && Object.hasOwn(CURRENCY_MINOR_UNITS, code)) {
    return CURRENCY_MINOR_UNITS[code] ?? (isGlobal ? 2 : 0);
  }
  return isGlobal ? 2 : 0;
}

function foldSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive live search:
 * NFD decomposition, combining mark removal, đ/Đ -> d, lowercasing, and whitespace collapse.
 */
export function normalizeOpeningBalanceSearchText(
  raw: string | null | undefined,
  maxLength: number = MAX_OPENING_BALANCE_SEARCH_LENGTH,
): string {
  const safeMax = Number.isInteger(maxLength) && maxLength > 0 ? maxLength : MAX_OPENING_BALANCE_SEARCH_LENGTH;
  return foldSearchText((raw ?? '').slice(0, safeMax * 2)).slice(0, safeMax);
}

/**
 * Returns true when a decimal string represents a non-zero opening balance cell (treats '0', '0.00', '-0.000' as zero).
 */
export function isNonZeroOpeningAmount(raw: string | null | undefined): boolean {
  if (raw === null || raw === undefined) return false;
  const trimmed = raw.trim();
  return trimmed.length > 0 && !/^-?0+(?:\.0+)?$/.test(trimmed);
}

/**
 * Counts non-skipped rows by status (all, errors, valid) alongside skipped row count.
 */
export function countOpeningBalanceRows(
  rows: readonly Pick<OpeningBalancePreviewRow, 'skipped' | 'errors'>[],
): OpeningBalanceRowCounts {
  let errors = 0;
  let valid = 0;
  let skipped = 0;

  for (const row of rows) {
    if (row.skipped) {
      skipped += 1;
      continue;
    }
    if (row.errors.length > 0) {
      errors += 1;
    } else {
      valid += 1;
    }
  }

  return {
    all: valid + errors,
    errors,
    valid,
    skipped,
  };
}

/**
 * Filters non-skipped opening balance preview rows by status (all/errors/valid) and
 * multi-token Vietnamese-diacritic-insensitive live search across account code/name,
 * party tax code/name, and invoice number.
 */
export function filterOpeningBalanceRows<
  T extends Pick<
    OpeningBalancePreviewRow,
    'accountCode' | 'accountName' | 'partyTaxCode' | 'partyName' | 'invoiceNumber' | 'skipped' | 'errors'
  >,
>(rows: readonly T[], filters: OpeningBalanceFilterState = {}): T[] {
  const status = filters.status ?? 'all';
  const normalizedQuery = normalizeOpeningBalanceSearchText(filters.query);
  const tokens = normalizedQuery ? normalizedQuery.split(' ') : [];

  return rows.filter((row) => {
    if (row.skipped) return false;
    const hasError = row.errors.length > 0;
    if (status === 'errors' && !hasError) return false;
    if (status === 'valid' && hasError) return false;

    if (tokens.length === 0) return true;

    const haystack = foldSearchText(
      [
        row.accountCode,
        row.accountName,
        row.partyTaxCode,
        row.partyName,
        row.invoiceNumber,
      ]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join(' '),
    );

    return tokens.every((token) => haystack.includes(token));
  });
}

function parseStrictDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !UNSIGNED_OR_NEGATIVE_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function formatOpeningBalanceDecimal(dec: DecimalValue, minorUnits: number): string {
  const safeUnits = Number.isInteger(minorUnits) && minorUnits >= 0 ? minorUnits : 0;
  if (dec.isZero()) {
    return safeUnits > 0 ? new Decimal(0).toFixed(safeUnits) : '0';
  }
  const dp = dec.decimalPlaces();
  const formatted = dp > safeUnits ? dec.toFixed() : dec.toFixed(safeUnits);
  if (NEGATIVE_ZERO_RE.test(formatted)) {
    return safeUnits > 0 ? new Decimal(0).toFixed(safeUnits) : '0';
  }
  return formatted;
}

/**
 * Computes exact decimal.js Total Debit, Total Credit, Out-of-Balance Difference, and Valid vs Error
 * row counts across non-skipped rows using CURRENCY_MINOR_UNITS (zero JS float math).
 */
export function summarizeOpeningBalanceRows(
  rows: readonly Pick<OpeningBalancePreviewRow, 'debit' | 'credit' | 'skipped' | 'errors'>[],
  currency: string | null | undefined,
  options?: { isGlobal?: boolean | undefined },
): OpeningBalanceTotalsSummary {
  const normalizedCurrency = normalizeCurrencyCode(currency, options?.isGlobal);
  const minorUnits = openingBalanceCurrencyMinorUnits(normalizedCurrency, options?.isGlobal);

  let debitTotal = new Decimal(0);
  let creditTotal = new Decimal(0);
  let validRows = 0;
  let errorRows = 0;
  let skippedRows = 0;

  for (const row of rows) {
    if (row.skipped) {
      skippedRows += 1;
      continue;
    }
    if (row.errors.length > 0) {
      errorRows += 1;
    } else {
      validRows += 1;
    }
    const debitDec = parseStrictDecimal(row.debit);
    if (debitDec !== null) debitTotal = debitTotal.plus(debitDec);
    const creditDec = parseStrictDecimal(row.credit);
    if (creditDec !== null) creditTotal = creditTotal.plus(creditDec);
  }

  const diff = debitTotal.minus(creditTotal);
  const absDiff = diff.abs();

  return {
    currency: normalizedCurrency,
    minorUnits,
    totalDebit: formatOpeningBalanceDecimal(debitTotal, minorUnits),
    totalCredit: formatOpeningBalanceDecimal(creditTotal, minorUnits),
    difference: formatOpeningBalanceDecimal(diff, minorUnits),
    absDifference: formatOpeningBalanceDecimal(absDiff, minorUnits),
    isBalanced: diff.isZero(),
    totalRows: validRows + errorRows,
    validRows,
    errorRows,
    skippedRows,
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both raw at index 0
 * and when masked behind leading whitespace, control characters, or invisible Unicode format chars.
 */
export function neutralizeOpeningBalanceCsvText(raw: string): string {
  if (raw.length === 0) return '';
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_FORMULA_MASK_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Neutralizes formula payloads and quotes every text cell per RFC 4180 so delimiters, quotes,
 * or embedded newlines never split or hijack spreadsheet cells.
 */
export function escapeOpeningBalanceCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeOpeningBalanceCsvText(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats a canonical decimal string cell for CSV without JS float conversion, preserving precision
 * per CURRENCY_MINOR_UNITS while neutralizing any formula-like or malformed payload.
 */
export function formatOpeningBalanceCsvDecimalCell(
  raw: string | null | undefined,
  minorUnits: number,
): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';

  const unmasked = raw.replace(LEADING_FORMULA_MASK_RE, '');
  const looksNumeric = CANONICAL_DECIMAL_RE.test(trimmed) || UNSIGNED_OR_NEGATIVE_DECIMAL_RE.test(trimmed);
  if (
    !looksNumeric ||
    (FORMULA_INJECTION_PREFIX_RE.test(raw) && !raw.startsWith('-')) ||
    (FORMULA_INJECTION_PREFIX_RE.test(unmasked) && !unmasked.startsWith('-')) ||
    (raw !== trimmed && FORMULA_INJECTION_PREFIX_RE.test(raw))
  ) {
    return escapeOpeningBalanceCsvCell(raw);
  }

  const dec = parseStrictDecimal(trimmed);
  if (dec === null || Math.abs(dec.e) > 30) {
    return escapeOpeningBalanceCsvCell(raw);
  }
  const formatted = formatOpeningBalanceDecimal(dec, minorUnits);
  return CANONICAL_DECIMAL_RE.test(formatted) ? formatted : escapeOpeningBalanceCsvCell(raw);
}

function formatPositiveRowNoCell(rowNo: number): string {
  return Number.isInteger(rowNo) && rowNo > 0 ? String(rowNo) : '';
}

/**
 * Builds a raw UTF-8 BOM (\uFEFF) RFC 4180 CRLF CSV workpaper for either the full pre-posting
 * opening trial balance or a filtered / errors-only fix list. Contains zero raw UUIDs.
 */
export function buildOpeningBalanceCsv(input: BuildOpeningBalanceCsvInput): string {
  const summary = summarizeOpeningBalanceRows(input.rows, input.currency, { isGlobal: input.isGlobal });
  const h = input.labels.headers;
  const headerCells = [
    h.rowNo,
    h.accountCode,
    h.accountName,
    h.debit,
    h.credit,
    h.currency,
    h.partyTaxCode,
    h.partyName,
    h.invoiceNumber,
    h.issueDate,
    h.dueDate,
    h.status,
    h.errors,
  ];

  const lines: string[] = [headerCells.map(escapeOpeningBalanceCsvCell).join(',')];

  for (const row of input.rows) {
    if (row.skipped) continue;
    const hasError = row.errors.length > 0;
    const errorText = hasError
      ? row.errors.map((code) => input.labels.formatRowError(code)).join('; ')
      : '';
    lines.push(
      [
        formatPositiveRowNoCell(row.rowNo),
        escapeOpeningBalanceCsvCell(row.accountCode),
        escapeOpeningBalanceCsvCell(row.accountName),
        formatOpeningBalanceCsvDecimalCell(row.debit, summary.minorUnits),
        formatOpeningBalanceCsvDecimalCell(row.credit, summary.minorUnits),
        escapeOpeningBalanceCsvCell(summary.currency),
        escapeOpeningBalanceCsvCell(row.partyTaxCode),
        escapeOpeningBalanceCsvCell(row.partyName),
        escapeOpeningBalanceCsvCell(row.invoiceNumber),
        escapeOpeningBalanceCsvCell(row.issueDate),
        escapeOpeningBalanceCsvCell(row.dueDate),
        escapeOpeningBalanceCsvCell(hasError ? input.labels.statusError : input.labels.statusValid),
        escapeOpeningBalanceCsvCell(errorText),
      ].join(','),
    );
  }

  const entryNotes: string[] = [];
  if (!summary.isBalanced) {
    entryNotes.push(`${input.labels.outOfBalanceLabel}: ${summary.difference} ${summary.currency}`);
  }
  if (input.entryErrors && input.entryErrors.length > 0 && input.labels.formatEntryError) {
    for (const code of input.entryErrors) {
      entryNotes.push(input.labels.formatEntryError(code));
    }
  }

  lines.push(
    [
      '',
      escapeOpeningBalanceCsvCell(input.labels.totalsRowLabel),
      escapeOpeningBalanceCsvCell(input.labels.totalsAsOf),
      formatOpeningBalanceCsvDecimalCell(summary.totalDebit, summary.minorUnits),
      formatOpeningBalanceCsvDecimalCell(summary.totalCredit, summary.minorUnits),
      escapeOpeningBalanceCsvCell(summary.currency),
      '',
      '',
      '',
      '',
      '',
      escapeOpeningBalanceCsvCell(
        summary.isBalanced ? input.labels.balancedLabel : input.labels.outOfBalanceLabel,
      ),
      escapeOpeningBalanceCsvCell(entryNotes.join('; ')),
    ].join(','),
  );

  return `${OPENING_BALANCE_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function sanitizeOpeningBalanceFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = normalizeOpeningBalanceSearchText(withoutInvisible, maxLength)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeOpeningBalanceCsvFilename(
  rawFilename: string,
  fallbackBase = 'opening-balance-workpaper',
): string {
  const withoutExt = rawFilename.trim().replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const base = sanitizeOpeningBalanceFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function openingBalanceCsvFilename(options: {
  orgSlug?: string | undefined;
  asOf?: string | undefined;
  scope: OpeningBalanceCsvScope;
  fallbackDateIso?: string | undefined;
}): string {
  const slugSegment = options.orgSlug
    ? sanitizeOpeningBalanceFilenameSegment(options.orgSlug, '')
    : '';
  const scopeSegment =
    options.scope === 'errors'
      ? 'opening-balance-errors'
      : options.scope === 'filtered'
        ? 'opening-balance-filtered'
        : 'opening-balance-workpaper';
  const dateSegment =
    options.asOf && SAFE_DATE_RE.test(options.asOf)
      ? options.asOf
      : options.fallbackDateIso && SAFE_DATE_RE.test(options.fallbackDateIso)
        ? options.fallbackDateIso
        : 'export';

  const parts = [slugSegment, scopeSegment, dateSegment].filter((part) => part.length > 0);
  return sanitizeOpeningBalanceCsvFilename(`${parts.join('-')}.csv`);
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
export function downloadOpeningBalanceCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeOpeningBalanceCsvFilename(filename);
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
          }, OPENING_BALANCE_CSV_REVOKE_DELAY_MS);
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
