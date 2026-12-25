// SPDX-License-Identifier: AGPL-3.0-only
// Exact decimal.js Quarterly CFO Ratio Strip math (Net Profit Margin % + QoQ/YoY pp deltas,
// Cost-to-Revenue %, Cash-to-AP Liquidity ratio, Net Working Balance) and formula-safe
// UTF-8 BOM RFC 4180 CRLF Quarterly Comparative CSV export (#12787).
// Zero JS floating-point arithmetic, zero extra backend RPCs, and full spreadsheet formula
// neutralization across leading =, +, -, @, tab, CR, LF, whitespace, and invisible Unicode.
import {
  CURRENCY_MINOR_UNITS,
  INVISIBLE_PATTERN,
  type FinanceQuarterSummary,
  type QuarterSummaryFigure,
  type QuarterSummaryRow,
  type QuarterTrend,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const QUARTER_SUMMARY_CSV_UTF8_BOM = '\uFEFF';
export const QUARTER_SUMMARY_CSV_REVOKE_DELAY_MS = 10_000;
export const QUARTER_RATIO_UNAVAILABLE = '--';

export type QuarterRatioUnavailableReason =
  | 'zero_denominator'
  | 'negative_denominator'
  | 'missing_input';

export type QuarterDeltaDirection = 'up' | 'down' | 'flat';

export type CashToApStatus =
  | 'healthy'
  | 'adequate'
  | 'tight'
  | 'critical'
  | 'no_payables'
  | 'negative_payables'
  | 'unavailable';

export type CashToApTone = 'good' | 'neutral' | 'warning' | 'bad';

export interface QuarterNetProfitMarginRatio {
  /** (Profit / Revenue) * 100 rounded to 1 decimal, or null when revenue <= 0 or missing. */
  readonly currentPct: string | null;
  readonly previousPct: string | null;
  readonly lastYearPct: string | null;
  /** QoQ delta in percentage points (1 decimal), or null when either quarter lacks positive revenue. */
  readonly qoqDeltaPp: string | null;
  readonly qoqDirection: QuarterDeltaDirection | null;
  /** YoY delta in percentage points (1 decimal), or null when either quarter lacks positive revenue. */
  readonly yoyDeltaPp: string | null;
  readonly yoyDirection: QuarterDeltaDirection | null;
  readonly unavailableReason: QuarterRatioUnavailableReason | null;
}

export interface QuarterCostToRevenueRatio {
  /** (Costs / Revenue) * 100 rounded to 1 decimal, or null when revenue <= 0 or missing. */
  readonly currentPct: string | null;
  readonly previousPct: string | null;
  readonly lastYearPct: string | null;
  readonly qoqDeltaPp: string | null;
  readonly qoqDirection: QuarterDeltaDirection | null;
  readonly yoyDeltaPp: string | null;
  readonly yoyDirection: QuarterDeltaDirection | null;
  readonly exceedsRevenue: boolean;
  readonly unavailableReason: QuarterRatioUnavailableReason | null;
}

export interface QuarterCashToApRatio {
  /** Ending Cash / Ending Payables rounded to 2 decimals, or null when payables <= 0 or missing. */
  readonly currentRatio: string | null;
  readonly previousRatio: string | null;
  readonly lastYearRatio: string | null;
  readonly qoqDelta: string | null;
  readonly yoyDelta: string | null;
  readonly status: CashToApStatus;
  readonly tone: CashToApTone;
  readonly unavailableReason: QuarterRatioUnavailableReason | null;
}

export interface QuarterNetWorkingBalance {
  /** Ending Cash + Ending Receivables - Ending Payables quantized to currency minor units, or null if inputs missing. */
  readonly currentAmount: string | null;
  readonly previousAmount: string | null;
  readonly lastYearAmount: string | null;
  readonly qoqDeltaAmount: string | null;
  readonly yoyDeltaAmount: string | null;
  readonly sign: 'positive' | 'negative' | 'zero' | 'unavailable';
  readonly unavailableReason: QuarterRatioUnavailableReason | null;
}

export interface QuarterCfoRatios {
  readonly currency: string;
  readonly minorUnits: number;
  readonly netProfitMargin: QuarterNetProfitMarginRatio;
  readonly costToRevenue: QuarterCostToRevenueRatio;
  readonly cashToAp: QuarterCashToApRatio;
  readonly netWorkingBalance: QuarterNetWorkingBalance;
}

export interface QuarterSummaryCsvLabels {
  readonly headers: {
    readonly section: string;
    readonly metric: string;
    readonly unit: string;
    readonly currentQuarter: string;
    readonly previousQuarter: string;
    readonly qoqDelta: string;
    readonly qoqDeltaPct: string;
    readonly qoqTrend: string;
    readonly lastYearQuarter: string;
    readonly yoyDelta: string;
    readonly yoyDeltaPct: string;
    readonly yoyTrend: string;
    readonly notes: string;
  };
  readonly sections: {
    readonly metadata: string;
    readonly figures: string;
    readonly ratios: string;
    readonly status: string;
  };
  readonly metadata: {
    readonly quarter: string;
    readonly period: string;
    readonly currency: string;
    readonly books: string;
    readonly partialBasis: string;
    readonly unmappedAccounts: string;
  };
  readonly status: {
    readonly periodLock: string;
    readonly overdueReceivables: string;
    readonly vatReturn: string;
    readonly householdTax: string;
  };
  readonly units: {
    readonly percent: string;
    readonly ratio: string;
    readonly text: string;
  };
  readonly quarterLabel: string;
  readonly booksDescription: string;
  readonly partialBasisNote: string;
  readonly unmappedAccountsNote: string;
  readonly lockStatusText: string;
  readonly overdueStatusText: string;
  readonly vatStatusText: string | null;
  readonly vatNotesText: string | null;
  readonly householdTaxStatusText: string | null;
  readonly householdTaxNotesText: string | null;
  readonly rowName: (key: QuarterSummaryRow) => string;
  readonly trendLabel: (trend: QuarterTrend) => string;
  readonly cashStartNote: (amount: string) => string;
  readonly stockProvisionalNote: string;
  readonly stockNoLastYearNote: string;
  readonly stockBasisNote: string;
  readonly ratioNames: {
    readonly netProfitMargin: string;
    readonly costToRevenue: string;
    readonly cashToAp: string;
    readonly netWorkingBalance: string;
  };
  readonly ratioFormulas: {
    readonly netProfitMargin: string;
    readonly costToRevenue: string;
    readonly cashToAp: string;
    readonly netWorkingBalance: string;
  };
  readonly unavailableLabel: string;
  readonly unavailableReasonLabels: Readonly<Record<QuarterRatioUnavailableReason, string>>;
}

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const LIQUIDITY_HEALTHY = new Decimal('1.5');
const LIQUIDITY_ADEQUATE = new Decimal('1');
const LIQUIDITY_TIGHT = new Decimal('0.5');

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
const LEADING_INVISIBLE_CONTRACT_RE = new RegExp(`^(?:${INVISIBLE_PATTERN})+`, 'u');
const LEADING_FORMULA_MASK_RE =
  /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const LEADING_UNSAFE_DECIMAL_MASK_RE =
  /^[\t\r\n\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;

export function normalizeQuarterCurrency(currency: string | null | undefined): string {
  const trimmed = currency?.trim().toUpperCase();
  return trimmed && ISO_CURRENCY_RE.test(trimmed) ? trimmed : 'VND';
}

export function quarterCurrencyMinorUnits(currency: string | null | undefined): number {
  const code = normalizeQuarterCurrency(currency);
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 2;
}

function normalizeNegativeZero(fixed: string): string {
  return NEGATIVE_ZERO_RE.test(fixed) ? fixed.slice(1) : fixed;
}

/** Parses a strict finite decimal string into decimal.js, rejecting leading controls/invisibles or non-numeric input. */
export function parseStrictQuarterDecimal(raw: string | null | undefined): DecimalValue | null {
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

function formatFixedDecimal(value: DecimalValue, digits: number): string {
  const rounded = value.toDecimalPlaces(digits, Decimal.ROUND_HALF_UP);
  return normalizeNegativeZero(rounded.toFixed(digits));
}

/** Quantizes a decimal.js monetary amount to at least the currency's ISO 4217 minor units without losing precision. */
export function formatQuarterMinorUnitDecimal(value: DecimalValue, currency: string): string {
  const minDecimals = quarterCurrencyMinorUnits(currency);
  const places = Math.max(minDecimals, value.decimalPlaces());
  return normalizeNegativeZero(value.toFixed(places));
}

function deltaDirection(delta: DecimalValue): QuarterDeltaDirection {
  if (delta.isZero()) return 'flat';
  return delta.isPositive() ? 'up' : 'down';
}

function computeRoundedDivision(
  numeratorRaw: string | null | undefined,
  denominatorRaw: string | null | undefined,
  options: { readonly scaleBy100: boolean; readonly digits: number },
): { readonly value: string | null; readonly reason: QuarterRatioUnavailableReason | null } {
  const num = parseStrictQuarterDecimal(numeratorRaw);
  const denom = parseStrictQuarterDecimal(denominatorRaw);
  if (!num || !denom) {
    return { value: null, reason: 'missing_input' };
  }
  if (denom.isZero()) {
    return { value: null, reason: 'zero_denominator' };
  }
  if (denom.isNegative()) {
    return { value: null, reason: 'negative_denominator' };
  }
  const quotient = options.scaleBy100 ? num.div(denom).times(HUNDRED) : num.div(denom);
  if (!quotient.isFinite()) {
    return { value: null, reason: 'missing_input' };
  }
  return { value: formatFixedDecimal(quotient, options.digits), reason: null };
}

function computeRoundedDifference(
  currentStr: string | null,
  priorStr: string | null,
  digits: number,
): { readonly delta: string | null; readonly direction: QuarterDeltaDirection | null } {
  if (currentStr === null || priorStr === null) {
    return { delta: null, direction: null };
  }
  const current = parseStrictQuarterDecimal(currentStr);
  const prior = parseStrictQuarterDecimal(priorStr);
  if (!current || !prior) {
    return { delta: null, direction: null };
  }
  const diff = current.minus(prior).toDecimalPlaces(digits, Decimal.ROUND_HALF_UP);
  return {
    delta: normalizeNegativeZero(diff.toFixed(digits)),
    direction: deltaDirection(diff),
  };
}

function findFigure(
  figures: readonly QuarterSummaryFigure[],
  key: QuarterSummaryRow,
): QuarterSummaryFigure | undefined {
  return figures.find((item) => item.key === key);
}

function computeWorkingBalanceForBasis(
  cashRaw: string | null | undefined,
  receivablesRaw: string | null | undefined,
  payablesRaw: string | null | undefined,
  currency: string,
): { readonly amount: string | null; readonly decimal: DecimalValue | null } {
  const cash = parseStrictQuarterDecimal(cashRaw);
  const receivables = parseStrictQuarterDecimal(receivablesRaw);
  const payables = parseStrictQuarterDecimal(payablesRaw);
  if (!cash || !receivables || !payables) {
    return { amount: null, decimal: null };
  }
  const net = cash.plus(receivables).minus(payables);
  if (!net.isFinite()) {
    return { amount: null, decimal: null };
  }
  return {
    amount: formatQuarterMinorUnitDecimal(net, currency),
    decimal: net,
  };
}

/**
 * Computes all 4 deterministic decimal.js Quarterly CFO Review ratios from loaded FinanceQuarterSummary:
 * 1. Net Profit Margin % (+ QoQ and YoY pp deltas)
 * 2. Cost-to-Revenue % (+ QoQ and YoY pp deltas)
 * 3. Cash-to-AP Liquidity ratio (x)
 * 4. Net Working Balance (Cash + Receivables - Payables, in verified book currency)
 */
export function computeQuarterCfoRatios(
  data: Pick<FinanceQuarterSummary, 'figures'>,
  bookCurrency: string | null | undefined,
): QuarterCfoRatios {
  const currency = normalizeQuarterCurrency(bookCurrency);
  const minorUnits = quarterCurrencyMinorUnits(currency);

  const revenue = findFigure(data.figures, 'revenue');
  const costs = findFigure(data.figures, 'costs');
  const profit = findFigure(data.figures, 'profit');
  const cash = findFigure(data.figures, 'cash');
  const receivables = findFigure(data.figures, 'receivables');
  const payables = findFigure(data.figures, 'payables');

  // 1. Net Profit Margin % = (Profit / Revenue) * 100
  const npmCurrent = computeRoundedDivision(profit?.amount, revenue?.amount, {
    scaleBy100: true,
    digits: 1,
  });
  const npmPrevious = computeRoundedDivision(profit?.previous, revenue?.previous, {
    scaleBy100: true,
    digits: 1,
  });
  const npmLastYear = computeRoundedDivision(profit?.lastYear, revenue?.lastYear, {
    scaleBy100: true,
    digits: 1,
  });
  const npmQoq = computeRoundedDifference(npmCurrent.value, npmPrevious.value, 1);
  const npmYoy = computeRoundedDifference(npmCurrent.value, npmLastYear.value, 1);

  const netProfitMargin: QuarterNetProfitMarginRatio = {
    currentPct: npmCurrent.value,
    previousPct: npmPrevious.value,
    lastYearPct: npmLastYear.value,
    qoqDeltaPp: npmQoq.delta,
    qoqDirection: npmQoq.direction,
    yoyDeltaPp: npmYoy.delta,
    yoyDirection: npmYoy.direction,
    unavailableReason: npmCurrent.reason,
  };

  // 2. Cost-to-Revenue % = (Costs / Revenue) * 100
  const ctrCurrent = computeRoundedDivision(costs?.amount, revenue?.amount, {
    scaleBy100: true,
    digits: 1,
  });
  const ctrPrevious = computeRoundedDivision(costs?.previous, revenue?.previous, {
    scaleBy100: true,
    digits: 1,
  });
  const ctrLastYear = computeRoundedDivision(costs?.lastYear, revenue?.lastYear, {
    scaleBy100: true,
    digits: 1,
  });
  const ctrQoq = computeRoundedDifference(ctrCurrent.value, ctrPrevious.value, 1);
  const ctrYoy = computeRoundedDifference(ctrCurrent.value, ctrLastYear.value, 1);
  const costsDec = parseStrictQuarterDecimal(costs?.amount);
  const revenueDec = parseStrictQuarterDecimal(revenue?.amount);

  const costToRevenue: QuarterCostToRevenueRatio = {
    currentPct: ctrCurrent.value,
    previousPct: ctrPrevious.value,
    lastYearPct: ctrLastYear.value,
    qoqDeltaPp: ctrQoq.delta,
    qoqDirection: ctrQoq.direction,
    yoyDeltaPp: ctrYoy.delta,
    yoyDirection: ctrYoy.direction,
    exceedsRevenue:
      costsDec !== null && revenueDec !== null && revenueDec.gt(ZERO) && costsDec.gt(revenueDec),
    unavailableReason: ctrCurrent.reason,
  };

  // 3. Cash-to-AP Liquidity = Ending Cash / Ending Payables
  const liqCurrent = computeRoundedDivision(cash?.amount, payables?.amount, {
    scaleBy100: false,
    digits: 2,
  });
  const liqPrevious = computeRoundedDivision(cash?.previous, payables?.previous, {
    scaleBy100: false,
    digits: 2,
  });
  const liqLastYear = computeRoundedDivision(cash?.lastYear, payables?.lastYear, {
    scaleBy100: false,
    digits: 2,
  });
  const liqQoq = computeRoundedDifference(liqCurrent.value, liqPrevious.value, 2);
  const liqYoy = computeRoundedDifference(liqCurrent.value, liqLastYear.value, 2);

  let cashToApStatus: CashToApStatus;
  let cashToApTone: CashToApTone;
  const cashDec = parseStrictQuarterDecimal(cash?.amount);
  const payablesDec = parseStrictQuarterDecimal(payables?.amount);
  if (liqCurrent.value === null || !cashDec || !payablesDec || payablesDec.lte(ZERO)) {
    if (liqCurrent.reason === 'zero_denominator') {
      cashToApStatus = 'no_payables';
      cashToApTone = 'neutral';
    } else if (liqCurrent.reason === 'negative_denominator') {
      cashToApStatus = 'negative_payables';
      cashToApTone = 'warning';
    } else {
      cashToApStatus = 'unavailable';
      cashToApTone = 'neutral';
    }
  } else {
    // Compare unrounded exact decimals via multiplication so borderline values like 99.6 / 100
    // (which round to 1.00x for display) are never misclassified as fully covering payables.
    if (cashDec.gte(payablesDec.times(LIQUIDITY_HEALTHY))) {
      cashToApStatus = 'healthy';
      cashToApTone = 'good';
    } else if (cashDec.gte(payablesDec.times(LIQUIDITY_ADEQUATE))) {
      cashToApStatus = 'adequate';
      cashToApTone = 'neutral';
    } else if (cashDec.gte(payablesDec.times(LIQUIDITY_TIGHT))) {
      cashToApStatus = 'tight';
      cashToApTone = 'warning';
    } else {
      cashToApStatus = 'critical';
      cashToApTone = 'bad';
    }
  }

  const cashToAp: QuarterCashToApRatio = {
    currentRatio: liqCurrent.value,
    previousRatio: liqPrevious.value,
    lastYearRatio: liqLastYear.value,
    qoqDelta: liqQoq.delta,
    yoyDelta: liqYoy.delta,
    status: cashToApStatus,
    tone: cashToApTone,
    unavailableReason: liqCurrent.reason,
  };

  // 4. Net Working Balance = Ending Cash + Ending Receivables - Ending Payables
  const nwbCurrent = computeWorkingBalanceForBasis(
    cash?.amount,
    receivables?.amount,
    payables?.amount,
    currency,
  );
  const nwbPrevious = computeWorkingBalanceForBasis(
    cash?.previous,
    receivables?.previous,
    payables?.previous,
    currency,
  );
  const nwbLastYear = computeWorkingBalanceForBasis(
    cash?.lastYear,
    receivables?.lastYear,
    payables?.lastYear,
    currency,
  );
  const nwbQoqDelta =
    nwbCurrent.decimal && nwbPrevious.decimal
      ? formatQuarterMinorUnitDecimal(nwbCurrent.decimal.minus(nwbPrevious.decimal), currency)
      : null;
  const nwbYoyDelta =
    nwbCurrent.decimal && nwbLastYear.decimal
      ? formatQuarterMinorUnitDecimal(nwbCurrent.decimal.minus(nwbLastYear.decimal), currency)
      : null;

  const netWorkingBalance: QuarterNetWorkingBalance = {
    currentAmount: nwbCurrent.amount,
    previousAmount: nwbPrevious.amount,
    lastYearAmount: nwbLastYear.amount,
    qoqDeltaAmount: nwbQoqDelta,
    yoyDeltaAmount: nwbYoyDelta,
    sign:
      nwbCurrent.decimal === null
        ? 'unavailable'
        : nwbCurrent.decimal.isZero()
          ? 'zero'
          : nwbCurrent.decimal.isNegative()
            ? 'negative'
            : 'positive',
    unavailableReason: nwbCurrent.amount === null ? 'missing_input' : null,
  };

  return {
    currency,
    minorUnits,
    netProfitMargin,
    costToRevenue,
    cashToAp,
    netWorkingBalance,
  };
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
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, tab, CR, LF) both at index 0
 * and after leading whitespace, C0/C1 controls, zero-width/format chars, or invisible fillers.
 */
export function neutralizeQuarterSummaryCsvCell(raw: string | null | undefined): string {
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
 * Neutralizes formula payloads and always RFC 4180 quotes text cells so delimiters, quotes,
 * or embedded newlines can never split CSV columns.
 */
export function escapeQuarterSummaryCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeQuarterSummaryCsvCell(raw);
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats a numeric CSV cell using exact decimal.js with optional CURRENCY_MINOR_UNITS precision.
 * Any non-numeric, leading-control, or formula-like value falls back to formula-neutralized quoting.
 */
export function formatQuarterSummaryCsvDecimalCell(
  raw: string | null | undefined,
  options?: { readonly currency?: string | undefined; readonly minDecimals?: number | undefined },
): string {
  if (raw === null || raw === undefined || raw.trim() === '') return '';
  const dec = parseStrictQuarterDecimal(raw);
  if (!dec) {
    return escapeQuarterSummaryCsvCell(raw);
  }
  const canonical = options?.currency
    ? formatQuarterMinorUnitDecimal(dec, options.currency)
    : options?.minDecimals !== undefined
      ? normalizeNegativeZero(dec.toFixed(Math.max(options.minDecimals, dec.decimalPlaces())))
      : normalizeNegativeZero(dec.isZero() ? ZERO.toFixed(0) : dec.toFixed());
  return CANONICAL_DECIMAL_RE.test(canonical) ? canonical : escapeQuarterSummaryCsvCell(raw);
}

function computeFigureDeltaCells(
  currentRaw: string,
  basisRaw: string | null,
  currency: string,
  unavailableLabel: string,
): { readonly deltaCell: string; readonly pctCell: string } {
  if (basisRaw === null) {
    return {
      deltaCell: escapeQuarterSummaryCsvCell(unavailableLabel),
      pctCell: escapeQuarterSummaryCsvCell(unavailableLabel),
    };
  }
  const current = parseStrictQuarterDecimal(currentRaw);
  const basis = parseStrictQuarterDecimal(basisRaw);
  if (!current || !basis) {
    return {
      deltaCell: escapeQuarterSummaryCsvCell(unavailableLabel),
      pctCell: escapeQuarterSummaryCsvCell(unavailableLabel),
    };
  }
  const diff = current.minus(basis);
  const deltaCell = formatQuarterSummaryCsvDecimalCell(
    formatQuarterMinorUnitDecimal(diff, currency),
    { currency },
  );
  if (basis.lte(ZERO)) {
    return {
      deltaCell,
      pctCell: escapeQuarterSummaryCsvCell(unavailableLabel),
    };
  }
  const pct = diff.div(basis).times(HUNDRED);
  const pctCell = pct.isFinite()
    ? formatQuarterSummaryCsvDecimalCell(formatFixedDecimal(pct, 1), { minDecimals: 1 })
    : escapeQuarterSummaryCsvCell(unavailableLabel);
  return { deltaCell, pctCell };
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF Quarterly Comparative CSV containing:
 * - Period and book metadata (including partial-basis / unmapped caveats when present)
 * - All quarterly figures (current, prior quarter, QoQ delta & %, same quarter last year, YoY delta & %, trends)
 * - All 4 CFO ratios (current, prior, QoQ delta, prior-year, YoY delta, and formula explanations)
 * - Period lock, overdue sales invoices, and VAT or household tax status rows
 */
export function buildQuarterSummaryComparativeCsv(
  data: FinanceQuarterSummary,
  bookCurrency: string | null | undefined,
  labels: QuarterSummaryCsvLabels,
): string {
  const currency = normalizeQuarterCurrency(bookCurrency);
  const ratios = computeQuarterCfoRatios(data, currency);

  const headerRow = [
    labels.headers.section,
    labels.headers.metric,
    labels.headers.unit,
    labels.headers.currentQuarter,
    labels.headers.previousQuarter,
    labels.headers.qoqDelta,
    labels.headers.qoqDeltaPct,
    labels.headers.qoqTrend,
    labels.headers.lastYearQuarter,
    labels.headers.yoyDelta,
    labels.headers.yoyDeltaPct,
    labels.headers.yoyTrend,
    labels.headers.notes,
  ]
    .map(escapeQuarterSummaryCsvCell)
    .join(',');

  const rows: string[] = [headerRow];

  const pushTextRow = (
    section: string,
    metric: string,
    value: string,
    notes = '',
  ): void => {
    rows.push(
      [
        escapeQuarterSummaryCsvCell(section),
        escapeQuarterSummaryCsvCell(metric),
        escapeQuarterSummaryCsvCell(labels.units.text),
        escapeQuarterSummaryCsvCell(value),
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        escapeQuarterSummaryCsvCell(notes),
      ].join(','),
    );
  };

  // 1. Metadata section
  pushTextRow(labels.sections.metadata, labels.metadata.quarter, labels.quarterLabel, data.quarter);
  pushTextRow(labels.sections.metadata, labels.metadata.period, `${data.from} .. ${data.to}`);
  pushTextRow(labels.sections.metadata, labels.metadata.currency, currency);
  pushTextRow(labels.sections.metadata, labels.metadata.books, labels.booksDescription);
  if (data.partialBasis && !data.empty) {
    pushTextRow(labels.sections.metadata, labels.metadata.partialBasis, labels.partialBasisNote);
  }
  if (data.includesUnmapped) {
    pushTextRow(labels.sections.metadata, labels.metadata.unmappedAccounts, labels.unmappedAccountsNote);
  }

  // 2. Quarterly figures section
  for (const figure of data.figures) {
    const qoq = computeFigureDeltaCells(figure.amount, figure.previous, currency, labels.unavailableLabel);
    const yoy =
      figure.key === 'stock'
        ? {
            deltaCell: escapeQuarterSummaryCsvCell(labels.unavailableLabel),
            pctCell: escapeQuarterSummaryCsvCell(labels.unavailableLabel),
          }
        : computeFigureDeltaCells(figure.amount, figure.lastYear, currency, labels.unavailableLabel);

    const noteParts: string[] = [];
    if (figure.key === 'cash' && figure.previous !== null) {
      noteParts.push(labels.cashStartNote(figure.previous));
    }
    if (figure.key === 'stock') {
      if (data.stockProvisional === true) noteParts.push(labels.stockProvisionalNote);
      noteParts.push(labels.stockBasisNote);
    }

    rows.push(
      [
        escapeQuarterSummaryCsvCell(labels.sections.figures),
        escapeQuarterSummaryCsvCell(labels.rowName(figure.key)),
        escapeQuarterSummaryCsvCell(currency),
        formatQuarterSummaryCsvDecimalCell(figure.amount, { currency }),
        figure.previous !== null
          ? formatQuarterSummaryCsvDecimalCell(figure.previous, { currency })
          : escapeQuarterSummaryCsvCell(labels.unavailableLabel),
        qoq.deltaCell,
        qoq.pctCell,
        escapeQuarterSummaryCsvCell(labels.trendLabel(figure.vsPrevious)),
        figure.key === 'stock' || figure.lastYear === null
          ? escapeQuarterSummaryCsvCell(labels.unavailableLabel)
          : formatQuarterSummaryCsvDecimalCell(figure.lastYear, { currency }),
        yoy.deltaCell,
        yoy.pctCell,
        escapeQuarterSummaryCsvCell(
          figure.key === 'stock' ? labels.stockNoLastYearNote : labels.trendLabel(figure.vsLastYear),
        ),
        escapeQuarterSummaryCsvCell(noteParts.join(' ')),
      ].join(','),
    );
  }

  // 3. CFO ratios section
  const ratioNoteWithReason = (
    formula: string,
    reason: QuarterRatioUnavailableReason | null,
  ): string => (reason ? `${formula} (${labels.unavailableReasonLabels[reason]})` : formula);

  const pushRatioRow = (spec: {
    readonly name: string;
    readonly unit: string;
    readonly current: string | null;
    readonly previous: string | null;
    readonly qoqDelta: string | null;
    readonly lastYear: string | null;
    readonly yoyDelta: string | null;
    readonly formatOptions: { readonly currency?: string | undefined; readonly minDecimals?: number | undefined };
    readonly note: string;
  }): void => {
    const fmt = (val: string | null): string =>
      val !== null
        ? formatQuarterSummaryCsvDecimalCell(val, spec.formatOptions)
        : escapeQuarterSummaryCsvCell(labels.unavailableLabel);

    rows.push(
      [
        escapeQuarterSummaryCsvCell(labels.sections.ratios),
        escapeQuarterSummaryCsvCell(spec.name),
        escapeQuarterSummaryCsvCell(spec.unit),
        fmt(spec.current),
        fmt(spec.previous),
        fmt(spec.qoqDelta),
        '',
        '',
        fmt(spec.lastYear),
        fmt(spec.yoyDelta),
        '',
        '',
        escapeQuarterSummaryCsvCell(spec.note),
      ].join(','),
    );
  };

  pushRatioRow({
    name: labels.ratioNames.netProfitMargin,
    unit: labels.units.percent,
    current: ratios.netProfitMargin.currentPct,
    previous: ratios.netProfitMargin.previousPct,
    qoqDelta: ratios.netProfitMargin.qoqDeltaPp,
    lastYear: ratios.netProfitMargin.lastYearPct,
    yoyDelta: ratios.netProfitMargin.yoyDeltaPp,
    formatOptions: { minDecimals: 1 },
    note: ratioNoteWithReason(
      labels.ratioFormulas.netProfitMargin,
      ratios.netProfitMargin.unavailableReason,
    ),
  });

  pushRatioRow({
    name: labels.ratioNames.costToRevenue,
    unit: labels.units.percent,
    current: ratios.costToRevenue.currentPct,
    previous: ratios.costToRevenue.previousPct,
    qoqDelta: ratios.costToRevenue.qoqDeltaPp,
    lastYear: ratios.costToRevenue.lastYearPct,
    yoyDelta: ratios.costToRevenue.yoyDeltaPp,
    formatOptions: { minDecimals: 1 },
    note: ratioNoteWithReason(
      labels.ratioFormulas.costToRevenue,
      ratios.costToRevenue.unavailableReason,
    ),
  });

  pushRatioRow({
    name: labels.ratioNames.cashToAp,
    unit: labels.units.ratio,
    current: ratios.cashToAp.currentRatio,
    previous: ratios.cashToAp.previousRatio,
    qoqDelta: ratios.cashToAp.qoqDelta,
    lastYear: ratios.cashToAp.lastYearRatio,
    yoyDelta: ratios.cashToAp.yoyDelta,
    formatOptions: { minDecimals: 2 },
    note: ratioNoteWithReason(
      labels.ratioFormulas.cashToAp,
      ratios.cashToAp.unavailableReason,
    ),
  });

  pushRatioRow({
    name: labels.ratioNames.netWorkingBalance,
    unit: currency,
    current: ratios.netWorkingBalance.currentAmount,
    previous: ratios.netWorkingBalance.previousAmount,
    qoqDelta: ratios.netWorkingBalance.qoqDeltaAmount,
    lastYear: ratios.netWorkingBalance.lastYearAmount,
    yoyDelta: ratios.netWorkingBalance.yoyDeltaAmount,
    formatOptions: { currency },
    note: ratioNoteWithReason(
      labels.ratioFormulas.netWorkingBalance,
      ratios.netWorkingBalance.unavailableReason,
    ),
  });

  // 4. Period lock, overdue, and tax status section
  pushTextRow(labels.sections.status, labels.status.periodLock, labels.lockStatusText);
  pushTextRow(labels.sections.status, labels.status.overdueReceivables, labels.overdueStatusText);
  if (labels.vatStatusText !== null) {
    pushTextRow(
      labels.sections.status,
      labels.status.vatReturn,
      labels.vatStatusText,
      labels.vatNotesText ?? '',
    );
  }
  if (labels.householdTaxStatusText !== null) {
    pushTextRow(
      labels.sections.status,
      labels.status.householdTax,
      labels.householdTaxStatusText,
      labels.householdTaxNotesText ?? '',
    );
  }

  return `${QUARTER_SUMMARY_CSV_UTF8_BOM}${rows.join('\r\n')}\r\n`;
}

export function sanitizeQuarterSummaryCsvFilenameSegment(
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

export function quarterSummaryCsvFilename(options: {
  readonly orgSlug?: string | undefined;
  readonly quarter: string;
}): string {
  const orgSegment = options.orgSlug
    ? sanitizeQuarterSummaryCsvFilenameSegment(options.orgSlug, '')
    : '';
  const quarterSegment = sanitizeQuarterSummaryCsvFilenameSegment(options.quarter, 'quarter', 24);
  const parts = [orgSegment, 'quarter-summary', quarterSegment].filter((part) => part.length > 0);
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
export function downloadQuarterSummaryCsv(filename: string, csvContent: string): boolean {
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
          }, QUARTER_SUMMARY_CSV_REVOKE_DELAY_MS);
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
