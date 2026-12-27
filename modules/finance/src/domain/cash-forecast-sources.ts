// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain logic for 90-day cash flow forecast source projections (Wave 28-3; Refs #13049):
// - Projects upcoming 90-day inflows from active recurring_sales_invoice schedules, clamping calendar days
//   and strictly deduplicating against recurring_sales_invoice_run so already-billed periods are never double-counted.
// - Projects upcoming 90-day outflows from queued/approved disbursement_batch_item rows.
// - Computes the 90-day low-cash trough warning date, severity, and primary outflow source tag.
// - Generates formula-safe RFC 4180 CRLF CSV rows with explicit source tags (manual, recurring_ar, scheduled_disbursement, open_ar_ap).
// Money arithmetic uses decimal.js (@ludy/l10n-vn) strings exclusively (never JS numbers). Zero DB or network I/O.
import {
  CASH_FORECAST_DAYS,
  type CashForecastDay,
  type CashForecastItem,
  type CashForecastItemKind,
  type CashForecastRecurringArItem,
  type CashForecastRecurringArSummary,
  type CashForecastScheduledDisbursementItem,
  type CashForecastScheduledDisbursementSummary,
  type CashForecastSourceTag,
  type CashForecastTroughWarning,
  type RecurringSalesInvoiceCadence,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import { addDays, daysBetween } from './payment-reminder.ts';
import { clampDayToMonth, isDueInPeriod } from './recurring-invoices.ts';
import { billingPeriodForDate, runWindowsOverlap } from './recurring-sales.ts';

const ZERO = new Decimal(0);
const LOW_CASH_BUFFER_RATIO = new Decimal('0.2');
const CSV_UTF8_BOM = '\uFEFF';

const ACTIVE_DISBURSEMENT_STATUSES = new Set(['queued', 'submitting', 'submitted', 'ambiguous']);
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const FORMULA_START_RE = /^[=+\-@]/;
const RAW_CONTROL_OR_INVISIBLE_PREFIX_RE =
  /^[\t\r\n\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]/u;
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;

export interface RecurringInvoiceScheduleInput {
  id: string;
  frequency: RecurringSalesInvoiceCadence;
  dayOfMonth: number;
  startDate?: string | null;
  endDate?: string | null;
  currency: string;
  /** Precomputed decimal string total (subtotal + vatAmount) from recurring-sales domain logic. */
  total: string;
}

export interface RecurringInvoiceDedupRun {
  templateId: string;
  billingPeriod: string;
  runDate: string;
}

export interface RecurringInvoiceDedupInput {
  /** Set of `${scheduleId}:${billingPeriod}` (or `${scheduleId}:${periodYm}`) keys already recorded in recurring_sales_invoice_run with a draft/invoice. */
  generatedTemplatePeriods: ReadonlySet<string>;
  /** Optional run records with runDate for start_date-anchored cross-cadence coverage window overlap checks. */
  generatedRuns?: readonly RecurringInvoiceDedupRun[];
}

const EMPTY_RECURRING_AR_DEDUP: RecurringInvoiceDedupInput = {
  generatedTemplatePeriods: new Set<string>(),
};

export interface ScheduledDisbursementRowInput {
  batchId: string;
  itemId: string;
  supplierPaymentId: string;
  purchaseDocumentId: string;
  partyId: string;
  amount: string;
  currency: string;
  status: string;
  provider: 'disbursement_tingee' | 'disbursement_sandbox';
  capDate: string | null;
  holdUntilDate: string | null;
  payableAfterDate: string | null;
}

/** Ordered list of calendar months (YYYY-MM) overlapping [today, addDays(today, days)]. */
function monthsInWindow(today: string, days: number): string[] {
  const last = addDays(today, days);
  const startYear = Number(today.slice(0, 4));
  const startMonth = Number(today.slice(5, 7));
  const endYear = Number(last.slice(0, 4));
  const endMonth = Number(last.slice(5, 7));
  const months: string[] = [];
  let y = startYear;
  let m = startMonth;
  const maxMonths = Math.ceil(days / 28) + 3;
  while ((y < endYear || (y === endYear && m <= endMonth)) && months.length < maxMonths) {
    months.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return months;
}

function monthIndex(ym: string): number {
  return Number(ym.slice(0, 4)) * 12 + (Number(ym.slice(5, 7)) - 1);
}

function yearMonthFromIndex(idx: number): string {
  const year = Math.floor(idx / 12);
  const month = (idx % 12) + 1;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

function quarterFromIndex(idx: number): string {
  const year = Math.floor(idx / 12);
  const quarter = Math.floor((idx % 12) / 3) + 1;
  return `${String(year).padStart(4, '0')}-Q${quarter}`;
}

/**
 * Computes the minimal set of recurring_sales_invoice_run.billing_period keys that can overlap
 * the forecast window `months` under runWindowsOverlap(). Excludes prior monthly periods (< min(months))
 * so historical monthly runs never crowd out current-window dedup rows.
 */
export function recurringInvoiceDedupPeriods(
  months: readonly string[],
  templates: ReadonlyArray<Pick<RecurringInvoiceScheduleInput, 'frequency'>>,
): string[] {
  if (months.length === 0 || templates.length === 0) return [];
  const indices = months.map(monthIndex);
  const minIdx = Math.min(...indices);
  const maxIdx = Math.max(...indices);
  const maxCadenceMonths = templates.reduce(
    (max, t) => Math.max(max, t.frequency === 'yearly' ? 12 : t.frequency === 'quarterly' ? 3 : 1),
    1,
  );
  const maxCoverageEnd = maxIdx + (maxCadenceMonths - 1);

  const periods = new Set<string>();
  // Monthly runs cover [aStart, aStart]; only [minIdx, maxCoverageEnd] can overlap.
  for (let idx = minIdx; idx <= maxCoverageEnd; idx += 1) {
    periods.add(yearMonthFromIndex(idx));
  }
  // Quarterly runs cover [aStart, aStart + 2]; only quarters with aStart in [minIdx - 2, maxCoverageEnd] can overlap.
  for (let idx = minIdx - 2; idx <= maxCoverageEnd; idx += 1) {
    periods.add(quarterFromIndex(idx));
  }
  // Yearly runs cover [aStart, aStart + 11]; only years with aStart in [minIdx - 11, maxCoverageEnd] can overlap.
  const minYearlyYear = Math.floor((minIdx - 11) / 12);
  const maxYearlyYear = Math.floor(maxCoverageEnd / 12);
  for (let y = minYearlyYear; y <= maxYearlyYear; y += 1) {
    periods.add(String(y).padStart(4, '0'));
  }
  return [...periods];
}

/**
 * Projects upcoming 90-day inflows from active recurring_invoice_template schedules.
 * Clamps day_of_month to each calendar month (e.g., 31 -> Feb 28/29, Mar 31) and strictly
 * excludes any (template_id, period_ym) pair present in recurring_invoice_generation so
 * already-billed months are never double-counted with open AR 131.
 */
export function projectRecurringInvoiceInflows(
  templates: readonly RecurringInvoiceScheduleInput[],
  today: string,
  bookCurrency: string,
  dedup: RecurringInvoiceDedupInput = EMPTY_RECURRING_AR_DEDUP,
  days: number = CASH_FORECAST_DAYS,
  truncated = false,
): CashForecastRecurringArSummary {
  const normalizedCurrency = bookCurrency.trim().toUpperCase();
  const last = addDays(today, days);
  const months = monthsInWindow(today, days);

  let total30: DecimalValue = ZERO;
  let total60: DecimalValue = ZERO;
  let total90: DecimalValue = ZERO;
  let excludedGeneratedCount = 0;
  let otherCurrenciesCount = 0;
  const items: CashForecastRecurringArItem[] = [];

  const runsByTemplate = new Map<string, RecurringInvoiceDedupRun[]>();
  for (const run of dedup.generatedRuns ?? []) {
    const list = runsByTemplate.get(run.templateId);
    if (list) list.push(run);
    else runsByTemplate.set(run.templateId, [run]);
  }

  const ordered = [...templates].sort((a, b) => a.dayOfMonth - b.dayOfMonth || a.id.localeCompare(b.id));
  for (const tpl of ordered) {
    if (tpl.currency.trim().toUpperCase() !== normalizedCurrency) {
      otherCurrenciesCount += 1;
      continue;
    }
    const amount = new Decimal(tpl.total);
    if (!amount.isFinite() || amount.lessThanOrEqualTo(0)) continue;

    for (const period of months) {
      const periodMonth = Number(period.slice(5, 7));
      if (tpl.frequency === 'yearly') {
        const expectedMonth = tpl.startDate ? Number(tpl.startDate.slice(5, 7)) : 1;
        if (periodMonth !== expectedMonth) continue;
      } else if (tpl.frequency === 'quarterly') {
        if (tpl.startDate) {
          const startMonth = Number(tpl.startDate.slice(5, 7));
          if (((periodMonth - startMonth) % 3 + 3) % 3 !== 0) continue;
        } else if (!isDueInPeriod(period, tpl.frequency)) {
          continue;
        }
      } else if (!isDueInPeriod(period, tpl.frequency)) {
        continue;
      }
      const dueDate = clampDayToMonth(period, tpl.dayOfMonth);
      if (dueDate < today || dueDate > last) continue;
      if (tpl.startDate && dueDate < tpl.startDate) continue;
      if (tpl.endDate && dueDate > tpl.endDate) continue;

      const canonicalPeriod = billingPeriodForDate(dueDate, tpl.frequency);
      const existingRuns = runsByTemplate.get(tpl.id);
      if (
        dedup.generatedTemplatePeriods.has(`${tpl.id}:${period}`) ||
        dedup.generatedTemplatePeriods.has(`${tpl.id}:${canonicalPeriod}`) ||
        (existingRuns?.some((r) => runWindowsOverlap(r.runDate, r.billingPeriod, dueDate, tpl.frequency)) ?? false)
      ) {
        excludedGeneratedCount += 1;
        continue;
      }

      const dayOffset = daysBetween(today, dueDate);
      if (dayOffset <= 30) total30 = total30.plus(amount);
      if (dayOffset <= 60) total60 = total60.plus(amount);
      total90 = total90.plus(amount);

      items.push({
        templateId: tpl.id,
        period,
        dueDate,
        amount: canonical(amount),
        frequency: tpl.frequency,
        source: 'recurring_ar',
      });
    }
  }

  items.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.templateId.localeCompare(b.templateId));

  return {
    total30: canonical(total30),
    total60: canonical(total60),
    total90: canonical(total90),
    itemCount: items.length,
    excludedGeneratedCount,
    otherCurrenciesCount,
    truncated,
    items,
  };
}

function resolveScheduledDisbursementDate(row: ScheduledDisbursementRowInput, today: string): string {
  let scheduled = today;
  if (row.holdUntilDate && row.holdUntilDate > scheduled) scheduled = row.holdUntilDate;
  if (row.payableAfterDate && row.payableAfterDate > scheduled) scheduled = row.payableAfterDate;
  if (row.capDate && row.capDate > scheduled) scheduled = row.capDate;
  return scheduled;
}

/**
 * Projects upcoming 90-day outflows from queued/approved/in-flight Tingee supplier disbursement batch items.
 * Non-active statuses (cancelled, failed, succeeded) and other currencies are excluded.
 */
export function projectScheduledDisbursements(
  rows: readonly ScheduledDisbursementRowInput[],
  today: string,
  bookCurrency: string,
  days: number = CASH_FORECAST_DAYS,
  truncated = false,
): CashForecastScheduledDisbursementSummary {
  const normalizedCurrency = bookCurrency.trim().toUpperCase();
  const last = addDays(today, days);

  let total30: DecimalValue = ZERO;
  let total60: DecimalValue = ZERO;
  let total90: DecimalValue = ZERO;
  const items: CashForecastScheduledDisbursementItem[] = [];

  for (const row of rows) {
    if (!ACTIVE_DISBURSEMENT_STATUSES.has(row.status)) continue;
    if (row.currency.trim().toUpperCase() !== normalizedCurrency) continue;
    const amount = new Decimal(row.amount);
    if (!amount.isFinite() || amount.lessThanOrEqualTo(0)) continue;

    const scheduledDate = resolveScheduledDisbursementDate(row, today);
    if (scheduledDate < today || scheduledDate > last) continue;

    const dayOffset = daysBetween(today, scheduledDate);
    if (dayOffset <= 30) total30 = total30.plus(amount);
    if (dayOffset <= 60) total60 = total60.plus(amount);
    total90 = total90.plus(amount);

    items.push({
      batchId: row.batchId,
      itemId: row.itemId,
      scheduledDate,
      amount: canonical(amount),
      status: row.status as CashForecastScheduledDisbursementItem['status'],
      provider: row.provider,
      source: 'scheduled_disbursement',
    });
  }

  items.sort((a, b) => a.scheduledDate.localeCompare(b.scheduledDate) || a.itemId.localeCompare(b.itemId));

  return {
    total30: canonical(total30),
    total60: canonical(total60),
    total90: canonical(total90),
    itemCount: items.length,
    truncated,
    items,
  };
}

/** Maps a CashForecastItemKind to its canonical source tag for pills and CSV export. */
export function sourceTagForItemKind(kind: CashForecastItemKind): CashForecastSourceTag {
  if (kind === 'entered_in' || kind === 'entered_out') return 'manual';
  if (kind === 'recurring_ar') return 'recurring_ar';
  if (kind === 'scheduled_disbursement') return 'scheduled_disbursement';
  return 'open_ar_ap';
}

function isOutflowKind(kind: CashForecastItemKind): boolean {
  return kind !== 'receipt' && kind !== 'entered_in' && kind !== 'project_inflow' && kind !== 'recurring_ar';
}

/**
 * Computes the 90-day low-cash trough warning date, severity, shortfall, and primary outflow source tag.
 * Ties pick the earliest day, matching buildCashForecast's `low` calculation.
 */
export function computeTroughWarning(params: {
  today: string;
  openingCash: string;
  series: readonly CashForecastDay[];
  items: readonly CashForecastItem[];
}): CashForecastTroughWarning {
  const { today, openingCash, series, items } = params;
  const opening = new Decimal(openingCash);

  let minDay = 0;
  let minBalance: DecimalValue = series.length > 0 ? new Decimal(series[0]!.balance) : opening;
  for (let d = 1; d < series.length; d += 1) {
    const cur = new Decimal(series[d]!.balance);
    if (cur.lessThan(minBalance)) {
      minBalance = cur;
      minDay = d;
    }
  }

  const belowZero = minBalance.lessThan(ZERO);
  const shortfall = belowZero ? canonical(minBalance.negated()) : '0';
  const lowBufferThreshold = opening.greaterThan(ZERO) ? opening.times(LOW_CASH_BUFFER_RATIO) : ZERO;
  const severity: CashForecastTroughWarning['severity'] = belowZero
    ? 'critical'
    : opening.greaterThan(ZERO) && minBalance.lessThan(lowBufferThreshold)
      ? 'warning'
      : 'healthy';

  const outflowBySource = new Map<CashForecastSourceTag, DecimalValue>();
  for (const item of items) {
    if (!isOutflowKind(item.kind)) continue;
    const at = daysBetween(today, item.date);
    if (at < 0 || at > minDay) continue;
    const tag = sourceTagForItemKind(item.kind);
    outflowBySource.set(tag, (outflowBySource.get(tag) ?? ZERO).plus(new Decimal(item.amount)));
  }

  let primaryOutflowSource: CashForecastSourceTag | null = null;
  let largestOutflow: DecimalValue = ZERO;
  for (const tag of ['scheduled_disbursement', 'open_ar_ap', 'manual', 'recurring_ar'] as const) {
    const total = outflowBySource.get(tag) ?? ZERO;
    if (total.greaterThan(largestOutflow)) {
      largestOutflow = total;
      primaryOutflowSource = tag;
    }
  }

  return {
    date: series[minDay]?.date ?? today,
    projectedBalance: canonical(minBalance),
    dayIndex: minDay,
    belowZero,
    shortfall,
    severity,
    primaryOutflowSource,
  };
}

/** Neutralizes spreadsheet formula triggers (=, +, -, @, controls, invisible Unicode prefixes) for RFC 4180 CSV. */
export function neutralizeForecastCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  const strippedLeading = raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, '');
  const needsNeutralize =
    RAW_CONTROL_OR_INVISIBLE_PREFIX_RE.test(raw) ||
    FORMULA_START_RE.test(raw) ||
    FORMULA_START_RE.test(strippedLeading);
  return needsNeutralize ? `'${raw}` : raw;
}

