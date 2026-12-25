// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic VAT invoice register search (Vietnamese-diacritic-insensitive), All/Warnings/Corrections
// filtering, exact decimal.js (@ludy/l10n-vn) taxable & VAT subtotals, formula-injection neutralization,
// and UTF-8 BOM RFC 4180 CRLF Audit Workpaper CSV builders for Form 01/GTGT and Output/Input VAT registers.
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const VAT_WORKPAPER_CSV_UTF8_BOM = '\uFEFF';
export const VAT_WORKPAPER_CSV_REVOKE_DELAY_MS = 10_000;

export const VAT_INVOICE_FILTER_MODES = ['all', 'warnings', 'corrections'] as const;
export type VatInvoiceFilterMode = (typeof VAT_INVOICE_FILTER_MODES)[number];

export const VAT_REGISTER_KINDS = ['output', 'input', 'supplementary'] as const;
export type VatRegisterKind = (typeof VAT_REGISTER_KINDS)[number];

export interface VatWorkpaperInvoiceRate {
  readonly rate: string;
  readonly taxable: string;
  readonly vat: string;
}

export interface VatWorkpaperInvoiceCorrection {
  readonly kind: 'replacement' | 'adjustment';
  readonly series: string;
  readonly number: string;
  readonly basis: 'issue_date' | 'posting_date';
}

export interface VatWorkpaperInvoice {
  readonly id: string;
  readonly issueDate: string;
  readonly saleDate?: string | null | undefined;
  readonly postingDate?: string | undefined;
  readonly series: string;
  readonly number: string;
  readonly partyName: string;
  readonly partyTaxCode: string | null;
  readonly rates: readonly VatWorkpaperInvoiceRate[];
  readonly warnings: readonly string[];
  readonly correction?: VatWorkpaperInvoiceCorrection | null | undefined;
  readonly otherRate?: 'khac' | 'unreadable' | undefined;
}

export interface VatWorkpaperIndicator {
  readonly code: string;
  readonly label: string;
  readonly amount: string;
}

export interface VatWorkpaperRateBreakdown {
  readonly rate: string;
  readonly outputTaxable: string;
  readonly outputVat: string;
  readonly inputTaxable: string;
  readonly inputVat: string;
}

export interface VatWorkpaperLedgerTie {
  readonly input: { readonly working: string; readonly ledger: string; readonly difference: string };
  readonly output: { readonly working: string; readonly ledger: string; readonly difference: string };
}

export interface VatInvoiceFilterCounts {
  readonly all: number;
  readonly warnings: number;
  readonly corrections: number;
}

export interface VatInvoiceFilterState {
  readonly query?: string | undefined;
  readonly mode?: VatInvoiceFilterMode | undefined;
}

export interface VatInvoiceSubtotal {
  readonly totalCount: number;
  readonly matchingCount: number;
  readonly warningCount: number;
  readonly correctionCount: number;
  readonly taxable: string;
  readonly vat: string;
}

export interface VatIndicatorSummaryCsvLabels {
  readonly headers: Readonly<{
    orgSlug: string;
    entity: string;
    period: string;
    periodRange: string;
    section: string;
    code: string;
    description: string;
    amountVnd: string;
    notes: string;
  }>;
  readonly sections: Readonly<{
    summary: string;
    indicator: string;
    rate: string;
    ledgerTie: string;
  }>;
  readonly summaryRows: Readonly<{
    carriedIn: string;
    deductChoice: string;
    estimatedResult: string;
    filedStatus: string;
  }>;
  readonly rateLabel: (rate: string) => string;
  readonly rateBreakdownNote: (row: VatWorkpaperRateBreakdown) => string;
  readonly ledgerTieInputLabel: string;
  readonly ledgerTieOutputLabel: string;
  readonly ledgerTieNote: (line: { working: string; ledger: string; difference: string }) => string;
}

