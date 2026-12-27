// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Executive Runway, Net Burn-Rate, Pre-Tax Profit Margin, and Quick Liquidity Coverage
// calculation engine plus formula-safe UTF-8 BOM RFC 4180 CRLF Snapshot CSV export (#12739).
// Uses decimal.js (@ludy/l10n-vn) and CURRENCY_MINOR_UNITS exclusively (zero JS floating-point money math).
import { CURRENCY_MINOR_UNITS, type FinanceOverview, type OverviewMonth } from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const EXECUTIVE_KPI_CSV_UTF8_BOM = '\uFEFF';
export const EXECUTIVE_KPI_CSV_REVOKE_DELAY_MS = 1000;
export const EXECUTIVE_KPI_MIN_HISTORY_PERIODS = 2;

export const EXECUTIVE_KPI_WINDOWS = [3, 6] as const;
export type ExecutiveKpiWindowMonths = (typeof EXECUTIVE_KPI_WINDOWS)[number];

export type RunwayBurningTone = 'critical' | 'warning' | 'healthy';
export type RunwayTone = RunwayBurningTone | 'positive' | 'neutral';
export type NetBurnStatus = 'burning' | 'generating' | 'break_even' | 'insufficient_history';
export type MarginDeltaDirection = 'up' | 'down' | 'flat';
export type LiquidityStatus = 'healthy' | 'adequate' | 'tight' | 'critical' | 'no_payables' | 'negative_payables';
export type LiquidityTone = 'good' | 'neutral' | 'warning' | 'bad';

interface ExecutiveRunwayKpiBase {
  /** Cash & bank balance used as the runway numerator, quantized to currency minor units. */
  cashBalance: string;
  /** Count of completed months with non-zero activity inside the selected trailing window. */
  activePeriods: number;
  /** Count of completed months in the effective trailing span (from first active month to latest completed month in window). */
  spanPeriods: number;
  windowMonths: ExecutiveKpiWindowMonths;
}

export type ExecutiveRunwayKpi =
  | (ExecutiveRunwayKpiBase & {
      status: 'burning';
      tone: RunwayBurningTone;
      /** Estimated runway in months rounded to 1 decimal place when trailing operating P&L is negative. */
      months: string;
    })
  | (ExecutiveRunwayKpiBase & {
      status: 'cash_positive';
      /** Positive when cash > 0; warning when cash <= 0 despite non-negative trailing accrual P&L. */
      tone: 'positive' | 'warning';
      months: null;
    })
  | (ExecutiveRunwayKpiBase & {
      status: 'insufficient_history';
      tone: 'neutral';
      months: null;
    });

export interface ExecutiveNetBurnKpi {
  status: NetBurnStatus;
  /** Signed average monthly net flow (negative = burn, positive = generation), quantized to minor units; null if sparse history. */
  averageMonthlyNetFlow: string | null;
  /** Absolute average monthly cash burn magnitude when burning, or zero string when generating/break-even; null if sparse history. */
  averageMonthlyBurn: string | null;
  /** Trailing total net flow across the effective span, quantized to minor units; null if sparse history. */
  totalNetFlow: string | null;
  activePeriods: number;
  spanPeriods: number;
  windowMonths: ExecutiveKpiWindowMonths;
}

export interface ExecutiveProfitMarginKpi {
  /** Latest month pre-tax profit margin in percent (1 decimal), or null when revenue <= 0 or missing. */
  marginPct: string | null;
  /** Preceding month pre-tax profit margin in percent (1 decimal), or null when prior revenue <= 0 or missing. */
  previousMarginPct: string | null;
  /** Month-over-month margin delta in percentage points (1 decimal), or null when either month lacks positive revenue. */
  momDeltaPp: string | null;
  momDirection: MarginDeltaDirection | null;
  latestMonth: string | null;
  previousMonth: string | null;
  latestRevenue: string;
  latestProfit: string;
  /** True when the latest month exists with non-positive revenue (0 or negative reversal). */
  nonPositiveRevenue: boolean;
}

