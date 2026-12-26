// SPDX-License-Identifier: AGPL-3.0-only
// Exact decimal.js financial ratios and formula-safe RFC 4180 UTF-8 BOM comparative CSV export
// for International Financial Statements (US GAAP, UK GAAP, IFRS for SMEs; Refs #12742).
// Computes all 6 ratios directly from loaded InternationalStatementsPayload with zero new RPCs
// and zero JS floating-point arithmetic; neutralizes spreadsheet formula injection including
// invisible leading Unicode controls, format chars, and fillers.
import {
  ACCOUNTING_STANDARD_META,
  CURRENCY_MINOR_UNITS,
  INVISIBLE_PATTERN,
  type InternationalAccountingRegime,
  type InternationalStatementsPayload,
  type IntlReportSectionOut,
  type IntlUnmappedRowOut,
  type StatementsVariance,
  type StatementVarianceMap,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { FORMAT_LOCALE, type Locale } from '../i18n/locale.ts';
import type { StatementCompare, StatementComparison } from './ledger.ts';
import { sanitizeDownloadFilename } from './save-file.ts';
import { computeFallbackLineVariance } from './statement-variance.ts';

export const INTL_STATEMENTS_CSV_UTF8_BOM = '\uFEFF';
export const INTL_STATEMENTS_CSV_REVOKE_DELAY_MS = 10_000;
export const INTL_RATIO_UNAVAILABLE_DISPLAY = '--';

export const INTL_RATIO_KEYS = [
  'gross_margin',
  'operating_margin',
  'net_profit_margin',
  'current_ratio',
  'net_working_capital',
  'debt_to_equity',
] as const;

export type IntlRatioKey = (typeof INTL_RATIO_KEYS)[number];
export type IntlRatioKind = 'percent' | 'multiple' | 'currency';
export type IntlRatioUnavailableReason =
  | 'zero_denominator'
  | 'negative_denominator'
  | 'invalid_input';
export type IntlRatioSign = 'positive' | 'negative' | 'zero' | 'unavailable';
export type IntlStatementsCsvCompareMode = 'both' | StatementCompare;

export interface IntlFinancialRatioItem {
  readonly key: IntlRatioKey;
  readonly kind: IntlRatioKind;
  readonly value: string | null;
  readonly currency?: string | undefined;
  readonly unavailableReason: IntlRatioUnavailableReason | null;
  readonly sign: IntlRatioSign;
}

export interface IntlFinancialRatiosSummary {
  readonly regime: InternationalAccountingRegime;
  readonly currency: string;
  readonly minorUnits: number;
  readonly grossMarginPct: IntlFinancialRatioItem;
  readonly operatingMarginPct: IntlFinancialRatioItem;
  readonly netProfitMarginPct: IntlFinancialRatioItem;
  readonly currentRatio: IntlFinancialRatioItem;
  readonly netWorkingCapital: IntlFinancialRatioItem;
  readonly debtToEquity: IntlFinancialRatioItem;
  readonly items: readonly IntlFinancialRatioItem[];
}

export interface InternationalStatementsCsvLabels {
  readonly headers: {
    readonly statement: string;
    readonly section: string;
    readonly lineCode: string;
    readonly lineItem: string;
    readonly accounts: string;
    readonly unit: string;
    readonly currentPeriod: string;
    readonly priorPeriodLabel: string;
    readonly priorAmount: string;
    readonly varianceAmount: string;
    readonly variancePct: string;
    readonly secondaryPeriodLabel: string;
    readonly secondaryPriorAmount: string;
    readonly secondaryVarianceAmount: string;
    readonly secondaryVariancePct: string;
    readonly notes: string;
  };
  readonly sections: {
    readonly totals: string;
    readonly summary: string;
    readonly ratiosStatement: string;
    readonly ratiosSection: string;
    readonly unmapped: string;
  };
  readonly comparisonLabels: {
    readonly startOfYear: string;
    readonly priorPeriod: string;
    readonly priorYear: string;
    readonly cashFlowPriorYear?: string | undefined;
  };
  readonly ratioNames: Readonly<Record<IntlRatioKey, string>>;
  readonly ratioFormulas: Readonly<Record<IntlRatioKey, string>>;
  readonly unavailableLabel: string;
  readonly unavailableReasonLabels: Readonly<Record<IntlRatioUnavailableReason, string>>;
  readonly balanceStatus: {
    readonly balanced: string;
    readonly outOfBalance: (formattedDiff: string) => string;
  };
  readonly sectionTotal: (sectionLabel: string) => string;
  readonly metadata: {
    readonly statement: string;
    readonly section: string;
    readonly entity: string;
    readonly standard: string;
    readonly period: string;
    readonly currency: string;
    readonly balanceSheetStatus: string;
    readonly cashFlowStatus: string;
    readonly warningLabel: string;
  };
  readonly warnings?: {
    readonly mixedCharts?: string | undefined;
    readonly compareUnbalanced?: ((column: string) => string) | undefined;
    readonly compareUnmapped?: ((column: string, count: number) => string) | undefined;
  };
}

export interface BuildInternationalStatementsCsvInput {
  readonly international: InternationalStatementsPayload;
  readonly period: {
    readonly period?: string | undefined;
    readonly kind?: 'month' | 'quarter' | 'year' | undefined;
    readonly from: string;
    readonly to: string;
  };
  readonly orgName?: string | undefined;
  readonly mixedCharts?: boolean | undefined;
  readonly comparison?: StatementComparison | undefined;
  readonly cashFlowLastYear?:
    | {
        readonly period: string;
        readonly from: string;
        readonly to: string;
        readonly amounts: Record<string, string>;
      }
    | null
    | undefined;
  readonly variance?: StatementsVariance | undefined;
  readonly compareMode?: IntlStatementsCsvCompareMode | undefined;
  readonly locale: Locale;
  readonly labels: InternationalStatementsCsvLabels;
}

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
const LEADING_INVISIBLE_CONTRACT_RE = new RegExp(`^(?:${INVISIBLE_PATTERN})+`, 'u');
const LEADING_FORMULA_MASK_RE =
  /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const LEADING_UNSAFE_DECIMAL_MASK_RE =
  /^[\t\r\n\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;

const ratioFormats = new Map<Locale, Intl.NumberFormat>();

function getRatioNumberFormat(locale: Locale): Intl.NumberFormat {
  let formatter = ratioFormats.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(FORMAT_LOCALE[locale], {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    ratioFormats.set(locale, formatter);
  }
  return formatter;
}

/** Returns ISO 4217 minor units from CURRENCY_MINOR_UNITS (prototype-safe, defaulting to 2). */
export function currencyMinorUnits(currency: string): number {
  const code = currency.trim().toUpperCase();
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 2;
}

function normalizeNegativeZero(fixed: string): string {
  return NEGATIVE_ZERO_RE.test(fixed) ? fixed.slice(1) : fixed;
}

/** Parses a strict finite decimal string into decimal.js, rejecting leading controls/invisibles or non-numeric input. */
export function parseStrictDecimal(raw: string | null | undefined): DecimalValue | null {
  if (typeof raw !== 'string') return null;
  if (LEADING_UNSAFE_DECIMAL_MASK_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !SAFE_SIGNED_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || Math.abs(dec.e) > 30) return null;
    return dec;
  } catch {
    return null;
  }
}

/** Formats a decimal.js value to at least the currency's ISO 4217 minor units without losing precision. */
export function formatMinorUnitDecimal(value: DecimalValue, currency: string): string {
  const minDecimals = currencyMinorUnits(currency);
  const places = Math.max(minDecimals, value.decimalPlaces());
  return normalizeNegativeZero(value.toFixed(places));
}

function signOfDecimal(value: DecimalValue): Exclude<IntlRatioSign, 'unavailable'> {
  if (value.isZero()) return 'zero';
  return value.isNegative() ? 'negative' : 'positive';
}

function computeDivisionRatio(
  key: IntlRatioKey,
  kind: 'percent' | 'multiple',
  numeratorRaw: string | null | undefined,
  denominatorRaw: string | null | undefined,
  scaleBy100: boolean,
): IntlFinancialRatioItem {
  const num = parseStrictDecimal(numeratorRaw);
  const denom = parseStrictDecimal(denominatorRaw);
  if (!num || !denom) {
    return { key, kind, value: null, unavailableReason: 'invalid_input', sign: 'unavailable' };
  }
  if (denom.isZero()) {
    return { key, kind, value: null, unavailableReason: 'zero_denominator', sign: 'unavailable' };
  }
  if (denom.isNegative()) {
    return { key, kind, value: null, unavailableReason: 'negative_denominator', sign: 'unavailable' };
  }
  const quotient = scaleBy100 ? num.div(denom).times(100) : num.div(denom);
  if (!quotient.isFinite()) {
    return { key, kind, value: null, unavailableReason: 'invalid_input', sign: 'unavailable' };
  }
  const rounded = quotient.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const value = normalizeNegativeZero(rounded.toFixed(2));
  return {
    key,
    kind,
    value,
    unavailableReason: null,
    sign: signOfDecimal(rounded),
  };
}

function computeNetWorkingCapitalItem(
  currentAssetsRaw: string | null | undefined,
  currentLiabilitiesRaw: string | null | undefined,
  currency: string,
): IntlFinancialRatioItem {
  const currentAssets = parseStrictDecimal(currentAssetsRaw);
  const currentLiabilities = parseStrictDecimal(currentLiabilitiesRaw);
  if (!currentAssets || !currentLiabilities) {
    return {
      key: 'net_working_capital',
      kind: 'currency',
      value: null,
      currency,
      unavailableReason: 'invalid_input',
      sign: 'unavailable',
    };
  }
  const diff = currentAssets.minus(currentLiabilities);
  if (!diff.isFinite()) {
    return {
      key: 'net_working_capital',
      kind: 'currency',
      value: null,
      currency,
      unavailableReason: 'invalid_input',
      sign: 'unavailable',
    };
  }
  return {
    key: 'net_working_capital',
    kind: 'currency',
    value: formatMinorUnitDecimal(diff, currency),
    currency,
    unavailableReason: null,
    sign: signOfDecimal(diff),
  };
}

/**
 * Computes all 6 executive financial ratios directly from a loaded InternationalStatementsPayload
 * using exact decimal.js arithmetic and CURRENCY_MINOR_UNITS (zero JS floats, zero NaN/Infinity).
 */
export function computeInternationalFinancialRatios(
  payload: InternationalStatementsPayload,
): IntlFinancialRatiosSummary {
  const currency = payload.currency.trim().toUpperCase();
  const minorUnits = currencyMinorUnits(currency);
  const { balanceSheet, incomeStatement } = payload;

  const grossMarginPct = computeDivisionRatio(
    'gross_margin',
    'percent',
    incomeStatement.grossProfit,
    incomeStatement.netRevenue,
    true,
  );
  const operatingMarginPct = computeDivisionRatio(
    'operating_margin',
    'percent',
    incomeStatement.operatingIncome,
    incomeStatement.netRevenue,
    true,
  );
  const netProfitMarginPct = computeDivisionRatio(
    'net_profit_margin',
    'percent',
    incomeStatement.netIncome,
    incomeStatement.netRevenue,
    true,
  );
  const currentRatio = computeDivisionRatio(
    'current_ratio',
    'multiple',
    balanceSheet.currentAssets.total,
    balanceSheet.currentLiabilities.total,
    false,
  );
  const netWorkingCapital = computeNetWorkingCapitalItem(
    balanceSheet.currentAssets.total,
    balanceSheet.currentLiabilities.total,
    currency,
  );
  const debtToEquity = computeDivisionRatio(
    'debt_to_equity',
    'multiple',
    balanceSheet.totalLiabilities,
    balanceSheet.totalEquity,
    false,
  );

  return {
    regime: payload.regime,
    currency,
    minorUnits,
    grossMarginPct,
    operatingMarginPct,
    netProfitMarginPct,
    currentRatio,
    netWorkingCapital,
    debtToEquity,
    items: [
      grossMarginPct,
      operatingMarginPct,
      netProfitMarginPct,
      currentRatio,
      netWorkingCapital,
      debtToEquity,
    ],
  };
}

/** Formats a canonical ratio percentage decimal string for display, or "--" when unavailable. */
export function formatIntlRatioPercent(value: string | null, locale: Locale): string {
  if (value === null || !SAFE_SIGNED_DECIMAL_RE.test(value)) {
    return INTL_RATIO_UNAVAILABLE_DISPLAY;
  }
  return `${getRatioNumberFormat(locale).format(value as `${number}`)}%`;
}

/** Formats a canonical ratio multiple decimal string (e.g. "2.45x") for display, or "--" when unavailable. */
export function formatIntlRatioMultiple(value: string | null, locale: Locale): string {
  if (value === null || !SAFE_SIGNED_DECIMAL_RE.test(value)) {
    return INTL_RATIO_UNAVAILABLE_DISPLAY;
  }
  return `${getRatioNumberFormat(locale).format(value as `${number}`)}x`;
}

function stripLeadingFormulaMasks(text: string): string {
  let current = text;
  while (current.length > 0) {
    const next = current
      .replace(LEADING_FORMULA_MASK_RE, '')
      .replace(LEADING_INVISIBLE_CONTRACT_RE, '');
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r) both at index 0
 * and after leading whitespace, C0/C1 controls, zero-width/format chars, or invisible fillers.
 */
export function neutralizeIntlStatementsCsvCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw.length === 0) return '';
  const unmasked = stripLeadingFormulaMasks(raw);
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
 * Neutralizes formula payloads and always RFC 4180 quotes text cells so locale-specific
 * delimiters (comma, semicolon, tab) or embedded quotes/newlines cannot split cells.
 */
export function escapeIntlStatementsCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeIntlStatementsCsvCell(raw);
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats a numeric CSV cell in exact decimal.js with optional CURRENCY_MINOR_UNITS precision.
 * Non-numeric, leading-control, or formula-like values fall back to formula-neutralized RFC 4180 quoting.
 */
export function formatIntlStatementsCsvDecimalCell(
  raw: string | null | undefined,
  currency?: string,
  minDecimals?: number,
): string {
  if (raw === null || raw === undefined || raw.trim() === '') return '';
  const dec = parseStrictDecimal(raw);
  if (!dec) {
    return escapeIntlStatementsCsvCell(raw);
  }
  const canonical = currency
    ? formatMinorUnitDecimal(dec, currency)
    : minDecimals !== undefined
      ? normalizeNegativeZero(dec.toFixed(Math.max(minDecimals, dec.decimalPlaces())))
      : normalizeNegativeZero(dec.toFixed());
  return CANONICAL_DECIMAL_RE.test(canonical) ? canonical : escapeIntlStatementsCsvCell(raw);
}

interface CsvComparisonSpec {
  readonly label: string;
  readonly amounts: Readonly<Record<string, string>>;
  readonly variance?: StatementVarianceMap | null | undefined;
  readonly balanced?: boolean | undefined;
  readonly unmapped?: number | undefined;
}

function buildComparisonCells(
  lineKey: string,
  currentAmount: string,
  currency: string,
  spec: CsvComparisonSpec | null,
  unavailableLabel: string,
): readonly [string, string, string, string] {
  if (!spec) {
    return ['', '', '', ''];
  }
  const prior = Object.hasOwn(spec.amounts, lineKey) ? spec.amounts[lineKey]! : '0';
  const serverVariance =
    spec.variance && Object.hasOwn(spec.variance, lineKey) ? spec.variance[lineKey] : undefined;
  const lineVariance =
    serverVariance ??
    (parseStrictDecimal(currentAmount) && parseStrictDecimal(prior)
      ? computeFallbackLineVariance(currentAmount, prior, currency)
      : null);
  const deltaAmtCell = lineVariance
    ? formatIntlStatementsCsvDecimalCell(lineVariance.deltaVnd, currency)
    : escapeIntlStatementsCsvCell(unavailableLabel);
  const pctCell =
    lineVariance && lineVariance.deltaPct !== null
      ? formatIntlStatementsCsvDecimalCell(lineVariance.deltaPct, undefined, 2)
      : escapeIntlStatementsCsvCell(unavailableLabel);
  return [
    escapeIntlStatementsCsvCell(spec.label),
    formatIntlStatementsCsvDecimalCell(prior, currency),
    deltaAmtCell,
    pctCell,
  ];
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF comparative CSV containing:
 * - Report metadata summary rows
 * - Balance Sheet (with start-of-year comparative column and variance when present)
 * - Income Statement (with prior period and/or prior year comparative columns and variances when present)
 * - Direct Cash Flow Statement (when present, with prior year comparison and variance when present)
 * - Executive Financial Ratios Summary (all 6 exact decimal.js ratios with formula notes)
 */
export function buildInternationalStatementsCsv(
  input: BuildInternationalStatementsCsvInput,
): string {
  const { international, period, locale, labels, comparison, cashFlowLastYear, variance } = input;
  const isEn = locale === 'en';
  const currency = international.currency.trim().toUpperCase();
  const meta = ACCOUNTING_STANDARD_META[international.regime];
  const { balanceSheet: bs, incomeStatement: is, cashFlow: cf } = international;
  const compareMode: IntlStatementsCsvCompareMode = input.compareMode ?? 'both';
  const pickPair = (pair: { en: string; vi: string }) => (isEn ? pair.en : pair.vi);

  const bsComparison: CsvComparisonSpec | null = comparison?.startOfYear
    ? {
        label: labels.comparisonLabels.startOfYear,
        amounts: comparison.startOfYear.amounts,
        variance: variance?.b01StartOfYear,
        balanced: comparison.startOfYear.balanced,
        unmapped: comparison.startOfYear.unmapped,
      }
    : null;

  const showPrevious =
    Boolean(comparison?.previous) &&
    (compareMode === 'both' || compareMode === 'previous' || !comparison?.lastYear);
  const showLastYear =
    Boolean(comparison?.lastYear) &&
    (compareMode === 'both' || compareMode === 'last_year' || !comparison?.previous);

  const isComparisons: CsvComparisonSpec[] = [
    ...(showPrevious && comparison?.previous
      ? [
          {
            label: labels.comparisonLabels.priorPeriod,
            amounts: comparison.previous.amounts,
            variance: variance?.b02Previous,
            unmapped: comparison.previous.unmapped,
          },
        ]
      : []),
    ...(showLastYear && comparison?.lastYear
      ? [
          {
            label: labels.comparisonLabels.priorYear,
            amounts: comparison.lastYear.amounts,
            variance: variance?.b02LastYear,
            unmapped: comparison.lastYear.unmapped,
          },
        ]
      : []),
  ];

  const cfComparison: CsvComparisonSpec | null =
    cf && cashFlowLastYear
      ? {
          label: labels.comparisonLabels.cashFlowPriorYear ?? labels.comparisonLabels.priorYear,
          amounts: cashFlowLastYear.amounts,
          variance: variance?.b03LastYear,
        }
      : null;

  const hasAnyComparison =
    bsComparison !== null || isComparisons.length > 0 || cfComparison !== null;
  const hasSecondaryComparison = isComparisons.length > 1;

  const headerCells: string[] = [
    labels.headers.statement,
    labels.headers.section,
    labels.headers.lineCode,
    labels.headers.lineItem,
    labels.headers.accounts,
    labels.headers.unit,
    labels.headers.currentPeriod,
    ...(hasAnyComparison
      ? [
          labels.headers.priorPeriodLabel,
          labels.headers.priorAmount,
          labels.headers.varianceAmount,
          labels.headers.variancePct,
        ]
      : []),
    ...(hasSecondaryComparison
      ? [
          labels.headers.secondaryPeriodLabel,
          labels.headers.secondaryPriorAmount,
          labels.headers.secondaryVarianceAmount,
          labels.headers.secondaryVariancePct,
        ]
      : []),
    labels.headers.notes,
  ];

  const rows: string[] = [headerCells.map(escapeIntlStatementsCsvCell).join(',')];

  const emptyComparisonPadding = (): string[] => [
    ...(hasAnyComparison ? ['', '', '', ''] : []),
    ...(hasSecondaryComparison ? ['', '', '', ''] : []),
  ];

  const pushMetadataRow = (code: string, label: string, value: string): void => {
    rows.push(
      [
        escapeIntlStatementsCsvCell(labels.metadata.statement),
        escapeIntlStatementsCsvCell(labels.metadata.section),
        escapeIntlStatementsCsvCell(code),
        escapeIntlStatementsCsvCell(label),
        '',
        '',
        escapeIntlStatementsCsvCell(value),
        ...emptyComparisonPadding(),
        '',
      ].join(','),
    );
  };

  const pushStatementRow = (params: {
    statement: string;
    section: string;
    lineCode: string;
    lineItem: string;
    accounts?: readonly string[] | undefined;
    amount: string;
    primaryComparison?: CsvComparisonSpec | null | undefined;
    secondaryComparison?: CsvComparisonSpec | null | undefined;
    notes?: string | undefined;
  }): void => {
    const accountsText =
      params.accounts && params.accounts.length > 0 ? params.accounts.join('; ') : '';
    const primaryCells = hasAnyComparison
      ? buildComparisonCells(
          params.lineCode,
          params.amount,
          currency,
          params.primaryComparison ?? null,
          labels.unavailableLabel,
        )
      : [];
    const secondaryCells = hasSecondaryComparison
      ? buildComparisonCells(
          params.lineCode,
          params.amount,
          currency,
          params.secondaryComparison ?? null,
          labels.unavailableLabel,
        )
      : [];
    rows.push(
      [
        escapeIntlStatementsCsvCell(params.statement),
        escapeIntlStatementsCsvCell(params.section),
        escapeIntlStatementsCsvCell(params.lineCode),
        escapeIntlStatementsCsvCell(params.lineItem),
        escapeIntlStatementsCsvCell(accountsText),
        escapeIntlStatementsCsvCell(currency),
        formatIntlStatementsCsvDecimalCell(params.amount, currency),
        ...primaryCells,
        ...secondaryCells,
        escapeIntlStatementsCsvCell(params.notes ?? ''),
      ].join(','),
    );
  };

  const pushSectionRows = (params: {
    statement: string;
    section: IntlReportSectionOut;
    totalKey: string;
    includeTotal?: boolean | undefined;
    primaryComparison?: CsvComparisonSpec | null | undefined;
    secondaryComparison?: CsvComparisonSpec | null | undefined;
  }): void => {
    const sectionLabel = isEn ? params.section.labelEn : params.section.labelVi;
    for (const line of params.section.lines) {
      pushStatementRow({
        statement: params.statement,
        section: sectionLabel,
        lineCode: line.key,
        lineItem: isEn ? line.labelEn : line.labelVi,
        accounts: line.accountCodes,
        amount: line.amount,
        primaryComparison: params.primaryComparison,
        secondaryComparison: params.secondaryComparison,
      });
    }
    if (params.includeTotal !== false) {
      pushStatementRow({
        statement: params.statement,
        section: sectionLabel,
        lineCode: params.totalKey,
        lineItem: labels.sectionTotal(sectionLabel),
        amount: params.section.total,
        primaryComparison: params.primaryComparison,
        secondaryComparison: params.secondaryComparison,
      });
    }
  };

  const pushUnmappedRows = (statement: string, unmapped: readonly IntlUnmappedRowOut[]): void => {
    for (const u of unmapped) {
      const desc = [u.accountName, u.partyName].filter(Boolean).join(', ');
      pushStatementRow({
        statement,
        section: labels.sections.unmapped,
        lineCode: u.accountCode,
        lineItem: desc || u.accountCode,
        accounts: [u.accountCode],
        amount: u.amount,
      });
    }
  };

  // 1. Metadata rows
  if (input.orgName?.trim()) {
    pushMetadataRow('entity', labels.metadata.entity, input.orgName.trim());
  }
  pushMetadataRow('standard', labels.metadata.standard, meta.displayLabel);
  const periodRangeText = period.period
    ? `${period.period} (${period.from} - ${period.to})`
    : `${period.from} - ${period.to}`;
  pushMetadataRow('period', labels.metadata.period, periodRangeText);
  pushMetadataRow('currency', labels.metadata.currency, currency);
  pushMetadataRow(
    'balance_sheet_status',
    labels.metadata.balanceSheetStatus,
    bs.balanced
      ? labels.balanceStatus.balanced
      : labels.balanceStatus.outOfBalance(formatIntlStatementsCsvDecimalCell(bs.diff, currency)),
  );
  if (cf) {
    pushMetadataRow(
      'cash_flow_status',
      labels.metadata.cashFlowStatus,
      cf.balanced
        ? labels.balanceStatus.balanced
        : labels.balanceStatus.outOfBalance(formatIntlStatementsCsvDecimalCell(cf.diff, currency)),
    );
  }
  if (input.mixedCharts && labels.warnings?.mixedCharts) {
    pushMetadataRow('warning_mixed_charts', labels.metadata.warningLabel, labels.warnings.mixedCharts);
  }
  const activeComparisons: readonly CsvComparisonSpec[] = [
    ...(bsComparison ? [bsComparison] : []),
    ...isComparisons,
    ...(cfComparison ? [cfComparison] : []),
  ];
  for (const col of activeComparisons) {
    if (col.balanced === false && labels.warnings?.compareUnbalanced) {
      pushMetadataRow(
        'warning_compare_unbalanced',
        labels.metadata.warningLabel,
        labels.warnings.compareUnbalanced(col.label),
      );
    }
    if (col.unmapped !== undefined && col.unmapped > 0 && labels.warnings?.compareUnmapped) {
      pushMetadataRow(
        'warning_compare_unmapped',
        labels.metadata.warningLabel,
        labels.warnings.compareUnmapped(col.label, col.unmapped),
      );
    }
  }

  // 2. Balance Sheet
  const bsTitle = isEn ? bs.titleEn : bs.titleVi;
  pushSectionRows({
    statement: bsTitle,
    section: bs.currentAssets,
    totalKey: 'current_assets_total',
    primaryComparison: bsComparison,
  });
  pushSectionRows({
    statement: bsTitle,
    section: bs.nonCurrentAssets,
    totalKey: 'non_current_assets_total',
    primaryComparison: bsComparison,
  });
  pushStatementRow({
    statement: bsTitle,
    section: labels.sections.totals,
    lineCode: 'total_assets',
    lineItem: pickPair(bs.totalLabels.totalAssets),
    amount: bs.totalAssets,
    primaryComparison: bsComparison,
  });
  pushSectionRows({
    statement: bsTitle,
    section: bs.currentLiabilities,
    totalKey: 'current_liabilities_total',
    primaryComparison: bsComparison,
  });
  pushSectionRows({
    statement: bsTitle,
    section: bs.nonCurrentLiabilities,
    totalKey: 'non_current_liabilities_total',
    primaryComparison: bsComparison,
  });
  pushStatementRow({
    statement: bsTitle,
    section: labels.sections.totals,
    lineCode: 'total_liabilities',
    lineItem: pickPair(bs.totalLabels.totalLiabilities),
    amount: bs.totalLiabilities,
    primaryComparison: bsComparison,
  });
  pushSectionRows({
    statement: bsTitle,
    section: bs.equity,
    totalKey: 'total_equity',
    includeTotal: false,
    primaryComparison: bsComparison,
  });
  pushStatementRow({
    statement: bsTitle,
    section: labels.sections.totals,
    lineCode: 'total_equity',
    lineItem: pickPair(bs.totalLabels.totalEquity),
    amount: bs.totalEquity,
    primaryComparison: bsComparison,
  });
  pushStatementRow({
    statement: bsTitle,
    section: labels.sections.totals,
    lineCode: 'total_liabilities_and_equity',
    lineItem: pickPair(bs.totalLabels.totalLiabilitiesAndEquity),
    amount: bs.totalLiabilitiesAndEquity,
    primaryComparison: bsComparison,
  });
  pushUnmappedRows(bsTitle, bs.unmapped);

  // 3. Income Statement
  const isTitle = isEn ? is.titleEn : is.titleVi;
  const isPrimary = isComparisons[0] ?? null;
  const isSecondary = isComparisons[1] ?? null;
  for (const line of is.lines) {
    pushStatementRow({
      statement: isTitle,
      section: line.total ? labels.sections.totals : labels.sections.summary,
      lineCode: line.key,
      lineItem: isEn ? line.labelEn : line.labelVi,
      accounts: line.accountCodes,
      amount: line.amount,
      primaryComparison: isPrimary,
      secondaryComparison: isSecondary,
    });
  }
  pushUnmappedRows(isTitle, is.unmapped);

  // 4. Cash Flow Statement (Direct)
  if (cf) {
    const cfTitle = isEn ? cf.titleEn : cf.titleVi;
    const cfPrimary = hasSecondaryComparison ? null : cfComparison;
    const cfSecondary = hasSecondaryComparison ? cfComparison : null;
    pushSectionRows({
      statement: cfTitle,
      section: cf.operating,
      totalKey: 'operating_total',
      primaryComparison: cfPrimary,
      secondaryComparison: cfSecondary,
    });
    pushSectionRows({
      statement: cfTitle,
      section: cf.investing,
      totalKey: 'investing_total',
      primaryComparison: cfPrimary,
      secondaryComparison: cfSecondary,
    });
    pushSectionRows({
      statement: cfTitle,
      section: cf.financing,
      totalKey: 'financing_total',
      primaryComparison: cfPrimary,
      secondaryComparison: cfSecondary,
    });
    for (const line of cf.summaryLines) {
      pushStatementRow({
        statement: cfTitle,
        section: labels.sections.summary,
        lineCode: line.key,
        lineItem: isEn ? line.labelEn : line.labelVi,
        accounts: line.accountCodes,
        amount: line.amount,
        primaryComparison: cfPrimary,
        secondaryComparison: cfSecondary,
      });
    }
  }

  // 5. Financial Ratios Summary
  const ratios = computeInternationalFinancialRatios(international);
  for (const item of ratios.items) {
    const unit = item.kind === 'percent' ? '%' : item.kind === 'multiple' ? 'x' : currency;
    const valueCell =
      item.value !== null
        ? item.kind === 'currency'
          ? formatIntlStatementsCsvDecimalCell(item.value, currency)
          : formatIntlStatementsCsvDecimalCell(item.value, undefined, 2)
        : escapeIntlStatementsCsvCell(labels.unavailableLabel);
    const formulaNote = labels.ratioFormulas[item.key];
    const reasonNote = item.unavailableReason
      ? `${formulaNote} (${labels.unavailableReasonLabels[item.unavailableReason]})`
      : formulaNote;

    rows.push(
      [
        escapeIntlStatementsCsvCell(labels.sections.ratiosStatement),
        escapeIntlStatementsCsvCell(labels.sections.ratiosSection),
        escapeIntlStatementsCsvCell(item.key),
        escapeIntlStatementsCsvCell(labels.ratioNames[item.key]),
        '',
        escapeIntlStatementsCsvCell(unit),
        valueCell,
        ...emptyComparisonPadding(),
        escapeIntlStatementsCsvCell(reasonNote),
      ].join(','),
    );
  }

  return `${INTL_STATEMENTS_CSV_UTF8_BOM}${rows.join('\r\n')}\r\n`;
}

export function sanitizeIntlStatementsCsvFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = withoutInvisible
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

export function internationalStatementsCsvFilename(options: {
  readonly regime: InternationalAccountingRegime;
  readonly period: string;
  readonly orgSlug?: string | undefined;
  readonly orgName?: string | undefined;
}): string {
  const orgSegment = options.orgSlug
    ? sanitizeIntlStatementsCsvFilenameSegment(options.orgSlug, '')
    : options.orgName
      ? sanitizeIntlStatementsCsvFilenameSegment(options.orgName, '')
      : '';
  const regimeSegment = sanitizeIntlStatementsCsvFilenameSegment(options.regime, 'intl');
  const periodSegment = sanitizeIntlStatementsCsvFilenameSegment(options.period, 'period', 32);
  const parts = [orgSegment, 'financial-statements', regimeSegment, periodSegment].filter(
    (part) => part.length > 0,
  );
  return sanitizeDownloadFilename(`${parts.join('-')}.csv`);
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
 * Triggers a browser download for the UTF-8 BOM CSV with sanitized filename and deferred
 * URL.revokeObjectURL cleanup, revoking immediately if anchor creation or click fails.
 */
export function downloadInternationalStatementsCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeDownloadFilename(
    filename.trim().toLowerCase().endsWith('.csv') ? filename : `${filename}.csv`,
  );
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
    if (url !== null && clicked) {
      try {
        if (typeof setTimeout === 'function') {
          const urlToRevoke = url;
          setTimeout(() => {
            revokeObjectUrlSafely(urlToRevoke);
          }, INTL_STATEMENTS_CSV_REVOKE_DELAY_MS);
          revokeScheduled = true;
        }
      } catch {
        // Fall through to immediate revoke below.
      }
    }
    if (url !== null && !revokeScheduled) {
      revokeObjectUrlSafely(url);
    }
  }
}