export interface BuildVatIndicatorSummaryCsvInput {
  readonly orgSlug: string;
  readonly entityName: string;
  readonly period: string;
  readonly periodFrom: string;
  readonly periodTo: string;
  readonly carriedIn: string;
  readonly carriedInNote?: string | undefined;
  readonly deduct25: string;
  readonly deduct25Note?: string | undefined;
  readonly resultCode: '40' | '43' | '';
  readonly resultAmount: string;
  readonly resultNote?: string | undefined;
  readonly filedNote: string;
  readonly indicators: readonly VatWorkpaperIndicator[];
  readonly indicatorGloss?: Readonly<Record<string, string>> | undefined;
  readonly rateRows?: readonly VatWorkpaperRateBreakdown[] | undefined;
  readonly ledgerTie?: VatWorkpaperLedgerTie | undefined;
  readonly labels: VatIndicatorSummaryCsvLabels;
}

export interface VatInvoiceRegisterCsvLabels {
  readonly headers: Readonly<{
    orgSlug: string;
    entity: string;
    period: string;
    register: string;
    issueDate: string;
    effectiveDate: string;
    series: string;
    number: string;
    partyName: string;
    partyTaxCode: string;
    rate: string;
    taxableVnd: string;
    vatVnd: string;
    warnings: string;
    correction: string;
  }>;
  readonly registerLabel: string;
  readonly filteredSubtotalLabel: string;
  readonly rateLabel: (rate: string) => string;
  readonly warningLabel: (warning: string) => string;
  readonly correctionLabel: (invoice: VatWorkpaperInvoice) => string;
  readonly filterSummaryNote: string;
}

export interface BuildVatInvoiceRegisterCsvInput {
  readonly orgSlug: string;
  readonly entityName: string;
  readonly period: string;
  readonly kind: VatRegisterKind;
  readonly invoices: readonly VatWorkpaperInvoice[];
  readonly subtotal: VatInvoiceSubtotal;
  readonly labels: VatInvoiceRegisterCsvLabels;
}

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus C0/C1 controls, lone surrogates, Unicode format/bidi chars,
// invisible fillers, and Unicode Tags before testing for spreadsheet formula triggers.
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const STRICT_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const MAX_DECIMAL_EXPONENT = 30;

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive substring search:
 * NFD decomposition, strip combining marks, map stroke-d (đ/Đ) to d, lowercase, collapse spaces.
 */
export function normalizeVatSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function parseFiniteDecimal(raw: string | null | undefined): DecimalValue | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !STRICT_SIGNED_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || Math.abs(dec.e) > MAX_DECIMAL_EXPONENT) return null;
    return dec;
  } catch {
    return null;
  }
}

function canonicalDecimalString(value: DecimalValue): string {
  if (!value.isFinite() || value.isZero()) return '0';
  const fixed = value.toFixed();
  const stripped = fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
  return NEGATIVE_ZERO_RE.test(stripped) || stripped === '' ? '0' : stripped;
}

/**
 * Counts invoices for All / Warnings / Corrections filter chips.
 */
export function countVatInvoiceFilters(
  invoices: readonly Pick<VatWorkpaperInvoice, 'warnings' | 'correction'>[],
): VatInvoiceFilterCounts {
  let warnings = 0;
  let corrections = 0;
  for (const invoice of invoices) {
    if (Array.isArray(invoice.warnings) && invoice.warnings.length > 0) {
      warnings += 1;
    }
    if (invoice.correction) {
      corrections += 1;
    }
  }
  return {
    all: invoices.length,
    warnings,
    corrections,
  };
}

/**
 * Pure Vietnamese-diacritic-insensitive multi-token search (invoice number, series, party name, MST)
 * combined with All / Warnings / Corrections mode filter. Never mutates the input array.
 */
export function filterVatInvoices<
  T extends Pick<
    VatWorkpaperInvoice,
    'series' | 'number' | 'partyName' | 'partyTaxCode' | 'warnings' | 'correction'
  >,
