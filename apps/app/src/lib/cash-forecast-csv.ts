// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Baseline 90-Day Cash Flow Runway Audit CSV exporter and entered-items
// direction filter / decimal.js summary helpers (#12833).
// Zero DB writes, zero AI calls, zero JS floating-point arithmetic for money: every balance,
// subtotal, net impact, and rounding step uses decimal.js (@ludy/l10n-vn) with ISO 4217
// CURRENCY_MINOR_UNITS (0dp VND/JPY/KRW, 2dp USD/EUR/GBP/SGD, 3dp KWD/BHD).
import {
  CURRENCY_MINOR_UNITS,
  type CashForecast,
  type CashForecastEnteredCategory,
  type CashForecastEnteredDirection,
  type CashForecastEnteredRecurrence,
  type CashForecastItemView,
  type CashForecastSourceTag,
  type CashForecastTaxEstimateKind,
  type ExpenseBudgetCategory,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { sanitizeDownloadFilename } from './save-file.ts';

export const CASH_FORECAST_CSV_UTF8_BOM = '\uFEFF';
export const CASH_FORECAST_CSV_REVOKE_DELAY_MS = 1000;

export const BASELINE_RUNWAY_CHECKPOINT_DAYS = [7, 14, 30, 60, 90] as const;
export type BaselineRunwayCheckpointDay = (typeof BASELINE_RUNWAY_CHECKPOINT_DAYS)[number];

export const CASH_FORECAST_ITEM_FILTER_DIRECTIONS = ['all', 'in', 'out'] as const;
export type CashForecastItemFilterDirection = (typeof CASH_FORECAST_ITEM_FILTER_DIRECTIONS)[number];

const ZERO = new Decimal(0);
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const FORMULA_START_RE = /^[=+\-@]/;
// Neutralize C0/C1 controls (including tab/CR/LF), lone surrogates, and invisible Unicode format/filler
// characters at index 0 as well as any formula trigger (=, +, -, @) hidden after leading whitespace or invisibles.
const RAW_CONTROL_OR_INVISIBLE_PREFIX_RE =
  /^[\t\r\n\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]/u;
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;

export interface EnteredItemsSummary {
  currency: string;
  minorUnits: number;
  totalCount: number;
  inflowCount: number;
  outflowCount: number;
  inflowTotal: string;
  outflowTotal: string;
  netTotal: string;
}

export interface BaselineRunwayCheckpointRow {
  days: BaselineRunwayCheckpointDay;
  date: string;
  balance: string;
  receipts: string;
  payments: string;
  netChangeFromOpening: string;
}

export interface BaselineRunwayCsvLabels {
  headers: {
    section: string;
    item: string;
    category: string;
    direction: string;
    date: string;
    period: string;
    amount: string;
    inflows: string;
    outflows: string;
    currency: string;
    notes: string;
    sourceTag?: string | undefined;
  };
  sections: {
    overview: string;
    checkpoints: string;
    recurringAr?: string | undefined;
    scheduledDisbursements?: string | undefined;
    recurringExpenses: string;
    payroll: string;
    taxEstimates: string;
    taxMarkers: string;
    enteredItems: string;
    caveats: string;
  };
  directions: {
    balance: string;
    inflow: string;
    outflow: string;
    net: string;
    notice: string;
  };
  rows: {
    openingCash: string;
    lowestBalance: string;
    troughWarning?: string | undefined;
    cashDip30: string;
    overdueNotCounted: string;
    unlinkedNotCounted: string;
    checkpointHorizon: (days: BaselineRunwayCheckpointDay) => string;
    recurringArItem?: ((period: string, frequency: string) => string) | undefined;
    scheduledDisbursementItem?: ((status: string) => string) | undefined;
    payrollBaseline: string;
    payrollOccurrence: (period: string) => string;
    payrollAllDeduped: string;
    enteredInflowTotal: string;
    enteredOutflowTotal: string;
    enteredNetTotal: string;
    payableTermsBasis: string;
    notIncluded: string;
    truncatedWarning: string;
    enteredItemsUnavailable: string;
  };
  notes: {
    asOfOpening: (date: string) => string;
    negativeLow: string;
    troughWarningDetail?: ((balance: string, shortfall: string, driver: string) => string) | undefined;
    cashDipDetail: (balance: string, payroll: string, tax: string, total: string) => string;
    netChangeFromOpening: (delta: string) => string;
    checkpointShortHorizon: string;
    recurringArAutoProjected?: string | undefined;
    scheduledDisbursementAutoProjected?: string | undefined;
    recurringAutoProjected: string;
    payrollBaselineDetail: (period: string, day: number) => string;
    payrollAllDedupedDetail: (period: string, monthly: string) => string;
    taxEstimateNote: string;
    taxMarkerNote: string;
    enteredSummaryCount: (count: number) => string;
    enteredItemSchedule: (firstDate: string, endDate: string | null, nextDate: string | null) => string;
    payableTermsDetail: string;
    notIncludedDetail: string;
    truncatedDetail: string;
    enteredItemsUnavailableDetail: string;
  };
  expenseCategoryLabel: (category: ExpenseBudgetCategory | string) => string;
  taxEstimateLabel: (kind: CashForecastTaxEstimateKind, period: string) => string;
  taxObligationLabel: (obligation: string) => string;
  enteredCategoryLabel: (category: CashForecastEnteredCategory) => string;
  enteredDirectionLabel: (direction: CashForecastEnteredDirection) => string;
  enteredRecurrenceLabel: (recurrence: CashForecastEnteredRecurrence) => string;
}

export interface BuildBaselineRunwayCsvInput {
  data: CashForecast;
  enteredItems: readonly CashForecastItemView[];
  enteredItemsUnavailable?: boolean | undefined;
  currency?: string | null | undefined;
  isGlobalOrg?: boolean | undefined;
  labels: BaselineRunwayCsvLabels;
}

export function normalizeCashForecastCurrency(currency?: string | null): string {
  const code = currency?.trim().toUpperCase();
  return code && /^[A-Z]{3}$/.test(code) ? code : 'VND';
}

export function cashForecastCurrencyMinorUnits(currency?: string | null): number {
  const code = normalizeCashForecastCurrency(currency);
  return CURRENCY_MINOR_UNITS[code] ?? 0;
}

export function quantizeCashForecastDecimal(value: DecimalValue, minorUnits: number): DecimalValue {
  const rounded = value.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? ZERO : rounded;
}

function parseSafeDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!SAFE_SIGNED_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

export function formatCashForecastDecimal(raw: string | DecimalValue | null | undefined, minorUnits: number): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') {
    const dec = parseSafeDecimal(raw);
    if (!dec) return '';
    return quantizeCashForecastDecimal(dec, minorUnits).toFixed(minorUnits);
  }
  if (!raw.isFinite()) return '';
  return quantizeCashForecastDecimal(raw, minorUnits).toFixed(minorUnits);
}