export interface ExecutiveQuickLiquidityKpi {
  /** (Cash + Accounts Receivable) / Accounts Payable rounded to 2 decimals, or null when AP <= 0. */
  ratio: string | null;
  status: LiquidityStatus;
  tone: LiquidityTone;
  /** Cash + Accounts Receivable quantized to currency minor units. */
  quickAssets: string;
  cashBalance: string;
  receivables: string;
  payables: string;
}

export interface ExecutiveKpiSnapshot {
  currency: string;
  minorUnits: number;
  from: string;
  to: string;
  windowMonths: ExecutiveKpiWindowMonths;
  /** YYYY-MM of the unfinished month excluded from monthly burn/margin math when `to` is mid-month, or null when `to` is month-end. */
  excludedPartialMonth: string | null;
  runway: ExecutiveRunwayKpi;
  netBurn: ExecutiveNetBurnKpi;
  profitMargin: ExecutiveProfitMarginKpi;
  quickLiquidity: ExecutiveQuickLiquidityKpi;
  unmappedCount: number;
  mixedCharts: boolean;
}

export interface ExecutiveKpiCsvRowDisplay {
  runwayValue: string;
  runwayStatus: string;
  netBurnValue: string;
  netBurnStatus: string;
  profitMarginValue: string;
  profitMarginStatus: string;
  profitMarginDeltaValue: string;
  profitMarginDeltaStatus: string;
  quickLiquidityValue: string;
  quickLiquidityStatus: string;
  cashBalanceDisplay: string;
  receivablesDisplay: string;
  payablesDisplay: string;
  latestRevenueDisplay: string;
  latestProfitDisplay: string;
}

export interface ExecutiveKpiCsvLabels {
  headers: {
    periodFrom: string;
    periodTo: string;
    trailingWindow: string;
    currency: string;
    metric: string;
    numericValue: string;
    unit: string;
    displayValue: string;
    status: string;
    formula: string;
  };
  trailingWindowLabel: string;
  units: {
    months: string;
    currencyPerMonth: string;
    percent: string;
    percentagePoints: string;
    ratio: string;
    currency: string;
  };
  metrics: {
    runway: string;
    netBurn: string;
    profitMargin: string;
    profitMarginDelta: string;
    quickLiquidity: string;
    cashBalance: string;
    receivables: string;
    payables: string;
    latestRevenue: string;
    latestProfit: string;
    caveatUnmapped: string;
    caveatMixedCharts: string;
  };
  formulas: {
    runway: string;
    netBurn: string;
    profitMargin: string;
    profitMarginDelta: string;
    quickLiquidity: string;
    cashBalance: string;
    receivables: string;
    payables: string;
    latestRevenue: string;
    latestProfit: string;
  };
  supportingStatus: string;
  caveatUnmappedNote: string;
  caveatMixedChartsNote: string;
}

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const RUNWAY_CRITICAL_MONTHS = new Decimal(3);
const RUNWAY_WARNING_MONTHS = new Decimal(6);
const LIQUIDITY_HEALTHY_RATIO = new Decimal('1.5');
const LIQUIDITY_ADEQUATE_RATIO = new Decimal('1');
const LIQUIDITY_TIGHT_RATIO = new Decimal('0.5');

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const PARSEABLE_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SAFE_SIGNED_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const SAFE_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const SAFE_LOCAL_DATE_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/**
 * Returns the YYYY-MM of `toDate` when `toDate` falls strictly before the last calendar day
 * of its month (so that month is still in progress and must not be averaged as a full month).
 * Returns null when `toDate` is on the final day of its month (or unparseable).
 */
export function partialMonthOfDate(toDate: string): string | null {
  const match = SAFE_LOCAL_DATE_RE.exec(toDate);
  if (!match) return null;
  const year = Number(match[1]);
  const monthNum = Number(match[2]);
  const day = Number(match[3]);
  const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  return day < lastDay ? `${match[1]}-${match[2]}` : null;
}

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const SINGLE_INVISIBLE_OR_SPACE_RE =
  /^[\s\p{Cf}\p{Cc}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]$/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;