>(invoices: readonly T[], filters: VatInvoiceFilterState = {}): T[] {
  const mode = filters.mode ?? 'all';
  const normalizedQuery = normalizeVatSearchText(filters.query ?? '');
  const tokens = normalizedQuery ? normalizedQuery.split(' ') : [];

  return invoices.filter((invoice) => {
    if (mode === 'warnings' && (!Array.isArray(invoice.warnings) || invoice.warnings.length === 0)) {
      return false;
    }
    if (mode === 'corrections' && !invoice.correction) {
      return false;
    }
    if (tokens.length === 0) return true;

    const formattedNumber = invoice.series ? `${invoice.series}-${invoice.number}` : invoice.number;
    const taxCode = invoice.partyTaxCode ?? '';
    const compactTaxCode = taxCode ? taxCode.replace(/[\s-]+/g, '') : '';
    const haystack = normalizeVatSearchText(
      [formattedNumber, invoice.series, invoice.number, invoice.partyName, taxCode, compactTaxCode]
        .filter((part) => part.length > 0)
        .join(' '),
    );
    return tokens.every((token) => haystack.includes(token));
  });
}

/**
 * Computes exact decimal.js (@ludy/l10n-vn) taxable & VAT subtotals across matching invoices
 * with zero JS floating-point math.
 */