export function escapeForecastCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeForecastCsvFormula(raw ?? '');
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function formatForecastCsvDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw === '') return '';
  if (SAFE_SIGNED_DECIMAL_RE.test(raw)) {
    return NEGATIVE_ZERO_RE.test(raw) ? raw.slice(1) : raw;
  }
  return escapeForecastCsvCell(raw);
}

export interface ForecastSourceCsvRow {
  date: string;
  direction: 'in' | 'out';
  sourceTag: CashForecastSourceTag;
  kind: CashForecastItemKind;
  amount: string;
  currency: string;
  note?: string | undefined;
}

/**
 * Pure formula-safe UTF-8 BOM RFC 4180 CRLF CSV export for cash forecast items with explicit source tags
 * (`manual`, `recurring_ar`, `scheduled_disbursement`, `open_ar_ap`). Never uses JS floats.
 */
export function buildCashForecastSourcesCsv(rows: readonly ForecastSourceCsvRow[]): string {
  const header = ['date', 'direction', 'source_tag', 'kind', 'amount', 'currency', 'note']
    .map(escapeForecastCsvCell)
    .join(',');
  const lines = [header];
  const sorted = [...rows].sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.sourceTag.localeCompare(b.sourceTag) ||
      a.kind.localeCompare(b.kind) ||
      new Decimal(b.amount).comparedTo(new Decimal(a.amount)),
  );
  for (const row of sorted) {
    lines.push(
      [
        escapeForecastCsvCell(row.date),
        escapeForecastCsvCell(row.direction),
        escapeForecastCsvCell(row.sourceTag),
        escapeForecastCsvCell(row.kind),
        formatForecastCsvDecimalCell(canonical(new Decimal(row.amount))),
        escapeForecastCsvCell(row.currency.trim().toUpperCase()),
        escapeForecastCsvCell(row.note ?? ''),
      ].join(','),
    );
  }
  return `${CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}