export function cashForecastNetTone(amount: string): 'positive' | 'negative' | 'zero' {
  const dec = parseSafeDecimal(amount);
  if (!dec || dec.isZero()) return 'zero';
  return dec.greaterThan(ZERO) ? 'positive' : 'negative';
}

export function isCashForecastNonZero(amount: string | null | undefined): boolean {
  const dec = parseSafeDecimal(amount);
  return dec !== null && !dec.isZero();
}

/**
 * Filters manually entered forecast items by direction (`all`, `in`, or `out`) without mutating the source array.
 */
export function filterCashForecastItemsByDirection(
  items: readonly CashForecastItemView[],
  direction: CashForecastItemFilterDirection,
): CashForecastItemView[] {
  if (direction === 'all') return [...items];
  return items.filter((item) => item.direction === direction);
}

/**
 * Computes exact decimal.js inflow, outflow, and net totals (inflow - outflow) for entered forecast items,
 * quantized to the book currency's ISO 4217 minor units. Never uses JS Number for money.
 */
export function summarizeCashForecastItems(
  items: readonly CashForecastItemView[],
  currency?: string | null,
): EnteredItemsSummary {
  const code = normalizeCashForecastCurrency(currency);
  const minorUnits = cashForecastCurrencyMinorUnits(code);
  let inflowCount = 0;
  let outflowCount = 0;
  let inflowSum: DecimalValue = ZERO;
  let outflowSum: DecimalValue = ZERO;

  for (const item of items) {
    const dec = parseSafeDecimal(item.amount);
    const amount = dec ? quantizeCashForecastDecimal(dec, minorUnits) : ZERO;
    if (item.direction === 'in') {
      inflowCount += 1;
      inflowSum = inflowSum.plus(amount);
    } else {
      outflowCount += 1;
      outflowSum = outflowSum.plus(amount);
    }
  }

  const netSum = inflowSum.minus(outflowSum);
  return {
    currency: code,
    minorUnits,
    totalCount: items.length,
    inflowCount,
    outflowCount,
    inflowTotal: formatCashForecastDecimal(inflowSum, minorUnits),
    outflowTotal: formatCashForecastDecimal(outflowSum, minorUnits),
    netTotal: formatCashForecastDecimal(netSum, minorUnits),
  };
}

