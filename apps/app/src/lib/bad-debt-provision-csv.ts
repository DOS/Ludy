// SPDX-License-Identifier: AGPL-3.0-only
// Pure aging-band risk summary, fiscal-year-end default reporting date resolution,
// and formula-safe UTF-8 BOM RFC 4180 CRLF Auditor Workpaper CSV export for the
// Bad-Debt Provision / Credit-Loss worksheet (#12788).
// All monetary and percentage arithmetic runs exclusively through decimal.js and CURRENCY_MINOR_UNITS.
import {
  ACCOUNTING_STANDARD_META,
  CURRENCY_MINOR_UNITS,
  RECEIVABLE_REVIEW_BANDS,
  isInternationalRegime,
  type AccountingRegime,
  type BadDebtAccounts,
  type BadDebtProvision,
  type ReceivableReviewBand,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { resolveBadDebtAccounts } from './bad-debt-provision-voucher.ts';
import { defaultFxDate } from './fx-revaluation.ts';
import { effectiveFiscalYearEndMonth, type VisibleEntity } from './legal-entity-choice.ts';
import { sanitizeDownloadFilename } from './save-file.ts';

export const BAD_DEBT_CSV_UTF8_BOM = '\uFEFF';
export const BAD_DEBT_CSV_REVOKE_DELAY_MS = 1000;

const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus invisible Unicode format/control/filler characters
// before testing for spreadsheet formula triggers (=, +, -, @, \t, \r, \n).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;

export interface BadDebtAgingBandSummary {
  band: ReceivableReviewBand;
  rowCount: number;
  overrideCount: number;
  overdueExposure: string;
  provisionAmount: string;
  exposureSharePercent: string;
  effectiveRatePercent: string;
}

export interface BadDebtRiskSummary {
  bookCurrency: string;
  bookMinorUnits: number;
  invoiceCount: number;
  totalOverdueExposure: string;
  rowsProvisionTotal: string;
  requiredProvision: string;
  existingAllowance: string;
  netAdjustment: string;
  adjustmentKind: BadDebtProvision['kind'];
  weightedReservePercent: string;
  overrideCount: number;
  undatedReceivables: string;
  bands: readonly BadDebtAgingBandSummary[];
}

export interface BadDebtProvisionCsvLabels {
  worksheetBadge?: string | undefined;
  provisionalNotice?: string | undefined;
  truncatedNotice?: string | undefined;
  expiredNotice?: string | undefined;
  sections: {
    summary: string;
    reconciliation: string;
    invoiceDetails: string;
  };
  summaryHeaders: {
    asOf: string;
    bookCurrency: string;
    agingBand: string;
    invoiceCount: string;
    overrideCount: string;
    overdueExposure: string;
    exposureSharePercent: string;
    effectiveRatePercent: string;
    provisionAmount: string;
  };
  reconciliationHeaders: {
    metric: string;
    account: string;
    bookCurrency: string;
    amount: string;
    note: string;
  };
  reconciliationMetrics: {
    totalOverdueExposure: string;
    weightedReservePercent: string;
    requiredProvision: string;
    existingAllowance: string;
    netAdjustment: string;
    undatedReceivables: string;
  };
  detailHeaders: {
    asOf: string;
    regime: string;
    ruleSource: string;
    customer: string;
    invoice: string;
    dueDate: string;
    daysOverdue: string;
    monthsOverdue: string;
    agingBand: string;
    bookCurrency: string;
    amountDue: string;
    statutoryRatePercent: string;
    appliedRatePercent: string;
    manualOverride: string;
    provisionAmount: string;
    expenseAccount: string;
    allowanceAccount: string;
  };
  totalRowLabel: string;
  noTableRateLabel: string;
  bandLabel: (band: ReceivableReviewBand) => string;
  regimeLabel: (regime: AccountingRegime | undefined) => string;
  kindLabel: (kind: BadDebtProvision['kind']) => string;
  booleanLabel: (flag: boolean) => string;
}

/**
 * Returns ISO 4217 minor units for a currency code using CURRENCY_MINOR_UNITS
 * (defaults to 0 for empty/VND, 2 for unlisted codes).
 */
export function badDebtCurrencyMinorUnits(currency?: string | null): number {
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (!code) return 0;
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 2;
}

/**
 * Validates an integer fiscal-year-end month in 1..12, or returns null.
 */
export function sanitizeBadDebtFiscalYearEndMonth(month: number | null | undefined): number | null {
  if (typeof month !== 'number' || !Number.isInteger(month) || month < 1 || month > 12) {
    return null;
  }
  return month;
}

/**
 * Resolves the effective fiscal-year-end month for the Bad-Debt Provision worksheet.
 * Fails closed to 12 (calendar year) whenever the active org slug does not match the route slug,
 * and enforces calendar month 12 for household entities via effectiveFiscalYearEndMonth.
 */
export function resolveBadDebtFiscalYearEndMonth(options: {
  orgMatchesSlug: boolean;
  explicit?: number | null | undefined;
  booksEffectiveMonth?: number | null | undefined;
  taxProfileMonth?: number | null | undefined;
  regime?: AccountingRegime | null | undefined;
  entities?: readonly VisibleEntity[] | undefined;
  legalEntityId?: string | null | undefined;
}): number {
  if (!options.orgMatchesSlug) return 12;
  const candidate =
    sanitizeBadDebtFiscalYearEndMonth(options.explicit) ??
    sanitizeBadDebtFiscalYearEndMonth(options.booksEffectiveMonth) ??
    sanitizeBadDebtFiscalYearEndMonth(options.taxProfileMonth) ??
    (options.regime && isInternationalRegime(options.regime)
      ? ACCOUNTING_STANDARD_META[options.regime].defaultFiscalYearEndMonth
      : 12);
  return effectiveFiscalYearEndMonth(options.entities, options.legalEntityId, candidate);
}

/**
 * Computes the default reporting date for the resolved fiscal year-end month,
 * handling 30/31-day month ends (e.g., Mar 31 UK, Jun 30 AU, Dec 31 calendar)
 * and February leap years (Feb 29 vs Feb 28).
 */
export function resolveBadDebtDefaultDate(today: Date, fiscalYearEndMonth?: number | null): string {
  const safeMonth = sanitizeBadDebtFiscalYearEndMonth(fiscalYearEndMonth) ?? 12;
  return defaultFxDate(today, safeMonth);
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

function canonicalDecimal(dec: DecimalValue): string {
  if (dec.isZero()) return '0';
  const fixed = dec.toFixed();
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

interface BandAccumulator {
  rowCount: number;
  overrideCount: number;
  overdueExposure: DecimalValue;
  provisionAmount: DecimalValue;
}

/**
 * Computes deterministic decimal.js aging-band risk metrics from the loaded bad-debt provision payload
 * with zero new backend RPCs and zero JS floating-point arithmetic.
 */
export function computeBadDebtRiskSummary(
  data: BadDebtProvision,
  bookCurrency?: string | null,
): BadDebtRiskSummary {
  const normalizedBook =
    typeof bookCurrency === 'string' && bookCurrency.trim() !== ''
      ? bookCurrency.trim().toUpperCase()
      : typeof data.bookCurrency === 'string' && data.bookCurrency.trim() !== ''
        ? data.bookCurrency.trim().toUpperCase()
        : 'VND';
  const bookMinorUnits = badDebtCurrencyMinorUnits(normalizedBook);

  let totalOverdueExposure = new Decimal(0);
  let rowsProvisionTotal = new Decimal(0);
  let rowOverrideCount = 0;
  const byBand = new Map<ReceivableReviewBand, BandAccumulator>();

  for (const row of data.rows) {
    const amountDue = parseFiniteDecimal(row.amountDue) ?? new Decimal(0);
    const provision = parseFiniteDecimal(row.provision) ?? new Decimal(0);
    totalOverdueExposure = totalOverdueExposure.plus(amountDue);
    rowsProvisionTotal = rowsProvisionTotal.plus(provision);
    if (row.overridden) rowOverrideCount += 1;

    let acc = byBand.get(row.band);
    if (!acc) {
      acc = {
        rowCount: 0,
        overrideCount: 0,
        overdueExposure: new Decimal(0),
        provisionAmount: new Decimal(0),
      };
      byBand.set(row.band, acc);
    }
    acc.rowCount += 1;
    if (row.overridden) acc.overrideCount += 1;
    acc.overdueExposure = acc.overdueExposure.plus(amountDue);
    acc.provisionAmount = acc.provisionAmount.plus(provision);
  }

  const requiredProvision = parseFiniteDecimal(data.required) ?? rowsProvisionTotal;
  const existingAllowance = parseFiniteDecimal(data.existing) ?? new Decimal(0);
  const netAdjustment = parseFiniteDecimal(data.difference) ?? requiredProvision.minus(existingAllowance);
  const undatedReceivables = parseFiniteDecimal(data.undated) ?? new Decimal(0);

  const weightedReservePercent = totalOverdueExposure.greaterThan(0)
    ? canonicalDecimal(
        rowsProvisionTotal.times(100).dividedBy(totalOverdueExposure).toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
      )
    : '0';

  const reportedOverrides = Number.isInteger(data.overrideCount) && data.overrideCount >= 0 ? data.overrideCount : 0;
  const overrideCount = Math.max(rowOverrideCount, reportedOverrides);

  const bands: BadDebtAgingBandSummary[] = [];
  for (const band of RECEIVABLE_REVIEW_BANDS) {
    const acc = byBand.get(band);
    if (!acc || acc.rowCount === 0) continue;
    const exposureSharePercent = totalOverdueExposure.greaterThan(0)
      ? canonicalDecimal(
          acc.overdueExposure.times(100).dividedBy(totalOverdueExposure).toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
        )
      : '0';
    const effectiveRatePercent = acc.overdueExposure.greaterThan(0)
      ? canonicalDecimal(
          acc.provisionAmount.times(100).dividedBy(acc.overdueExposure).toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
        )
      : '0';
    bands.push({
      band,
      rowCount: acc.rowCount,
      overrideCount: acc.overrideCount,
      overdueExposure: canonicalDecimal(acc.overdueExposure),
      provisionAmount: canonicalDecimal(acc.provisionAmount),
      exposureSharePercent,
      effectiveRatePercent,
    });
  }

  return {
    bookCurrency: normalizedBook,
    bookMinorUnits,
    invoiceCount: data.rows.length,
    totalOverdueExposure: canonicalDecimal(totalOverdueExposure),
    rowsProvisionTotal: canonicalDecimal(rowsProvisionTotal),
    requiredProvision: canonicalDecimal(requiredProvision),
    existingAllowance: canonicalDecimal(existingAllowance),
    netAdjustment: canonicalDecimal(netAdjustment),
    adjustmentKind: data.kind,
    weightedReservePercent,
    overrideCount,
    undatedReceivables: canonicalDecimal(undatedReceivables),
    bands,
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode format/control/zero-width/filler characters.
 */
export function neutralizeBadDebtCsvFormula(raw: string): string {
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
export function escapeBadDebtCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeBadDebtCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats a validated decimal value (such as a percentage rate) for CSV without JS float math.
 * Non-numeric or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatBadDebtDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const dec = parseFiniteDecimal(trimmed);
  if (!dec) {
    return escapeBadDebtCsvCell(raw);
  }
  const canonical = canonicalDecimal(dec);
  return SAFE_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeBadDebtCsvCell(raw);
}

/**
 * Formats a monetary decimal value to the organization's ISO 4217 minor units via decimal.js.
 * Non-numeric or formula-like values fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatBadDebtMoneyCell(raw: string | null | undefined, minorUnits: number): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const dec = parseFiniteDecimal(trimmed);
  if (!dec) {
    return escapeBadDebtCsvCell(raw);
  }
  const safeScale = Number.isInteger(minorUnits) && minorUnits >= 0 ? minorUnits : 0;
  const rounded = dec.toDecimalPlaces(safeScale, Decimal.ROUND_HALF_UP);
  const formatted = rounded.isZero() ? new Decimal(0).toFixed(safeScale) : rounded.toFixed(safeScale);
  return SAFE_SIGNED_DECIMAL_RE.test(formatted) ? formatted : escapeBadDebtCsvCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM (\uFEFF) RFC 4180 CRLF Auditor Workpaper CSV containing:
 * 1. Worksheet / provisional disclosures (plus truncated or Circular 48 expiry warnings when applicable),
 * 2. Aging-band risk summary table,
 * 3. Allowance reconciliation (required provision, existing 2293/1110/1105 allowance, net adjustment),
 * 4. Invoice-level workpaper details (statutory vs applied rate, manual override flag, provision amount).
 */
export function buildBadDebtProvisionCsv(
  data: BadDebtProvision,
  options: {
    bookCurrency: string;
    accounts?: BadDebtAccounts | undefined;
    isGlobalPack?: boolean | undefined;
    labels: BadDebtProvisionCsvLabels;
    summary?: BadDebtRiskSummary | undefined;
  },
): string {
  const { labels } = options;
  const summary = options.summary ?? computeBadDebtRiskSummary(data, options.bookCurrency);
  const bookCurrency = summary.bookCurrency;
  const minorUnits = summary.bookMinorUnits;
  const isGlobalView =
    data.regime !== undefined ? isInternationalRegime(data.regime) : Boolean(options.isGlobalPack);
  const accounts = options.accounts ?? resolveBadDebtAccounts(data, { isGlobalPack: isGlobalView });
  const lines: string[] = [];

  // Worksheet and provisional disclosures stay inside the exported workpaper even if renamed.
  if (labels.worksheetBadge || labels.provisionalNotice) {
    lines.push(
      [
        ...(labels.worksheetBadge ? [escapeBadDebtCsvCell(labels.worksheetBadge)] : []),
        ...(labels.provisionalNotice ? [escapeBadDebtCsvCell(labels.provisionalNotice)] : []),
      ].join(','),
    );
  }
  if (data.truncated && labels.truncatedNotice) {
    lines.push(escapeBadDebtCsvCell(labels.truncatedNotice));
  }
  if (!isGlobalView && data.rule.expired && labels.expiredNotice) {
    lines.push(escapeBadDebtCsvCell(labels.expiredNotice));
  }
  if (lines.length > 0) {
    lines.push('');
  }

  // Section 1: Aging-Band Risk Summary
  lines.push(escapeBadDebtCsvCell(labels.sections.summary));
  lines.push(
    [
      labels.summaryHeaders.asOf,
      labels.summaryHeaders.bookCurrency,
      labels.summaryHeaders.agingBand,
      labels.summaryHeaders.invoiceCount,
      labels.summaryHeaders.overrideCount,
      labels.summaryHeaders.overdueExposure,
      labels.summaryHeaders.exposureSharePercent,
      labels.summaryHeaders.effectiveRatePercent,
      labels.summaryHeaders.provisionAmount,
    ]
      .map(escapeBadDebtCsvCell)
      .join(','),
  );

  for (const band of summary.bands) {
    lines.push(
      [
        escapeBadDebtCsvCell(data.asOf),
        escapeBadDebtCsvCell(bookCurrency),
        escapeBadDebtCsvCell(labels.bandLabel(band.band)),
        String(band.rowCount),
        String(band.overrideCount),
        formatBadDebtMoneyCell(band.overdueExposure, minorUnits),
        formatBadDebtDecimalCell(band.exposureSharePercent),
        formatBadDebtDecimalCell(band.effectiveRatePercent),
        formatBadDebtMoneyCell(band.provisionAmount, minorUnits),
      ].join(','),
    );
  }

  if (summary.bands.length > 0) {
    lines.push(
      [
        escapeBadDebtCsvCell(data.asOf),
        escapeBadDebtCsvCell(bookCurrency),
        escapeBadDebtCsvCell(labels.totalRowLabel),
        String(summary.invoiceCount),
        String(summary.overrideCount),
        formatBadDebtMoneyCell(summary.totalOverdueExposure, minorUnits),
        summary.totalOverdueExposure !== '0' ? '100' : '0',
        formatBadDebtDecimalCell(summary.weightedReservePercent),
        formatBadDebtMoneyCell(summary.rowsProvisionTotal, minorUnits),
      ].join(','),
    );
  }

  lines.push('');

  // Section 2: Allowance Reconciliation
  lines.push(escapeBadDebtCsvCell(labels.sections.reconciliation));
  lines.push(
    [
      labels.reconciliationHeaders.metric,
      labels.reconciliationHeaders.account,
      labels.reconciliationHeaders.bookCurrency,
      labels.reconciliationHeaders.amount,
      labels.reconciliationHeaders.note,
    ]
      .map(escapeBadDebtCsvCell)
      .join(','),
  );

  lines.push(
    [
      escapeBadDebtCsvCell(labels.reconciliationMetrics.totalOverdueExposure),
      escapeBadDebtCsvCell(''),
      escapeBadDebtCsvCell(bookCurrency),
      formatBadDebtMoneyCell(summary.totalOverdueExposure, minorUnits),
      escapeBadDebtCsvCell(data.rule.source),
    ].join(','),
  );
  lines.push(
    [
      escapeBadDebtCsvCell(labels.reconciliationMetrics.weightedReservePercent),
      escapeBadDebtCsvCell(''),
      escapeBadDebtCsvCell('%'),
      formatBadDebtDecimalCell(summary.weightedReservePercent),
      escapeBadDebtCsvCell(labels.regimeLabel(data.regime)),
    ].join(','),
  );
  lines.push(
    [
      escapeBadDebtCsvCell(labels.reconciliationMetrics.requiredProvision),
      escapeBadDebtCsvCell(accounts.provision),
      escapeBadDebtCsvCell(bookCurrency),
      formatBadDebtMoneyCell(summary.requiredProvision, minorUnits),
      escapeBadDebtCsvCell(''),
    ].join(','),
  );
  lines.push(
    [
      escapeBadDebtCsvCell(labels.reconciliationMetrics.existingAllowance),
      escapeBadDebtCsvCell(accounts.provision),
      escapeBadDebtCsvCell(bookCurrency),
      formatBadDebtMoneyCell(summary.existingAllowance, minorUnits),
      escapeBadDebtCsvCell(''),
    ].join(','),
  );
  lines.push(
    [
      escapeBadDebtCsvCell(labels.reconciliationMetrics.netAdjustment),
      escapeBadDebtCsvCell(`${accounts.expense} / ${accounts.provision}`),
      escapeBadDebtCsvCell(bookCurrency),
      formatBadDebtMoneyCell(summary.netAdjustment, minorUnits),
      escapeBadDebtCsvCell(labels.kindLabel(summary.adjustmentKind)),
    ].join(','),
  );
  if (summary.undatedReceivables !== '0') {
    lines.push(
      [
        escapeBadDebtCsvCell(labels.reconciliationMetrics.undatedReceivables),
        escapeBadDebtCsvCell(''),
        escapeBadDebtCsvCell(bookCurrency),
        formatBadDebtMoneyCell(summary.undatedReceivables, minorUnits),
        escapeBadDebtCsvCell(''),
      ].join(','),
    );
  }

  lines.push('');

  // Section 3: Invoice-Level Workpaper Details
  lines.push(escapeBadDebtCsvCell(labels.sections.invoiceDetails));
  lines.push(
    [
      labels.detailHeaders.asOf,
      labels.detailHeaders.regime,
      labels.detailHeaders.ruleSource,
      labels.detailHeaders.customer,
      labels.detailHeaders.invoice,
      labels.detailHeaders.dueDate,
      labels.detailHeaders.daysOverdue,
      labels.detailHeaders.monthsOverdue,
      labels.detailHeaders.agingBand,
      labels.detailHeaders.bookCurrency,
      labels.detailHeaders.amountDue,
      labels.detailHeaders.statutoryRatePercent,
      labels.detailHeaders.appliedRatePercent,
      labels.detailHeaders.manualOverride,
      labels.detailHeaders.provisionAmount,
      labels.detailHeaders.expenseAccount,
      labels.detailHeaders.allowanceAccount,
    ]
      .map(escapeBadDebtCsvCell)
      .join(','),
  );

  const regimeText = labels.regimeLabel(data.regime);
  for (const row of data.rows) {
    const invoiceNumber = [row.series.trim(), row.number.trim()].filter((part) => part.length > 0).join(' ');
    const daysCell = Number.isInteger(row.daysOverdue) && row.daysOverdue >= 0 ? String(row.daysOverdue) : '0';
    const monthsCell = Number.isInteger(row.monthsOverdue) && row.monthsOverdue >= 0 ? String(row.monthsOverdue) : '0';
    lines.push(
      [
        escapeBadDebtCsvCell(data.asOf),
        escapeBadDebtCsvCell(regimeText),
        escapeBadDebtCsvCell(data.rule.source),
        escapeBadDebtCsvCell(row.partyName),
        escapeBadDebtCsvCell(invoiceNumber),
        escapeBadDebtCsvCell(row.dueDate),
        daysCell,
        monthsCell,
        escapeBadDebtCsvCell(labels.bandLabel(row.band)),
        escapeBadDebtCsvCell(bookCurrency),
        formatBadDebtMoneyCell(row.amountDue, minorUnits),
        row.tablePercent !== null ? formatBadDebtDecimalCell(row.tablePercent) : escapeBadDebtCsvCell(labels.noTableRateLabel),
        formatBadDebtDecimalCell(row.percent),
        escapeBadDebtCsvCell(labels.booleanLabel(row.overridden)),
        formatBadDebtMoneyCell(row.provision, minorUnits),
        escapeBadDebtCsvCell(accounts.expense),
        escapeBadDebtCsvCell(accounts.provision),
      ].join(','),
    );
  }

  return `${BAD_DEBT_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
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

export function sanitizeBadDebtCsvFilename(
  rawFilename: string,
  fallbackBase = 'bad-debt-provision',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeFilenameSegment(withoutExt, 120) || fallbackBase;
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function badDebtProvisionCsvFilename(options: {
  orgSlug?: string | undefined;
  asOf?: string | undefined;
  partial?: boolean | undefined;
}): string {
  const slugSegment = options.orgSlug ? sanitizeFilenameSegment(options.orgSlug) : '';
  const asOfSegment = options.asOf && SAFE_DATE_RE.test(options.asOf) ? options.asOf : '';
  const partialSegment = options.partial ? 'partial' : '';
  const parts = [slugSegment, 'bad-debt-provision', asOfSegment, partialSegment].filter((part) => part.length > 0);
  return sanitizeBadDebtCsvFilename(`${parts.join('-')}.csv`, 'bad-debt-provision');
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
export function downloadBadDebtProvisionCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeBadDebtCsvFilename(filename);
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
          }, BAD_DEBT_CSV_REVOKE_DELAY_MS);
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