export function normalizeExecutiveCurrency(currency: string | null | undefined): string {
  const trimmed = currency?.trim().toUpperCase();
  return trimmed && ISO_CURRENCY_RE.test(trimmed) ? trimmed : 'VND';
}

export function minorUnitsForExecutiveCurrency(currency: string | null | undefined): number {
  const normalized = normalizeExecutiveCurrency(currency);
  return CURRENCY_MINOR_UNITS[normalized] ?? 2;
}

function parseFiniteDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !PARSEABLE_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function canonicalFixed(dec: DecimalValue, digits: number): string {
  const rounded = dec.toDecimalPlaces(digits, Decimal.ROUND_HALF_UP);
  if (rounded.isZero()) {
    return digits > 0 ? ZERO.toFixed(digits) : '0';
  }
  return rounded.toFixed(digits);
}

function canonicalDecimalString(dec: DecimalValue): string {
  return dec.isZero() ? '0' : dec.toFixed();
}

function sortValidMonths(months: readonly OverviewMonth[]): OverviewMonth[] {
  return [...months]
    .filter((entry) => SAFE_MONTH_RE.test(entry.month))
    .sort((a, b) => a.month.localeCompare(b.month));
}

function hasMonthActivity(month: OverviewMonth): boolean {
  const rev = parseFiniteDecimal(month.revenue);
  const costs = parseFiniteDecimal(month.costs);
  const profit = parseFiniteDecimal(month.profit);
  return Boolean(
    (rev !== null && !rev.isZero()) ||
      (costs !== null && !costs.isZero()) ||
      (profit !== null && !profit.isZero()),
  );
}

/**
 * Computes all four Executive Cockpit KPIs strictly with decimal.js from existing FinanceOverview data:
 * 1. Cash Runway (months when burning, positive cash generation when non-negative, or sparse-history fallback < 2 periods)
 * 2. Trailing 3-6 month average Monthly Net Burn / Cash Generation quantized to CURRENCY_MINOR_UNITS
 * 3. Pre-Tax Profit Margin (%) and MoM delta (pp), returning null when revenue <= 0
 * 4. Quick Liquidity Coverage ratio = (Cash + AR) / AP, returning null when AP <= 0
 */