export function summarizeVatInvoices(
  matchingInvoices: readonly Pick<VatWorkpaperInvoice, 'rates' | 'warnings' | 'correction'>[],
  totalCount: number,
): VatInvoiceSubtotal {
  let taxable: DecimalValue = new Decimal(0);
  let vat: DecimalValue = new Decimal(0);
  let warningCount = 0;
  let correctionCount = 0;

  for (const invoice of matchingInvoices) {
    if (Array.isArray(invoice.warnings) && invoice.warnings.length > 0) {
      warningCount += 1;
    }
    if (invoice.correction) {
      correctionCount += 1;
    }
    for (const rate of invoice.rates) {
      const parsedTaxable = parseFiniteDecimal(rate.taxable);
      if (parsedTaxable !== null) {
        taxable = taxable.plus(parsedTaxable);
      }
      const parsedVat = parseFiniteDecimal(rate.vat);
      if (parsedVat !== null) {
        vat = vat.plus(parsedVat);
      }
    }
  }

  return {
    totalCount,
    matchingCount: matchingInvoices.length,
    warningCount,
    correctionCount,
    taxable: canonicalDecimalString(taxable),
    vat: canonicalDecimalString(vat),
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode control/format/filler characters.
 */
export function neutralizeVatCsvFormula(raw: string): string {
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
 * Neutralizes formula payloads and quotes every text cell per RFC 4180 so delimiters,
 * embedded quotes, or CRLF newlines cannot split or execute spreadsheet formulas.
 */
export function escapeVatCsvCell(raw: string | number | null | undefined): string {
  const text =
    raw === null || raw === undefined
      ? ''
      : typeof raw === 'number'
        ? Number.isFinite(raw)
          ? String(raw)
          : ''
        : raw;
  const safe = neutralizeVatCsvFormula(text);
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats an exact decimal.js VND monetary cell for CSV without truncating extra decimals.
 * Any non-decimal or masked formula payload falls back to formula-neutralized RFC 4180 escaping.
 */
export function formatVatCsvAmountCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';

  const unmasked = raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, '');
  if (!STRICT_SIGNED_DECIMAL_RE.test(trimmed) || !STRICT_SIGNED_DECIMAL_RE.test(unmasked)) {
    return escapeVatCsvCell(raw);
  }

  const parsed = parseFiniteDecimal(trimmed);
  if (parsed === null) return escapeVatCsvCell(raw);

  const canonical = canonicalDecimalString(parsed);
  return STRICT_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeVatCsvCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF Audit Workpaper CSV for Form 01/GTGT indicator summary.
 * Never emits raw Postgres UUIDs.
 */
export function buildVatIndicatorSummaryCsv(input: BuildVatIndicatorSummaryCsvInput): string {
  const { headers, sections, summaryRows } = input.labels;
  const periodRange = `${input.periodFrom} .. ${input.periodTo}`;

  const headerRow = [
    headers.orgSlug,
    headers.entity,
    headers.period,
    headers.periodRange,
    headers.section,
    headers.code,
    headers.description,
    headers.amountVnd,
    headers.notes,
  ]
    .map(escapeVatCsvCell)
    .join(',');

  const lines: string[] = [headerRow];
  const pushRow = (
    section: string,
    code: string,
    description: string,
    amountVnd: string | null,
    notes: string,
  ) => {
    lines.push(
      [
        escapeVatCsvCell(input.orgSlug),
        escapeVatCsvCell(input.entityName),
        escapeVatCsvCell(input.period),
        escapeVatCsvCell(periodRange),
        escapeVatCsvCell(section),
        escapeVatCsvCell(code),
        escapeVatCsvCell(description),
        amountVnd === null ? '' : formatVatCsvAmountCell(amountVnd),
        escapeVatCsvCell(notes),
      ].join(','),
    );
  };

  // 1. Return summary controls ([22], [25], working result, filing status)
  pushRow(sections.summary, '[22]', summaryRows.carriedIn, input.carriedIn, input.carriedInNote ?? '');
  pushRow(sections.summary, '[25]', summaryRows.deductChoice, input.deduct25, input.deduct25Note ?? '');
  pushRow(
    sections.summary,
    input.resultCode ? `[${input.resultCode}]` : '',
    summaryRows.estimatedResult,
    input.resultAmount,
    input.resultNote ?? '',
  );
  pushRow(sections.summary, '', summaryRows.filedStatus, null, input.filedNote);

  // 2. Form 01/GTGT indicators
  for (const indicator of input.indicators) {
    const gloss = input.indicatorGloss?.[indicator.code];
    const description = gloss ? `${indicator.label} (${gloss})` : indicator.label;
    pushRow(sections.indicator, `[${indicator.code}]`, description, indicator.amount, '');
  }

  // 3. Optional VAT rate totals breakdown
  if (input.rateRows && input.rateRows.length > 0) {
    for (const row of input.rateRows) {
      pushRow(
        sections.rate,
        row.rate,
        input.labels.rateLabel(row.rate),
        row.outputVat,
        input.labels.rateBreakdownNote(row),
      );
    }
  }

  // 4. Optional ledger tie-out rows
  if (input.ledgerTie) {
    pushRow(
      sections.ledgerTie,
      '133',
      input.labels.ledgerTieInputLabel,
      input.ledgerTie.input.difference,
      input.labels.ledgerTieNote(input.ledgerTie.input),
    );
    pushRow(
      sections.ledgerTie,
      '3331',
      input.labels.ledgerTieOutputLabel,
      input.ledgerTie.output.difference,
      input.labels.ledgerTieNote(input.ledgerTie.output),
    );
  }

  return `${VAT_WORKPAPER_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF Audit Workpaper CSV for Output or Input VAT invoice registers.
 * Emits one row per (invoice, VAT rate) line plus an exact decimal.js filtered subtotal row.
 * Never emits raw Postgres UUIDs (invoice.id / legalEntityId).
 */
export function buildVatInvoiceRegisterCsv(input: BuildVatInvoiceRegisterCsvInput): string {
  const { headers } = input.labels;
  const headerRow = [
    headers.orgSlug,
    headers.entity,
    headers.period,
    headers.register,
    headers.issueDate,
    headers.effectiveDate,
    headers.series,
    headers.number,
    headers.partyName,
    headers.partyTaxCode,
    headers.rate,
    headers.taxableVnd,
    headers.vatVnd,
    headers.warnings,
    headers.correction,
  ]
    .map(escapeVatCsvCell)
    .join(',');

  const lines: string[] = [headerRow];

  for (const invoice of input.invoices) {
    const effectiveDate =
      input.kind === 'input'
        ? (invoice.postingDate ?? invoice.issueDate)
        : (invoice.saleDate ?? invoice.issueDate);
    const warningsText = invoice.warnings.map((w) => input.labels.warningLabel(w)).join('; ');
    const correctionText = invoice.correction ? input.labels.correctionLabel(invoice) : '';
    const rates =
      invoice.rates.length > 0
        ? invoice.rates
        : [{ rate: 'other', taxable: '0', vat: '0' }];

    for (const rate of rates) {
      lines.push(
        [
          escapeVatCsvCell(input.orgSlug),
          escapeVatCsvCell(input.entityName),
          escapeVatCsvCell(input.period),
          escapeVatCsvCell(input.labels.registerLabel),
          escapeVatCsvCell(invoice.issueDate),
          escapeVatCsvCell(effectiveDate),
          escapeVatCsvCell(invoice.series),
          escapeVatCsvCell(invoice.number),
          escapeVatCsvCell(invoice.partyName),
          escapeVatCsvCell(invoice.partyTaxCode ?? ''),
          escapeVatCsvCell(input.labels.rateLabel(rate.rate)),
          formatVatCsvAmountCell(rate.taxable),
          formatVatCsvAmountCell(rate.vat),
          escapeVatCsvCell(warningsText),
          escapeVatCsvCell(correctionText),
        ].join(','),
      );
    }
  }

  // Exact decimal.js filtered subtotal row
  lines.push(
    [
      escapeVatCsvCell(input.orgSlug),
      escapeVatCsvCell(input.entityName),
      escapeVatCsvCell(input.period),
      escapeVatCsvCell(input.labels.filteredSubtotalLabel),
      escapeVatCsvCell(''),
      escapeVatCsvCell(''),
      escapeVatCsvCell(''),
      escapeVatCsvCell(`${input.subtotal.matchingCount}/${input.subtotal.totalCount}`),
      escapeVatCsvCell(input.labels.registerLabel),
      escapeVatCsvCell(''),
      escapeVatCsvCell(''),
      formatVatCsvAmountCell(input.subtotal.taxable),
      formatVatCsvAmountCell(input.subtotal.vat),
      escapeVatCsvCell(input.labels.filterSummaryNote),
      escapeVatCsvCell(''),
    ].join(','),
  );

  return `${VAT_WORKPAPER_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function sanitizeVatFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = normalizeVatSearchText(withoutInvisible)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeVatCsvFilename(
  rawFilename: string,
  fallbackBase = 'vat-workpaper',
): string {
  const stripped = rawFilename.trim().replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const base = sanitizeVatFilenameSegment(stripped, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function vatIndicatorSummaryCsvFilename(options: {
  readonly orgSlug?: string | undefined;
  readonly entityName?: string | undefined;
  readonly period: string;
}): string {
  const slugSegment = options.orgSlug ? sanitizeVatFilenameSegment(options.orgSlug, '', 32) : '';
  const entitySegment = options.entityName ? sanitizeVatFilenameSegment(options.entityName, '', 32) : '';
  const periodSegment = sanitizeVatFilenameSegment(options.period, 'period', 16);
  const parts = [slugSegment, entitySegment, '01gtgt', periodSegment, 'summary'].filter(
    (part) => part.length > 0,
  );
  return sanitizeVatCsvFilename(`${parts.join('-')}.csv`, 'vat-01gtgt-summary');
}

export function vatInvoiceRegisterCsvFilename(options: {
  readonly orgSlug?: string | undefined;
  readonly entityName?: string | undefined;
  readonly period: string;
  readonly kind: VatRegisterKind;
}): string {
  const slugSegment = options.orgSlug ? sanitizeVatFilenameSegment(options.orgSlug, '', 32) : '';
  const entitySegment = options.entityName ? sanitizeVatFilenameSegment(options.entityName, '', 32) : '';
  const periodSegment = sanitizeVatFilenameSegment(options.period, 'period', 16);
  const kindSegment = sanitizeVatFilenameSegment(options.kind, 'register', 16);
  const parts = [slugSegment, entitySegment, 'vat', kindSegment, periodSegment, 'workpaper'].filter(
    (part) => part.length > 0,
  );
  return sanitizeVatCsvFilename(`${parts.join('-')}.csv`, 'vat-register-workpaper');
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
 * Triggers a browser CSV download with a sanitized filename and deferred URL.revokeObjectURL cleanup.
 * Returns true if the download anchor click succeeded, or false if unavailable/failed.
 */
export function downloadVatWorkpaperCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeVatCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  let url: string;
  try {
    url = URL.createObjectURL(blob);
  } catch {
    return false;
  }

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
      // Best-effort DOM cleanup.
    }
    if (clicked) {
      try {
        if (typeof setTimeout === 'function') {
          setTimeout(() => {
            revokeObjectUrlSafely(url);
          }, VAT_WORKPAPER_CSV_REVOKE_DELAY_MS);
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