/**
 * Extracts 7, 14, 30, 60, and 90-day baseline runway checkpoints using exact decimal.js math:
 * 7-day and 14-day balances come from `data.series`; 30/60/90-day balances, cumulative inflows,
 * and cumulative outflows come from `data.checkpoints` (falling back to `data.series` if needed).
 */
export function extractBaselineRunwayCheckpoints(
  data: CashForecast,
  currency?: string | null,
): BaselineRunwayCheckpointRow[] {
  const minorUnits = cashForecastCurrencyMinorUnits(currency);
  const openingRaw = parseSafeDecimal(data.openingCash) ?? ZERO;
  const opening = quantizeCashForecastDecimal(openingRaw, minorUnits);
  const rows: BaselineRunwayCheckpointRow[] = [];

  for (const days of BASELINE_RUNWAY_CHECKPOINT_DAYS) {
    const cp = data.checkpoints.find((c) => c.days === days);
    const seriesDay = days < data.series.length ? data.series[days] : undefined;
    if (!cp && !seriesDay) continue;

    const date = cp?.date ?? seriesDay!.date;
    const balanceRaw = parseSafeDecimal(cp?.balance ?? seriesDay!.balance) ?? ZERO;
    const balance = quantizeCashForecastDecimal(balanceRaw, minorUnits);
    const receipts = cp ? formatCashForecastDecimal(cp.receipts, minorUnits) : '';
    const payments = cp ? formatCashForecastDecimal(cp.payments, minorUnits) : '';
    const netChangeFromOpening = formatCashForecastDecimal(balance.minus(opening), minorUnits);

    rows.push({
      days,
      date,
      balance: formatCashForecastDecimal(balance, minorUnits),
      receipts,
      payments,
      netChangeFromOpening,
    });
  }

  return rows;
}

/**
 * Neutralizes spreadsheet formula injection triggers (`=`, `+`, `-`, `@`, `\t`, `\r`, `\n`,
 * leading whitespace, and invisible Unicode control/format/filler prefixes) before RFC 4180 escaping.
 */
export function neutralizeCashForecastCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  const strippedLeading = raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, '');
  const needsNeutralize =
    RAW_CONTROL_OR_INVISIBLE_PREFIX_RE.test(raw) ||
    FORMULA_START_RE.test(raw) ||
    FORMULA_START_RE.test(strippedLeading);
  return needsNeutralize ? `'${raw}` : raw;
}

/**
 * Escapes a single text CSV cell per RFC 4180 with formula-injection neutralization.
 */
export function sanitizeCashForecastCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeCashForecastCsvFormula(raw ?? '');
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Formats a canonical signed decimal cell for RFC 4180 CSV without JS float conversion.
 * Canonical numeric strings remain unquoted for spreadsheet math; non-numeric or formula-like
 * payloads fall back to formula-neutralized RFC 4180 escaping.
 */