export function computeExecutiveKpis(
  overview: Pick<
    FinanceOverview,
    'from' | 'to' | 'cash' | 'receivables' | 'payables' | 'months' | 'unmapped' | 'mixedCharts'
  >,
  options: {
    currency?: string | null | undefined;
    windowMonths?: ExecutiveKpiWindowMonths | undefined;
  } = {},
): ExecutiveKpiSnapshot {
  const currency = normalizeExecutiveCurrency(options.currency);
  const minorUnits = minorUnitsForExecutiveCurrency(currency);
  const windowMonths: ExecutiveKpiWindowMonths = options.windowMonths === 3 ? 3 : 6;

  const cashDec = parseFiniteDecimal(overview.cash.amount) ?? ZERO;
  const arDec = parseFiniteDecimal(overview.receivables.amount) ?? ZERO;
  const apDec = parseFiniteDecimal(overview.payables.amount) ?? ZERO;
  const cashBalanceStr = canonicalFixed(cashDec, minorUnits);
  const arStr = canonicalFixed(arDec, minorUnits);
  const apStr = canonicalFixed(apDec, minorUnits);

  const sortedMonths = sortValidMonths(overview.months);
  const partialMonth = partialMonthOfDate(overview.to);
  const hasPartialMonthInSeries =
    partialMonth !== null && sortedMonths.some((entry) => entry.month === partialMonth);
  const excludedPartialMonth = hasPartialMonthInSeries ? partialMonth : null;
  const completedMonths =
    excludedPartialMonth !== null
      ? sortedMonths.filter((entry) => entry.month !== excludedPartialMonth)
      : sortedMonths;

  const windowSlice = completedMonths.slice(-windowMonths);
  const activeFlags = windowSlice.map(hasMonthActivity);
  const activePeriods = activeFlags.filter(Boolean).length;
  const firstActiveIdx = activeFlags.indexOf(true);
  const effectiveMonths = firstActiveIdx >= 0 ? windowSlice.slice(firstActiveIdx) : [];
  const spanPeriods = effectiveMonths.length;

  let runway: ExecutiveRunwayKpi;
  let netBurn: ExecutiveNetBurnKpi;

  if (activePeriods < EXECUTIVE_KPI_MIN_HISTORY_PERIODS || spanPeriods < EXECUTIVE_KPI_MIN_HISTORY_PERIODS) {
    runway = {
      status: 'insufficient_history',
      tone: 'neutral',
      months: null,
      cashBalance: cashBalanceStr,
      activePeriods,
      spanPeriods,
      windowMonths,
    };
    netBurn = {
      status: 'insufficient_history',
      averageMonthlyNetFlow: null,
      averageMonthlyBurn: null,
      totalNetFlow: null,
      activePeriods,
      spanPeriods,
      windowMonths,
    };
  } else {
    let totalNetFlow = ZERO;
    for (const m of effectiveMonths) {
      totalNetFlow = totalNetFlow.plus(parseFiniteDecimal(m.profit) ?? ZERO);
    }
    const rawAvgNetFlow = totalNetFlow.div(spanPeriods);
    const quantizedAvg = rawAvgNetFlow.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
    const avgNetFlowStr = canonicalFixed(quantizedAvg, minorUnits);
    const totalNetFlowStr = canonicalFixed(totalNetFlow, minorUnits);

    // Use lt(ZERO) rather than isNegative(): in decimal.js, Decimal(-0).isNegative() is true
    // even when a sub-minor-unit loss rounds to zero.
    if (quantizedAvg.lt(ZERO)) {
      const burnAbs = quantizedAvg.abs();
      const rawRunway = cashDec.lte(ZERO) ? ZERO : cashDec.div(rawAvgNetFlow.abs());
      const runwayRounded = rawRunway.toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
      const runwayStr = canonicalFixed(runwayRounded, 1);
      const tone: RunwayBurningTone = runwayRounded.lt(RUNWAY_CRITICAL_MONTHS)
        ? 'critical'
        : runwayRounded.lt(RUNWAY_WARNING_MONTHS)
          ? 'warning'
          : 'healthy';

      runway = {
        status: 'burning',
        tone,
        months: runwayStr,
        cashBalance: cashBalanceStr,
        activePeriods,
        spanPeriods,
        windowMonths,
      };
      netBurn = {
        status: 'burning',
        averageMonthlyNetFlow: avgNetFlowStr,
        averageMonthlyBurn: canonicalFixed(burnAbs, minorUnits),
        totalNetFlow: totalNetFlowStr,
        activePeriods,
        spanPeriods,
        windowMonths,
      };
    } else {
      runway = {
        status: 'cash_positive',
        tone: cashDec.gt(ZERO) ? 'positive' : 'warning',
        months: null,
        cashBalance: cashBalanceStr,
        activePeriods,
        spanPeriods,
        windowMonths,
      };
      netBurn = {
        status: quantizedAvg.isZero() ? 'break_even' : 'generating',
        averageMonthlyNetFlow: avgNetFlowStr,
        averageMonthlyBurn: canonicalFixed(ZERO, minorUnits),
        totalNetFlow: totalNetFlowStr,
        activePeriods,
        spanPeriods,
        windowMonths,
      };
    }
  }

  // Pre-Tax Profit Margin (%) and MoM delta (pp) from latest two completed months in overview.months.
  const latestMonthObj = completedMonths[completedMonths.length - 1];
  const previousMonthObj = completedMonths.length >= 2 ? completedMonths[completedMonths.length - 2] : undefined;

  const latestRevDec = parseFiniteDecimal(latestMonthObj?.revenue) ?? ZERO;
  const latestProfitDec = parseFiniteDecimal(latestMonthObj?.profit) ?? ZERO;
  const prevRevDec = parseFiniteDecimal(previousMonthObj?.revenue) ?? ZERO;
  const prevProfitDec = parseFiniteDecimal(previousMonthObj?.profit) ?? ZERO;

  const latestMarginRaw =
    latestMonthObj !== undefined && latestRevDec.gt(ZERO)
      ? latestProfitDec.div(latestRevDec).mul(HUNDRED)
      : null;
  const previousMarginRaw =
    previousMonthObj !== undefined && prevRevDec.gt(ZERO)
      ? prevProfitDec.div(prevRevDec).mul(HUNDRED)
      : null;

  const marginPct = latestMarginRaw !== null ? canonicalFixed(latestMarginRaw, 1) : null;
  const previousMarginPct = previousMarginRaw !== null ? canonicalFixed(previousMarginRaw, 1) : null;

  let momDeltaPp: string | null = null;
  let momDirection: MarginDeltaDirection | null = null;
  if (latestMarginRaw !== null && previousMarginRaw !== null) {
    const rawDelta = latestMarginRaw.minus(previousMarginRaw);
    const roundedDelta = rawDelta.toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
    momDeltaPp = canonicalFixed(roundedDelta, 1);
    momDirection = roundedDelta.gt(ZERO) ? 'up' : roundedDelta.lt(ZERO) ? 'down' : 'flat';
  }

  const profitMargin: ExecutiveProfitMarginKpi = {
    marginPct,
    previousMarginPct,
    momDeltaPp,
    momDirection,
    latestMonth: latestMonthObj?.month ?? null,
    previousMonth: previousMonthObj?.month ?? null,
    latestRevenue: canonicalFixed(latestRevDec, minorUnits),
    latestProfit: canonicalFixed(latestProfitDec, minorUnits),
    nonPositiveRevenue: latestMonthObj !== undefined && latestRevDec.lte(ZERO),
  };

  // Quick Liquidity Coverage: (Cash + AR) / AP.
  const quickAssetsDec = cashDec.plus(arDec);
  const quickAssetsStr = canonicalFixed(quickAssetsDec, minorUnits);

  let quickLiquidity: ExecutiveQuickLiquidityKpi;
  if (apDec.lte(ZERO)) {
    quickLiquidity = {
      ratio: null,
      status: apDec.isZero() ? 'no_payables' : 'negative_payables',
      tone: 'neutral',
      quickAssets: quickAssetsStr,
      cashBalance: cashBalanceStr,
      receivables: arStr,
      payables: apStr,
    };
  } else {
    const rawRatio = quickAssetsDec.div(apDec);
    const roundedRatio = rawRatio.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const status: LiquidityStatus = roundedRatio.gte(LIQUIDITY_HEALTHY_RATIO)
      ? 'healthy'
      : roundedRatio.gte(LIQUIDITY_ADEQUATE_RATIO)
        ? 'adequate'
        : roundedRatio.gte(LIQUIDITY_TIGHT_RATIO)
          ? 'tight'
          : 'critical';
    const tone: LiquidityTone =
      status === 'healthy'
        ? 'good'
        : status === 'adequate'
          ? 'neutral'
          : status === 'tight'
            ? 'warning'
            : 'bad';
    quickLiquidity = {
      ratio: canonicalFixed(roundedRatio, 2),
      status,
      tone,
      quickAssets: quickAssetsStr,
      cashBalance: cashBalanceStr,
      receivables: arStr,
      payables: apStr,
    };
  }

  return {
    currency,
    minorUnits,
    from: overview.from,
    to: overview.to,
    windowMonths,
    excludedPartialMonth,
    runway,
    netBurn,
    profitMargin,
    quickLiquidity,
    unmappedCount: overview.unmapped,
    mixedCharts: overview.mixedCharts === true,
  };
}

