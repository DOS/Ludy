// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic voucher search, source-kind filtering, exact decimal.js exposure/date sorting,
// filtered voucher subtotal calculation, and formula-safe UTF-8 BOM RFC 4180 CRLF Audit Workpaper
// CSV export for Financial Statement Line Drilldown (VN B01/B02/B03 & Global BS/IS/CF).
import {
  ACCOUNTING_STANDARD_META,
  CURRENCY_MINOR_UNITS,
  DRILLDOWN_VOUCHER_SOURCE_KINDS,
  isInternationalRegime,
  vietnamToday,
  type AccountingRegime,
  type DrilldownVoucherSourceKind,
  type StatementKind,
  type StatementLineDrilldown,
  type StatementLineDrilldownVoucher,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const STATEMENT_DRILLDOWN_CSV_UTF8_BOM = '\uFEFF';
export const STATEMENT_DRILLDOWN_CSV_REVOKE_DELAY_MS = 10_000;

export const DRILLDOWN_SOURCE_KIND_FILTERS = ['all', ...DRILLDOWN_VOUCHER_SOURCE_KINDS] as const;
export type DrilldownSourceKindFilter = (typeof DRILLDOWN_SOURCE_KIND_FILTERS)[number];

export const DRILLDOWN_VOUCHER_SORT_OPTIONS = [
  'amount_desc',
  'amount_asc',
  'date_desc',
  'date_asc',
] as const;
export type DrilldownVoucherSort = (typeof DRILLDOWN_VOUCHER_SORT_OPTIONS)[number];

export interface StatementDrilldownVoucherFilterState {
  readonly query?: string | undefined;
  readonly sourceKind?: DrilldownSourceKindFilter | undefined;
  readonly sort?: DrilldownVoucherSort | undefined;
}

export interface DrilldownVoucherSourceKindCounts {
  readonly all: number;
  readonly invoice: number;
  readonly cash_bank: number;
  readonly payroll: number;
  readonly manual: number;
  readonly opening: number;
  readonly other: number;
}

export interface StatementDrilldownVoucherSubtotal {
  readonly totalCount: number;
  readonly matchingCount: number;
  readonly reversalCount: number;
  readonly netAmount: string;
  readonly absoluteExposure: string;
}

export interface StatementDrilldownCsvLabels {
  readonly headers: {
    readonly section: string;
    readonly statement: string;
    readonly standard: string;
    readonly lineCode: string;
    readonly reference: string;
    readonly date: string;
    readonly sourceKind: string;
    readonly partyOrAccount: string;
    readonly glAccounts: string;
    readonly amount: string;
    readonly priorAmount: string;
    readonly deltaAmount: string;
    readonly deltaPct: string;
    readonly currency: string;
    readonly notes: string;
  };
  readonly sections: {
    readonly lineSummary: string;
    readonly glAccount: string;
    readonly voucher: string;
    readonly filteredSubtotal: string;
    readonly truncationNotice: string;
  };
  readonly statementBadge: string;
  readonly sourceKinds: Readonly<Record<DrilldownVoucherSourceKind, string>>;
  readonly sortLabel: string;
  readonly reversalTag: string;
  readonly filterSummaryAll: string;
  readonly filterSummaryActive: string;
  readonly filterSummarySearch?: string | undefined;
  readonly subtotalNote: string;
  readonly truncationNote: string;
}

export interface BuildStatementDrilldownCsvInput {
  readonly data: StatementLineDrilldown;
  readonly vouchers: readonly StatementLineDrilldownVoucher[];
  readonly subtotal: StatementDrilldownVoucherSubtotal;
  readonly currency: string;
  readonly regime?: AccountingRegime | undefined;
  readonly compareLabel?: string | undefined;
  readonly filterState?: StatementDrilldownVoucherFilterState | undefined;
  readonly labels: StatementDrilldownCsvLabels;
}

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus invisible Unicode format/control/filler characters
// before testing for spreadsheet formula triggers (=, +, -, @, \t, \r, \n).
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const STRICT_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DECIMAL_EXPONENT = 30;

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive substring search:
 * NFD decomposition, strip combining marks, map stroke-d (đ/Đ) to d, lowercase, collapse spaces.
 */
export function normalizeDrilldownSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes an ISO 4217 currency code to 3 uppercase ASCII letters.
 */
export function normalizeDrilldownCurrency(currency: string | null | undefined, fallback = 'VND'): string {
  const cleaned = (currency ?? '').trim().toUpperCase();
  if (ISO_CURRENCY_RE.test(cleaned)) return cleaned;
  const fallbackClean = fallback.trim().toUpperCase();
  return ISO_CURRENCY_RE.test(fallbackClean) ? fallbackClean : 'VND';
}

/**
 * Returns ISO 4217 minor-unit scale from CURRENCY_MINOR_UNITS
 * (0 for VND/JPY/KRW, 2 for USD/EUR/GBP/SGD, 3 for KWD/BHD, 4 for CLF).
 */
export function drilldownMinorUnits(currency: string | null | undefined): number {
  const code = (currency ?? '').trim().toUpperCase();
  if (!ISO_CURRENCY_RE.test(code)) return 0;
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 2;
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
 * Counts loaded vouchers per source kind for filter option labels.
 */
export function countDrilldownVoucherSourceKinds(
  vouchers: readonly Pick<StatementLineDrilldownVoucher, 'sourceKind'>[],
): DrilldownVoucherSourceKindCounts {
  const counts: Record<DrilldownVoucherSourceKind, number> = {
    invoice: 0,
    cash_bank: 0,
    payroll: 0,
    manual: 0,
    opening: 0,
    other: 0,
  };
  for (const voucher of vouchers) {
    if (voucher.sourceKind && Object.hasOwn(counts, voucher.sourceKind)) {
      counts[voucher.sourceKind] += 1;
    }
  }
  return {
    all: vouchers.length,
    ...counts,
  };
}

/**
 * Deterministically filters drilldown vouchers by source kind and Vietnamese-diacritic-insensitive
 * multi-token search (voucher code, counterparty, description, GL account codes), then sorts
 * using exact decimal.js exposure magnitude or ISO entry date with deterministic tie-breakers.
 */
export function filterAndSortDrilldownVouchers<
  T extends Pick<
    StatementLineDrilldownVoucher,
    'entryId' | 'voucherLabel' | 'entryDate' | 'description' | 'sourceKind' | 'accountCodes' | 'partyName' | 'amountVnd'
  >,
>(vouchers: readonly T[], filters: StatementDrilldownVoucherFilterState = {}): T[] {
  const sourceKind = filters.sourceKind ?? 'all';
  const sort = filters.sort ?? 'amount_desc';
  const normalizedQuery = normalizeDrilldownSearchText(filters.query ?? '');
  const tokens = normalizedQuery ? normalizedQuery.split(' ') : [];

  const filtered = vouchers.filter((voucher) => {
    if (sourceKind !== 'all' && voucher.sourceKind !== sourceKind) return false;
    if (tokens.length === 0) return true;

    const haystack = normalizeDrilldownSearchText(
      [
        voucher.voucherLabel,
        voucher.partyName,
        voucher.description,
        (voucher.accountCodes ?? []).join(' '),
      ]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join(' '),
    );

    return tokens.every((token) => haystack.includes(token));
  });

  const keyed = filtered.map((voucher) => {
    const parsed = parseFiniteDecimal(voucher.amountVnd) ?? new Decimal(0);
    return {
      voucher,
      signed: parsed,
      abs: parsed.abs(),
    };
  });

  keyed.sort((a, b) => {
    const aDate = a.voucher.entryDate ?? '';
    const bDate = b.voucher.entryDate ?? '';
    const aLabel = a.voucher.voucherLabel ?? '';
    const bLabel = b.voucher.voucherLabel ?? '';
    const aId = a.voucher.entryId ?? '';
    const bId = b.voucher.entryId ?? '';

    if (sort === 'amount_desc') {
      const absCmp = b.abs.comparedTo(a.abs);
      if (absCmp !== 0) return absCmp;
      const signedCmp = b.signed.comparedTo(a.signed);
      if (signedCmp !== 0) return signedCmp;
      const dateCmp = bDate.localeCompare(aDate);
      if (dateCmp !== 0) return dateCmp;
      const labelCmp = aLabel.localeCompare(bLabel);
      if (labelCmp !== 0) return labelCmp;
      return bId.localeCompare(aId);
    }
    if (sort === 'amount_asc') {
      const absCmp = a.abs.comparedTo(b.abs);
      if (absCmp !== 0) return absCmp;
      const signedCmp = a.signed.comparedTo(b.signed);
      if (signedCmp !== 0) return signedCmp;
      const dateCmp = aDate.localeCompare(bDate);
      if (dateCmp !== 0) return dateCmp;
      const labelCmp = aLabel.localeCompare(bLabel);
      if (labelCmp !== 0) return labelCmp;
      return aId.localeCompare(bId);
    }
    if (sort === 'date_desc') {
      const dateCmp = bDate.localeCompare(aDate);
      if (dateCmp !== 0) return dateCmp;
      const absCmp = b.abs.comparedTo(a.abs);
      if (absCmp !== 0) return absCmp;
      const labelCmp = aLabel.localeCompare(bLabel);
      if (labelCmp !== 0) return labelCmp;
      return bId.localeCompare(aId);
    }
    // date_asc
    const dateCmp = aDate.localeCompare(bDate);
    if (dateCmp !== 0) return dateCmp;
    const absCmp = b.abs.comparedTo(a.abs);
    if (absCmp !== 0) return absCmp;
    const labelCmp = aLabel.localeCompare(bLabel);
    if (labelCmp !== 0) return labelCmp;
    return aId.localeCompare(bId);
  });

  return keyed.map((entry) => entry.voucher);
}

/**
 * Computes exact decimal.js filtered voucher net subtotal and absolute exposure (zero JS float math).
 */
export function summarizeDrilldownVouchers(
  matchingVouchers: readonly Pick<StatementLineDrilldownVoucher, 'amountVnd' | 'reversal'>[],
  totalCount: number,
): StatementDrilldownVoucherSubtotal {
  let net: DecimalValue = new Decimal(0);
  let absoluteExposure: DecimalValue = new Decimal(0);
  let reversalCount = 0;

  for (const voucher of matchingVouchers) {
    if (voucher.reversal) reversalCount += 1;
    const parsed = parseFiniteDecimal(voucher.amountVnd);
    if (parsed !== null) {
      net = net.plus(parsed);
      absoluteExposure = absoluteExposure.plus(parsed.abs());
    }
  }

  return {
    totalCount,
    matchingCount: matchingVouchers.length,
    reversalCount,
    netAmount: canonicalDecimalString(net),
    absoluteExposure: canonicalDecimalString(absoluteExposure),
  };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode format/control/filler characters.
 */
export function neutralizeDrilldownCsvFormula(raw: string): string {
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Neutralizes formula payloads and quotes every text cell per RFC 4180 so delimiters,
 * embedded quotes, or newlines cannot split columns or execute formulas.
 */
export function escapeDrilldownCsvCell(raw: string): string {
  const safe = neutralizeDrilldownCsvFormula(raw);
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats an exact decimal.js monetary cell for CSV honoring CURRENCY_MINOR_UNITS without ever
 * silently truncating extra ledger decimals. Non-decimal or formula-like values fall back to
 * formula-neutralized RFC 4180 escaping.
 */
export function formatDrilldownCsvAmountCell(
  raw: string | null | undefined,
  currency: string,
): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';

  // Reject any leading invisible/whitespace formula trigger even if inner text looks signed.
  const unmasked = raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, '');
  if (!STRICT_SIGNED_DECIMAL_RE.test(trimmed) || !STRICT_SIGNED_DECIMAL_RE.test(unmasked)) {
    return escapeDrilldownCsvCell(raw);
  }

  const parsed = parseFiniteDecimal(trimmed);
  if (parsed === null) return escapeDrilldownCsvCell(raw);

  const minor = drilldownMinorUnits(currency);
  const canonical = canonicalDecimalString(parsed);
  if (minor === 0) {
    return STRICT_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeDrilldownCsvCell(raw);
  }

  const fracLen = canonical.includes('.') ? canonical.split('.')[1]!.length : 0;
  const formatted =
    fracLen >= minor
      ? canonical
      : parsed.isZero()
        ? new Decimal(0).toFixed(minor)
        : parsed.toFixed(minor);
  const normalized = NEGATIVE_ZERO_RE.test(formatted) ? new Decimal(0).toFixed(minor) : formatted;
  return STRICT_SIGNED_DECIMAL_RE.test(normalized) ? normalized : escapeDrilldownCsvCell(raw);
}

/**
 * Formats a signed decimal percentage cell (e.g. "60.00", "-20.00") or empty when null.
 */
export function formatDrilldownCsvPercentCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  const unmasked = raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, '');
  if (!STRICT_SIGNED_DECIMAL_RE.test(trimmed) || !STRICT_SIGNED_DECIMAL_RE.test(unmasked)) {
    return escapeDrilldownCsvCell(raw);
  }
  const parsed = parseFiniteDecimal(trimmed);
  if (parsed === null) return escapeDrilldownCsvCell(raw);
  const formatted = parsed.isZero() ? '0.00' : parsed.toFixed(Math.max(2, parsed.decimalPlaces()));
  const normalized = NEGATIVE_ZERO_RE.test(formatted) ? '0.00' : formatted;
  return STRICT_SIGNED_DECIMAL_RE.test(normalized) ? normalized : escapeDrilldownCsvCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF Audit Workpaper CSV containing:
 * 1. Line summary (with period, comparison basis, active filters, and line totals)
 * 2. Contributing GL accounts
 * 3. Matching posted voucher trail (zero raw Postgres UUIDs)
 * 4. Exact decimal.js filtered voucher subtotal
 * 5. Explicit truncation disclosure row when server truncated the voucher list
 */
export function buildStatementDrilldownWorkpaperCsv(
  input: BuildStatementDrilldownCsvInput,
): string {
  const { data, vouchers, subtotal, labels } = input;
  const currency = normalizeDrilldownCurrency(input.currency);
  const effectiveRegime = input.regime ?? data.regime;
  const standardLabel =
    effectiveRegime && Object.hasOwn(ACCOUNTING_STANDARD_META, effectiveRegime)
      ? ACCOUNTING_STANDARD_META[effectiveRegime].shortLabel
      : '';
  const statementLabel = labels.statementBadge;
  const hasComparison = data.lineTotal.prior !== null;

  const periodCell =
    data.statement === 'b01' ? data.toDate : `${data.fromDate} .. ${data.toDate}`;

  const queryTrimmed = (input.filterState?.query ?? '').trim();
  const sourceKind = input.filterState?.sourceKind ?? 'all';
  const sort = input.filterState?.sort ?? 'amount_desc';
  const hasActiveFilter = queryTrimmed !== '' || sourceKind !== 'all' || sort !== 'amount_desc';

  const summaryNoteParts: string[] = [];
  if (input.compareLabel) {
    summaryNoteParts.push(input.compareLabel);
  } else if (data.compareToDate) {
    summaryNoteParts.push(
      data.compareFromDate ? `${data.compareFromDate} .. ${data.compareToDate}` : data.compareToDate,
    );
  }
  if (hasActiveFilter) {
    summaryNoteParts.push(labels.filterSummaryActive);
    if (queryTrimmed && labels.filterSummarySearch) {
      summaryNoteParts.push(labels.filterSummarySearch);
    }
  } else {
    summaryNoteParts.push(labels.filterSummaryAll);
  }

  const { headers, sections } = labels;
  const headerRow = [
    headers.section,
    headers.statement,
    headers.standard,
    headers.lineCode,
    headers.reference,
    headers.date,
    headers.sourceKind,
    headers.partyOrAccount,
    headers.glAccounts,
    headers.amount,
    headers.priorAmount,
    headers.deltaAmount,
    headers.deltaPct,
    headers.currency,
    headers.notes,
  ]
    .map(escapeDrilldownCsvCell)
    .join(',');

  const lines: string[] = [headerRow];

  // 1. Line summary row
  lines.push(
    [
      escapeDrilldownCsvCell(sections.lineSummary),
      escapeDrilldownCsvCell(statementLabel),
      escapeDrilldownCsvCell(standardLabel),
      escapeDrilldownCsvCell(data.lineCode),
      escapeDrilldownCsvCell(data.lineCode),
      escapeDrilldownCsvCell(periodCell),
      escapeDrilldownCsvCell(labels.sortLabel),
      escapeDrilldownCsvCell(data.lineLabel),
      escapeDrilldownCsvCell(data.accounts.map((acc) => acc.accountCode).join('; ')),
      formatDrilldownCsvAmountCell(data.lineTotal.current, currency),
      hasComparison ? formatDrilldownCsvAmountCell(data.lineTotal.prior, currency) : '',
      hasComparison ? formatDrilldownCsvAmountCell(data.lineTotal.deltaVnd, currency) : '',
      hasComparison ? formatDrilldownCsvPercentCell(data.lineTotal.deltaPct) : '',
      escapeDrilldownCsvCell(currency),
      escapeDrilldownCsvCell(summaryNoteParts.join(' | ')),
    ].join(','),
  );

  // 2. Contributing GL accounts
  for (const acc of data.accounts) {
    lines.push(
      [
        escapeDrilldownCsvCell(sections.glAccount),
        escapeDrilldownCsvCell(statementLabel),
        escapeDrilldownCsvCell(standardLabel),
        escapeDrilldownCsvCell(data.lineCode),
        escapeDrilldownCsvCell(acc.accountCode),
        escapeDrilldownCsvCell(periodCell),
        escapeDrilldownCsvCell(''),
        escapeDrilldownCsvCell(acc.accountName),
        escapeDrilldownCsvCell(acc.accountCode),
        formatDrilldownCsvAmountCell(acc.current, currency),
        hasComparison ? formatDrilldownCsvAmountCell(acc.prior ?? '0', currency) : '',
        hasComparison ? formatDrilldownCsvAmountCell(acc.deltaVnd ?? '0', currency) : '',
        hasComparison ? formatDrilldownCsvPercentCell(acc.deltaPct) : '',
        escapeDrilldownCsvCell(currency),
        escapeDrilldownCsvCell(''),
      ].join(','),
    );
  }

  // 3. Matching posted voucher trail (never emits raw entryId / legalEntityId UUIDs)
  for (const voucher of vouchers) {
    const sourceKindLabel =
      voucher.sourceKind && Object.hasOwn(labels.sourceKinds, voucher.sourceKind)
        ? labels.sourceKinds[voucher.sourceKind]
        : (voucher.sourceKind ?? '');
    const sourceText = voucher.reversal
      ? `${sourceKindLabel} (${labels.reversalTag})`
      : sourceKindLabel;
    lines.push(
      [
        escapeDrilldownCsvCell(sections.voucher),
        escapeDrilldownCsvCell(statementLabel),
        escapeDrilldownCsvCell(standardLabel),
        escapeDrilldownCsvCell(data.lineCode),
        escapeDrilldownCsvCell(voucher.voucherLabel),
        escapeDrilldownCsvCell(voucher.entryDate),
        escapeDrilldownCsvCell(sourceText),
        escapeDrilldownCsvCell(voucher.partyName ?? ''),
        escapeDrilldownCsvCell((voucher.accountCodes ?? []).join('; ')),
        formatDrilldownCsvAmountCell(voucher.amountVnd, currency),
        '',
        '',
        '',
        escapeDrilldownCsvCell(currency),
        escapeDrilldownCsvCell(voucher.description),
      ].join(','),
    );
  }

  // 4. Filtered voucher subtotal row
  lines.push(
    [
      escapeDrilldownCsvCell(sections.filteredSubtotal),
      escapeDrilldownCsvCell(statementLabel),
      escapeDrilldownCsvCell(standardLabel),
      escapeDrilldownCsvCell(data.lineCode),
      escapeDrilldownCsvCell(`${subtotal.matchingCount}/${subtotal.totalCount}`),
      escapeDrilldownCsvCell(periodCell),
      escapeDrilldownCsvCell(labels.sortLabel),
      escapeDrilldownCsvCell(data.lineLabel),
      escapeDrilldownCsvCell(''),
      formatDrilldownCsvAmountCell(subtotal.netAmount, currency),
      '',
      '',
      '',
      escapeDrilldownCsvCell(currency),
      escapeDrilldownCsvCell(labels.subtotalNote),
    ].join(','),
  );

  // 5. Explicit truncation disclosure when backend returned top-N subset
  if (data.truncated) {
    lines.push(
      [
        escapeDrilldownCsvCell(sections.truncationNotice),
        escapeDrilldownCsvCell(statementLabel),
        escapeDrilldownCsvCell(standardLabel),
        escapeDrilldownCsvCell(data.lineCode),
        escapeDrilldownCsvCell(String(data.vouchers.length)),
        escapeDrilldownCsvCell(periodCell),
        escapeDrilldownCsvCell(''),
        escapeDrilldownCsvCell(data.lineLabel),
        escapeDrilldownCsvCell(''),
        '',
        '',
        '',
        '',
        escapeDrilldownCsvCell(currency),
        escapeDrilldownCsvCell(labels.truncationNote),
      ].join(','),
    );
  }

  return `${STATEMENT_DRILLDOWN_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function sanitizeStatementDrilldownFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = normalizeDrilldownSearchText(withoutInvisible)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeStatementDrilldownCsvFilename(
  rawFilename: string,
  fallbackBase = 'statement-drilldown-workpaper',
): string {
  const stripped = rawFilename.trim().replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const base = sanitizeStatementDrilldownFilenameSegment(stripped, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function statementDrilldownCsvFilename(options: {
  readonly orgSlug?: string | undefined;
  readonly statement: StatementKind;
  readonly regime?: AccountingRegime | undefined;
  readonly lineCode: string;
  readonly toDate?: string | undefined;
  readonly currency?: string | undefined;
}): string {
  const slugSegment = options.orgSlug
    ? sanitizeStatementDrilldownFilenameSegment(options.orgSlug, '', 32)
    : '';
  const isIntl = options.regime !== undefined && isInternationalRegime(options.regime);
  const stmtSegment = isIntl
    ? options.statement === 'b01'
      ? 'bs'
      : options.statement === 'b02'
        ? 'is'
        : 'cf'
    : options.statement;
  const lineSegment = sanitizeStatementDrilldownFilenameSegment(options.lineCode, 'line', 32);
  const currencySegment = options.currency
    ? sanitizeStatementDrilldownFilenameSegment(options.currency, '', 8)
    : '';
  const dateSegment =
    options.toDate && ISO_DATE_RE.test(options.toDate) ? options.toDate : vietnamToday();

  const parts = [
    slugSegment,
    stmtSegment,
    `line-${lineSegment}`,
    currencySegment,
    dateSegment,
    'workpaper',
  ].filter((part) => part.length > 0);

  return sanitizeStatementDrilldownCsvFilename(`${parts.join('-')}.csv`);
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
export function downloadStatementDrilldownCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeStatementDrilldownCsvFilename(filename);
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
          }, STATEMENT_DRILLDOWN_CSV_REVOKE_DELAY_MS);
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