export function formatCashForecastCsvDecimalCell(
  raw: string | null | undefined,
  minorUnits?: number,
): string {
  if (raw === null || raw === undefined || raw === '') return '';
  if (SAFE_SIGNED_DECIMAL_RE.test(raw)) {
    if (minorUnits !== undefined) {
      const formatted = formatCashForecastDecimal(raw, minorUnits);
      if (formatted !== '') return formatted;
    }
    return NEGATIVE_ZERO_RE.test(raw) ? raw.slice(1) : raw;
  }
  return sanitizeCashForecastCsvCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF Baseline 90-Day Runway Audit CSV containing:
 * - Opening booked cash, 90-day lowest balance, 30-day cash-dip shortfall, and uncounted receivables
 * - 7 / 14 / 30 / 60 / 90-day runway checkpoints
 * - Auto-projected recurring fixed expenses (zero template UUID leakage)
 * - Auto-projected monthly payroll and statutory insurance / benefits obligations
 * - Derived tax estimates and tax due-date markers (VN orgs only)
 * - Manually entered forecast items plus exact decimal.js inflow/outflow/net summary (zero item UUID leakage)
 * - Basis & caveats (payable due-date terms, not-included items, truncation notice)
 */
export function buildCashForecastBaselineCsv(input: BuildBaselineRunwayCsvInput): string {
  const { data, enteredItems, enteredItemsUnavailable = false, isGlobalOrg = false, labels } = input;
  const currency = normalizeCashForecastCurrency(input.currency);
  const minorUnits = cashForecastCurrencyMinorUnits(currency);

  const includeSourceTagColumn = Boolean(labels.headers.sourceTag);
  const headerCells = [
    labels.headers.section,
    labels.headers.item,
    labels.headers.category,
    labels.headers.direction,
    labels.headers.date,
    labels.headers.period,
    labels.headers.amount,
    labels.headers.inflows,
    labels.headers.outflows,
    labels.headers.currency,
    labels.headers.notes,
    ...(includeSourceTagColumn ? [labels.headers.sourceTag!] : []),
  ];
  const headerLine = headerCells.map(sanitizeCashForecastCsvCell).join(',');

  const lines: string[] = [headerLine];

  const pushRow = (row: {
    section: string;
    item: string;
    category?: string;
    direction: string;
    date?: string;
    period?: string;
    amount?: string;
    inflows?: string;
    outflows?: string;
    notes?: string;
    sourceTag?: CashForecastSourceTag;
  }): void => {
    const cells = [
      sanitizeCashForecastCsvCell(row.section),
      sanitizeCashForecastCsvCell(row.item),
      sanitizeCashForecastCsvCell(row.category ?? ''),
      sanitizeCashForecastCsvCell(row.direction),
      sanitizeCashForecastCsvCell(row.date ?? ''),
      sanitizeCashForecastCsvCell(row.period ?? ''),
      formatCashForecastCsvDecimalCell(row.amount, minorUnits),
      formatCashForecastCsvDecimalCell(row.inflows, minorUnits),
      formatCashForecastCsvDecimalCell(row.outflows, minorUnits),
      sanitizeCashForecastCsvCell(currency),
      sanitizeCashForecastCsvCell(row.notes ?? ''),
      ...(includeSourceTagColumn ? [sanitizeCashForecastCsvCell(row.sourceTag ?? 'open_ar_ap')] : []),
    ];
    lines.push(cells.join(','));
  };

  // 1. Overview: Opening cash, lowest balance, 30-day cash dip, uncounted receivables
  pushRow({
    section: labels.sections.overview,
    item: labels.rows.openingCash,
    direction: labels.directions.balance,
    date: data.asOf,
    period: '0d',
    amount: data.openingCash,
    notes: labels.notes.asOfOpening(data.asOf),
  });

  const lowNegative = cashForecastNetTone(data.low.balance) === 'negative';
  pushRow({
    section: labels.sections.overview,
    item: labels.rows.lowestBalance,
    direction: labels.directions.balance,
    date: data.low.date,
    period: '90d',
    amount: data.low.balance,
    notes: lowNegative ? labels.notes.negativeLow : '',
  });

  if (data.troughWarning && data.troughWarning.severity !== 'healthy' && labels.rows.troughWarning) {
    const tw = data.troughWarning;
    pushRow({
      section: labels.sections.overview,
      item: labels.rows.troughWarning,
      direction: tw.belowZero ? labels.directions.outflow : labels.directions.balance,
      date: tw.date,
      period: `${tw.dayIndex}d`,
      amount: tw.belowZero ? tw.shortfall : tw.projectedBalance,
      notes: labels.notes.troughWarningDetail
        ? labels.notes.troughWarningDetail(
            formatCashForecastDecimal(tw.projectedBalance, minorUnits),
            formatCashForecastDecimal(tw.shortfall, minorUnits),
            tw.primaryOutflowSource ?? 'open_ar_ap',
          )
        : '',
      sourceTag: tw.primaryOutflowSource ?? 'open_ar_ap',
    });
  }

  if (data.cashDipAlert) {
    const dip = data.cashDipAlert;
    pushRow({
      section: labels.sections.overview,
      item: labels.rows.cashDip30,
      direction: labels.directions.outflow,
      date: dip.date,
      period: '30d',
      amount: dip.shortfall,
      notes: labels.notes.cashDipDetail(
        formatCashForecastDecimal(dip.projectedBalance, minorUnits),
        formatCashForecastDecimal(dip.obligations.payroll, minorUnits),
        formatCashForecastDecimal(dip.obligations.tax, minorUnits),
        formatCashForecastDecimal(dip.obligations.total, minorUnits),
      ),
    });
  }

  if (isCashForecastNonZero(data.overdueReceiptsNotCounted)) {
    pushRow({
      section: labels.sections.overview,
      item: labels.rows.overdueNotCounted,
      direction: labels.directions.notice,
      date: data.asOf,
      amount: data.overdueReceiptsNotCounted,
    });
  }

  if (isCashForecastNonZero(data.unlinkedReceivablesNotCounted)) {
    pushRow({
      section: labels.sections.overview,
      item: labels.rows.unlinkedNotCounted,
      direction: labels.directions.notice,
      date: data.asOf,
      amount: data.unlinkedReceivablesNotCounted,
    });
  }

  // 2. Runway checkpoints: 7, 14, 30, 60, 90 days
  const checkpoints = extractBaselineRunwayCheckpoints(data, currency);
  for (const cp of checkpoints) {
    const deltaNote = labels.notes.netChangeFromOpening(cp.netChangeFromOpening);
    const note =
      cp.days < 30 ? `${deltaNote} ${labels.notes.checkpointShortHorizon}` : deltaNote;
    pushRow({
      section: labels.sections.checkpoints,
      item: labels.rows.checkpointHorizon(cp.days),
      direction: labels.directions.balance,
      date: cp.date,
      period: `${cp.days}d`,
      amount: cp.balance,
      inflows: cp.receipts,
      outflows: cp.payments,
      notes: note,
    });
  }

  // 2b. Projected recurring customer invoice inflows (no templateId UUIDs, #13049)
  const recurringArItems =
    data.sourceToggles?.recurringAr === false ? [] : (data.recurringAr?.items ?? []);
  if (recurringArItems.length > 0 && labels.sections.recurringAr) {
    for (const recAr of recurringArItems) {
      pushRow({
        section: labels.sections.recurringAr,
        item: labels.rows.recurringArItem
          ? labels.rows.recurringArItem(recAr.period, recAr.frequency)
          : `Recurring AR (${recAr.period})`,
        category: recAr.frequency,
        direction: labels.directions.inflow,
        date: recAr.dueDate,
        period: recAr.period,
        amount: recAr.amount,
        inflows: recAr.amount,
        notes: labels.notes.recurringArAutoProjected ?? '',
        sourceTag: 'recurring_ar',
      });
    }
  }

  // 2c. Scheduled Tingee supplier disbursement outflows (no batchId/itemId UUIDs, #13049)
  const scheduledDisbItems =
    data.sourceToggles?.scheduledDisbursements === false ? [] : (data.scheduledDisbursements?.items ?? []);
  if (scheduledDisbItems.length > 0 && labels.sections.scheduledDisbursements) {
    for (const disb of scheduledDisbItems) {
      pushRow({
        section: labels.sections.scheduledDisbursements,
        item: labels.rows.scheduledDisbursementItem
          ? labels.rows.scheduledDisbursementItem(disb.status)
          : `Scheduled disbursement (${disb.status})`,
        category: disb.status,
        direction: labels.directions.outflow,
        date: disb.scheduledDate,
        period: disb.scheduledDate.slice(0, 7),
        amount: disb.amount,
        outflows: disb.amount,
        notes: labels.notes.scheduledDisbursementAutoProjected ?? '',
        sourceTag: 'scheduled_disbursement',
      });
    }
  }

  // 3. Auto-projected recurring fixed expenses (no templateId UUIDs)
  const recurringExpenses = data.recurringExpenses ?? [];
  for (const rec of recurringExpenses) {
    const categoryLabel = labels.expenseCategoryLabel(rec.category);
    pushRow({
      section: labels.sections.recurringExpenses,
      item: categoryLabel,
      category: categoryLabel,
      direction: labels.directions.outflow,
      date: rec.dueDate,
      period: rec.period,
      amount: rec.amount,
      notes: labels.notes.recurringAutoProjected,
    });
  }

  // 4. Auto-projected payroll and statutory insurance / benefits
  const payroll = data.payrollEstimate;
  if (payroll && payroll.baselinePeriod !== null && (isCashForecastNonZero(payroll.monthlyTotal) || payroll.occurrences.length > 0)) {
    pushRow({
      section: labels.sections.payroll,
      item: labels.rows.payrollBaseline,
      direction: labels.directions.outflow,
      period: payroll.baselinePeriod,
      amount: payroll.monthlyTotal,
      inflows: payroll.monthlyNetPay,
      outflows: payroll.monthlyStatutoryInsurance,
      notes: labels.notes.payrollBaselineDetail(payroll.baselinePeriod, payroll.payDayOfMonth),
    });

    if (payroll.occurrences.length > 0) {
      for (const occ of payroll.occurrences) {
        pushRow({
          section: labels.sections.payroll,
          item: labels.rows.payrollOccurrence(occ.period),
          direction: labels.directions.outflow,
          date: occ.dueDate,
          period: occ.period,
          amount: occ.totalAmount,
          inflows: occ.netPayAmount,
          outflows: occ.statutoryInsuranceAmount,
        });
      }
    } else {
      pushRow({
        section: labels.sections.payroll,
        item: labels.rows.payrollAllDeduped,
        direction: labels.directions.notice,
        period: payroll.baselinePeriod,
        notes: labels.notes.payrollAllDedupedDetail(
          payroll.baselinePeriod,
          formatCashForecastDecimal(payroll.monthlyTotal, minorUnits),
        ),
      });
    }
  }

  // 5. Tax estimates and tax markers (VN orgs only, matching CashForecastView)
  if (!isGlobalOrg) {
    for (const est of data.taxEstimates) {
      pushRow({
        section: labels.sections.taxEstimates,
        item: labels.taxEstimateLabel(est.kind, est.period),
        category: labels.taxObligationLabel(est.obligation),
        direction: labels.directions.outflow,
        date: est.dueDate,
        period: est.period,
        amount: est.amount,
        notes: labels.notes.taxEstimateNote,
      });
    }

    for (const marker of data.taxMarkers) {
      pushRow({
        section: labels.sections.taxMarkers,
        item: labels.taxObligationLabel(marker.obligation),
        category: labels.taxObligationLabel(marker.obligation),
        direction: labels.directions.notice,
        date: marker.dueDate,
        period: marker.period,
        notes: labels.notes.taxMarkerNote,
      });
    }
  }

  // 6. Entered forecast items + exact decimal.js summary (no item UUIDs)
  if (enteredItemsUnavailable) {
    pushRow({
      section: labels.sections.enteredItems,
      item: labels.rows.enteredItemsUnavailable,
      direction: labels.directions.notice,
      notes: labels.notes.enteredItemsUnavailableDetail,
    });
  } else if (enteredItems.length > 0) {
    const summary = summarizeCashForecastItems(enteredItems, currency);
    pushRow({
      section: labels.sections.enteredItems,
      item: labels.rows.enteredInflowTotal,
      direction: labels.directions.inflow,
      amount: summary.inflowTotal,
      notes: labels.notes.enteredSummaryCount(summary.inflowCount),
      sourceTag: 'manual',
    });
    pushRow({
      section: labels.sections.enteredItems,
      item: labels.rows.enteredOutflowTotal,
      direction: labels.directions.outflow,
      amount: summary.outflowTotal,
      notes: labels.notes.enteredSummaryCount(summary.outflowCount),
      sourceTag: 'manual',
    });
    pushRow({
      section: labels.sections.enteredItems,
      item: labels.rows.enteredNetTotal,
      direction: labels.directions.net,
      amount: summary.netTotal,
      notes: labels.notes.enteredSummaryCount(summary.totalCount),
      sourceTag: 'manual',
    });

    for (const item of enteredItems) {
      pushRow({
        section: labels.sections.enteredItems,
        item: item.label,
        category: labels.enteredCategoryLabel(item.category),
        direction: labels.enteredDirectionLabel(item.direction),
        date: item.nextDate ?? item.firstDate,
        period: labels.enteredRecurrenceLabel(item.recurrence),
        amount: item.amount,
        notes: labels.notes.enteredItemSchedule(item.firstDate, item.endDate, item.nextDate),
        sourceTag: 'manual',
      });
    }
  }

  // 7. Basis & caveats
  pushRow({
    section: labels.sections.caveats,
    item: labels.rows.payableTermsBasis,
    direction: labels.directions.notice,
    date: data.asOf,
    notes: labels.notes.payableTermsDetail,
  });

  if (data.notIncluded.length > 0 && labels.notes.notIncludedDetail.trim() !== '') {
    pushRow({
      section: labels.sections.caveats,
      item: labels.rows.notIncluded,
      direction: labels.directions.notice,
      date: data.asOf,
      notes: labels.notes.notIncludedDetail,
    });
  }

  if (data.truncated) {
    pushRow({
      section: labels.sections.caveats,
      item: labels.rows.truncatedWarning,
      direction: labels.directions.notice,
      date: data.asOf,
      notes: labels.notes.truncatedDetail,
    });
  }

  return `${CASH_FORECAST_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function sanitizeCashForecastCsvFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const cleaned = (raw ?? '')
    .replace(INVISIBLE_FILENAME_CHARS_RE, '')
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

export function sanitizeCashForecastCsvFilename(
  rawFilename: string,
  fallbackBase = 'cash-forecast-runway',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeCashForecastCsvFilenameSegment(withoutExt, fallbackBase, 120);
  const candidate = sanitizeDownloadFilename(`${base}.csv`);
  return candidate.toLowerCase().endsWith('.csv') ? candidate : `${fallbackBase}.csv`;
}

export function baselineRunwayCsvFilename(asOf: string, orgSlug?: string): string {
  const slugSegment = orgSlug ? sanitizeCashForecastCsvFilenameSegment(orgSlug, '') : '';
  const asOfSegment = sanitizeCashForecastCsvFilenameSegment(asOf, 'as-of', 20);
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return sanitizeCashForecastCsvFilename(`${prefix}cash-forecast-runway-${asOfSegment}.csv`);
}

export function downloadCashForecastCsv(filename: string, csvContent: string): string {
  const safeFilename = sanitizeCashForecastCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.rel = 'noopener noreferrer';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
  } finally {
    anchor?.parentNode?.removeChild(anchor);
    if (clicked) {
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, CASH_FORECAST_CSV_REVOKE_DELAY_MS);
    } else {
      URL.revokeObjectURL(url);
    }
  }
  return safeFilename;
}