// ---------------------------------------------------------------------------
// Formula-Safe UTF-8 BOM RFC 4180 CRLF Snapshot CSV Builder & Safe Download
// ---------------------------------------------------------------------------

function stripLeadingNonTriggerInvisible(raw: string): string {
  let offset = 0;
  for (const ch of raw) {
    if (ch === '\t' || ch === '\r' || ch === '\n') break;
    if (!SINGLE_INVISIBLE_OR_SPACE_RE.test(ch)) break;
    offset += ch.length;
  }
  return offset === 0 ? raw : raw.slice(offset);
}

/**
 * Neutralizes spreadsheet formula triggers (=, +, -, @, \t, \r, \n) at index 0
 * and after any leading whitespace or invisible Unicode control/format/filler/tag prefixes.
 */
export function neutralizeExecutiveCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(stripLeadingNonTriggerInvisible(raw)) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/** Formula-neutralizes and RFC 4180 quotes every text CSV cell. */
export function escapeExecutiveCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeExecutiveCsvFormula(raw ?? '');
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * Formats a numeric cell as a canonical decimal.js string (zero JS float math).
 * Any cell with leading whitespace, invisible Unicode characters, non-numeric text,
 * or formula triggers falls back to formula-neutralized RFC 4180 escaping.
 */
export function formatExecutiveCsvDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw === '') return '';
  if (raw !== raw.trim() || LEADING_WHITESPACE_AND_INVISIBLE_RE.test(raw)) {
    return escapeExecutiveCsvCell(raw);
  }
  if (!PARSEABLE_DECIMAL_RE.test(raw)) {
    return escapeExecutiveCsvCell(raw);
  }
  const dec = parseFiniteDecimal(raw);
  if (!dec) {
    return escapeExecutiveCsvCell(raw);
  }
  const canonical = canonicalDecimalString(dec);
  return SAFE_SIGNED_DECIMAL_RE.test(canonical) ? canonical : escapeExecutiveCsvCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF Snapshot CSV of the Executive KPI Cockpit
 * in the active org book currency, including supporting balance/flow rows and data caveats.
 */
export function buildExecutiveKpiSnapshotCsv(
  snapshot: ExecutiveKpiSnapshot,
  display: ExecutiveKpiCsvRowDisplay,
  labels: ExecutiveKpiCsvLabels,
): string {
  const headerCells = [
    labels.headers.periodFrom,
    labels.headers.periodTo,
    labels.headers.trailingWindow,
    labels.headers.currency,
    labels.headers.metric,
    labels.headers.numericValue,
    labels.headers.unit,
    labels.headers.displayValue,
    labels.headers.status,
    labels.headers.formula,
  ];
  const lines: string[] = [headerCells.map(escapeExecutiveCsvCell).join(',')];

  const pushRow = (
    metric: string,
    numericValue: string | null,
    unit: string,
    displayValue: string,
    status: string,
    formula: string,
  ): void => {
    lines.push(
      [
        escapeExecutiveCsvCell(snapshot.from),
        escapeExecutiveCsvCell(snapshot.to),
        escapeExecutiveCsvCell(labels.trailingWindowLabel),
        escapeExecutiveCsvCell(snapshot.currency),
        escapeExecutiveCsvCell(metric),
        formatExecutiveCsvDecimalCell(numericValue),
        escapeExecutiveCsvCell(unit),
        escapeExecutiveCsvCell(displayValue),
        escapeExecutiveCsvCell(status),
        escapeExecutiveCsvCell(formula),
      ].join(','),
    );
  };

  pushRow(
    labels.metrics.runway,
    snapshot.runway.months,
    labels.units.months,
    display.runwayValue,
    display.runwayStatus,
    labels.formulas.runway,
  );
  pushRow(
    labels.metrics.netBurn,
    snapshot.netBurn.averageMonthlyNetFlow,
    labels.units.currencyPerMonth,
    display.netBurnValue,
    display.netBurnStatus,
    labels.formulas.netBurn,
  );
  pushRow(
    labels.metrics.profitMargin,
    snapshot.profitMargin.marginPct,
    labels.units.percent,
    display.profitMarginValue,
    display.profitMarginStatus,
    labels.formulas.profitMargin,
  );
  pushRow(
    labels.metrics.profitMarginDelta,
    snapshot.profitMargin.momDeltaPp,
    labels.units.percentagePoints,
    display.profitMarginDeltaValue,
    display.profitMarginDeltaStatus,
    labels.formulas.profitMarginDelta,
  );
  pushRow(
    labels.metrics.quickLiquidity,
    snapshot.quickLiquidity.ratio,
    labels.units.ratio,
    display.quickLiquidityValue,
    display.quickLiquidityStatus,
    labels.formulas.quickLiquidity,
  );

  // Supporting balance and latest-month inputs for auditability.
  pushRow(
    labels.metrics.cashBalance,
    snapshot.quickLiquidity.cashBalance,
    labels.units.currency,
    display.cashBalanceDisplay,
    labels.supportingStatus,
    labels.formulas.cashBalance,
  );
  pushRow(
    labels.metrics.receivables,
    snapshot.quickLiquidity.receivables,
    labels.units.currency,
    display.receivablesDisplay,
    labels.supportingStatus,
    labels.formulas.receivables,
  );
  pushRow(
    labels.metrics.payables,
    snapshot.quickLiquidity.payables,
    labels.units.currency,
    display.payablesDisplay,
    labels.supportingStatus,
    labels.formulas.payables,
  );
  pushRow(
    labels.metrics.latestRevenue,
    snapshot.profitMargin.latestRevenue,
    labels.units.currency,
    display.latestRevenueDisplay,
    labels.supportingStatus,
    labels.formulas.latestRevenue,
  );
  pushRow(
    labels.metrics.latestProfit,
    snapshot.profitMargin.latestProfit,
    labels.units.currency,
    display.latestProfitDisplay,
    labels.supportingStatus,
    labels.formulas.latestProfit,
  );

  if (snapshot.unmappedCount > 0) {
    pushRow(
      labels.metrics.caveatUnmapped,
      String(snapshot.unmappedCount),
      '',
      String(snapshot.unmappedCount),
      labels.caveatUnmappedNote,
      '',
    );
  }
  if (snapshot.mixedCharts) {
    pushRow(
      labels.metrics.caveatMixedCharts,
      null,
      '',
      'true',
      labels.caveatMixedChartsNote,
      '',
    );
  }

  return `${EXECUTIVE_KPI_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeFilenameSegment(raw: string | null | undefined, fallback: string, maxLength = 48): string {
  const cleaned = (raw ?? '')
    .replace(INVISIBLE_FILENAME_CHARS_RE, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeExecutiveCsvFilename(
  rawFilename: string,
  fallbackBase = 'executive-kpi-snapshot',
): string {
  const withoutExt = rawFilename
    .replace(INVISIBLE_FILENAME_CHARS_RE, '')
    .trim()
    .replace(/\.csv[\s\p{Cc}\p{Cf}]*$/iu, '');
  const base = sanitizeFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

export function executiveKpiCsvFilename(params: {
  orgSlug?: string | null | undefined;
  from: string;
  to: string;
  windowMonths: ExecutiveKpiWindowMonths;
}): string {
  const slugSeg = params.orgSlug ? sanitizeFilenameSegment(params.orgSlug, '') : '';
  const fromSeg = sanitizeFilenameSegment(params.from, 'from', 16);
  const toSeg = sanitizeFilenameSegment(params.to, 'to', 16);
  const prefix = slugSeg ? `${slugSeg}-` : '';
  return sanitizeExecutiveCsvFilename(`${prefix}executive-kpi-${fromSeg}-to-${toSeg}-${params.windowMonths}m.csv`);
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
 * cleanup so browsers finish reading the Blob before revocation. Safe to call in SSR.
 */
export function downloadExecutiveKpiCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeExecutiveCsvFilename(filename);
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
          }, EXECUTIVE_KPI_CSV_REVOKE_DELAY_MS);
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
