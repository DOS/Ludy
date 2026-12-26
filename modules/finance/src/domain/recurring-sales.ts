// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers for Recurring Sales Invoices (Wave 5C-A1; Refs #10100, #10099).
// Handles calendar-clamped schedule dates, cadence billing-period keys, and decimal line computation
// reusing einvoice-draft computeDraft(). Zero DB or network calls.
import type { RecurringSalesInvoiceCadence, RecurringSalesLineInput } from '@ludy/kernel-contract';
import { Decimal, isCalendarDate, money, normalizeVatRate, ratePercent } from '@ludy/l10n-vn';
import type { ComputedDraft, ComputedLine } from './einvoice-draft.ts';
import { canonical, minorUnits } from './money.ts';

const MAX_TOTAL_EXCLUSIVE = new Decimal('1e15');

/** Number of calendar days in a given Gregorian (year, month 1..12). */
export function daysInMonthOf(year: number, month: number): number {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new RangeError(`Invalid year/month: ${year}-${month}`);
  }
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Clamps dayOfMonth (1..31) to the last day of (year, month) without drifting across months. */
export function clampDate(year: number, month: number, dayOfMonth: number): string {
  const maxDay = daysInMonthOf(year, month);
  const clamped = Math.max(1, Math.min(Math.trunc(dayOfMonth), maxDay));
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(clamped).padStart(2, '0')}`;
}

/** Adds `monthsToAdd` months to (year, month 1..12) and clamps `dayOfMonth`. */
export function addMonthsClamped(year: number, month: number, monthsToAdd: number, dayOfMonth: number): string {
  const totalMonths = year * 12 + (month - 1) + monthsToAdd;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  return clampDate(nextYear, nextMonth, dayOfMonth);
}

/** Parses YYYY-MM-DD into { year, month, day } after calendar validation. */
export function parseLocalDate(date: string): { year: number; month: number; day: number } {
  if (!isCalendarDate(date)) {
    throw new RangeError(`Invalid local date: ${date}`);
  }
  return {
    year: Number(date.slice(0, 4)),
    month: Number(date.slice(5, 7)),
    day: Number(date.slice(8, 10)),
  };
}

/** Adds calendar days to a YYYY-MM-DD local date in UTC. */
export function addCalendarDays(date: string, days: number): string {
  const { year, month, day } = parseLocalDate(date);
  const d = new Date(Date.UTC(year, month - 1, day + days));
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

/** Cadence step in months. */
export function cadenceMonths(cadence: RecurringSalesInvoiceCadence): number {
  if (cadence === 'monthly') return 1;
  if (cadence === 'quarterly') return 3;
  return 12;
}

/** Canonical billing_period key for a YYYY-MM-DD date and cadence. */
export function billingPeriodForDate(date: string, cadence: RecurringSalesInvoiceCadence): string {
  const { year, month } = parseLocalDate(date);
  const yyyy = String(year).padStart(4, '0');
  if (cadence === 'monthly') {
    return `${yyyy}-${String(month).padStart(2, '0')}`;
  }
  if (cadence === 'quarterly') {
    const quarter = Math.floor((month - 1) / 3) + 1;
    return `${yyyy}-Q${quarter}`;
  }
  return yyyy;
}

/** True when a billing_period string matches the schedule's cadence format. */
export function billingPeriodMatchesCadence(period: string, cadence: RecurringSalesInvoiceCadence): boolean {
  if (cadence === 'monthly') return /^\d{4}-(0[1-9]|1[0-2])$/.test(period);
  if (cadence === 'quarterly') return /^\d{4}-Q[1-4]$/.test(period);
  return /^\d{4}$/.test(period);
}

function billingPeriodMonthRange(period: string): { year: number; startMonth: number; endMonth: number } | null {
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    const year = Number(period.slice(0, 4));
    const m = Number(period.slice(5, 7));
    return { year, startMonth: m, endMonth: m };
  }
  if (/^\d{4}-Q[1-4]$/.test(period)) {
    const year = Number(period.slice(0, 4));
    const q = Number(period.slice(6, 7));
    return { year, startMonth: (q - 1) * 3 + 1, endMonth: q * 3 };
  }
  if (/^\d{4}$/.test(period)) {
    return { year: Number(period), startMonth: 1, endMonth: 12 };
  }
  return null;
}

/** True when two billing period keys (YYYY-MM, YYYY-Qn, or YYYY) overlap in calendar months. */
export function billingPeriodsOverlap(a: string, b: string): boolean {
  const ra = billingPeriodMonthRange(a);
  const rb = billingPeriodMonthRange(b);
  if (!ra || !rb || ra.year !== rb.year) return false;
  return ra.startMonth <= rb.endMonth && rb.startMonth <= ra.endMonth;
}

/**
 * Computes the first scheduled run date >= startDate for (dayOfMonth, cadence).
 * Returns null if endDate is set and the first candidate falls after endDate.
 */
export function firstRunDate(
  startDate: string,
  dayOfMonth: number,
  cadence: RecurringSalesInvoiceCadence,
  endDate: string | null,
): string | null {
  const { year, month } = parseLocalDate(startDate);
  let candidate = clampDate(year, month, dayOfMonth);
  if (candidate < startDate) {
    candidate = addMonthsClamped(year, month, cadenceMonths(cadence), dayOfMonth);
  }
  if (endDate !== null && candidate > endDate) {
    return null;
  }
  return candidate;
}

/**
 * Advances a schedule's next_run_on by one cadence interval while preserving the original day_of_month anchor
 * (e.g., anchor 31: 2026-01-31 -> 2026-02-28 -> 2026-03-31).
 * Returns null if endDate is set and the next run falls after endDate.
 */
export function advanceRunDate(
  currentRunOn: string,
  dayOfMonth: number,
  cadence: RecurringSalesInvoiceCadence,
  endDate: string | null,
): string | null {
  const { year, month } = parseLocalDate(currentRunOn);
  const next = addMonthsClamped(year, month, cadenceMonths(cadence), dayOfMonth);
  if (endDate !== null && next > endDate) {
    return null;
  }
  return next;
}

/**
 * Computes the first scheduled run date >= floorDate while strictly preserving the cadence phase
 * anchored on startDate (e.g. a quarterly schedule starting 2026-01-01 always stays in Jan/Apr/Jul/Oct,
 * and a yearly schedule starting 2026-03-01 always stays in March).
 */
export function nextRunOnOrAfter(
  startDate: string,
  dayOfMonth: number,
  cadence: RecurringSalesInvoiceCadence,
  floorDate: string,
  endDate: string | null,
): string | null {
  let candidate = firstRunDate(startDate, dayOfMonth, cadence, endDate);
  if (candidate === null) return null;
  if (candidate >= floorDate) return candidate;
  const step = cadenceMonths(cadence);
  const startParts = parseLocalDate(candidate);
  const floorParts = parseLocalDate(floorDate);
  const monthDiff = (floorParts.year - startParts.year) * 12 + (floorParts.month - startParts.month);
  const jumps = Math.max(0, Math.floor(monthDiff / step));
  if (jumps > 0) {
    candidate = addMonthsClamped(startParts.year, startParts.month, jumps * step, dayOfMonth);
  }
  while (candidate < floorDate) {
    const next = advanceRunDate(candidate, dayOfMonth, cadence, endDate);
    if (next === null) return null;
    candidate = next;
  }
  if (endDate !== null && candidate > endDate) return null;
  return candidate;
}

/** Normalizes lines for storage and computes deterministic book-currency totals rounded to the currency's minor units. */
export function computeRecurringSalesLines(
  lines: readonly RecurringSalesLineInput[],
  currency = 'VND',
): {
  normalized: RecurringSalesLineInput[];
  computed: ComputedDraft;
  error: 'EMPTY' | 'QUANTITY_INVALID' | 'PRICE_INVALID' | 'VAT_RATE_INVALID' | 'TOTAL_TOO_LARGE' | null;
} {
  if (lines.length === 0) {
    return { normalized: [], computed: { lines: [], subtotal: '0', vatAmount: '0', total: '0' }, error: 'EMPTY' };
  }
  const scale = minorUnits(currency.trim().toUpperCase());
  const normalized: RecurringSalesLineInput[] = [];
  const computedLines: ComputedLine[] = [];
  let subtotal = money(0);
  let vatTotal = money(0);
  for (const line of lines) {
    const qty = money(line.quantity);
    if (!qty.isFinite() || qty.lte(0)) {
      return { normalized: [], computed: { lines: [], subtotal: '0', vatAmount: '0', total: '0' }, error: 'QUANTITY_INVALID' };
    }
    const price = money(line.unitPrice);
    if (!price.isFinite() || price.lt(0)) {
      return { normalized: [], computed: { lines: [], subtotal: '0', vatAmount: '0', total: '0' }, error: 'PRICE_INVALID' };
    }
    const vatRate = normalizeVatRate(line.vatRate);
    if (!vatRate) {
      return { normalized: [], computed: { lines: [], subtotal: '0', vatAmount: '0', total: '0' }, error: 'VAT_RATE_INVALID' };
    }
    const unit = line.unit && line.unit.trim() !== '' ? line.unit.trim() : null;
    const item: RecurringSalesLineInput = {
      description: line.description.trim(),
      unit,
      quantity: qty.toFixed(),
      unitPrice: price.toFixed(),
      vatRate,
    };
    const amount = qty.times(price).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    const vatAmount = amount.times(ratePercent(vatRate)).dividedBy(100).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    subtotal = subtotal.plus(amount);
    vatTotal = vatTotal.plus(vatAmount);
    normalized.push(item);
    computedLines.push({
      ...item,
      amount: canonical(amount),
      vatAmount: canonical(vatAmount),
    });
  }
  const computed: ComputedDraft = {
    lines: computedLines,
    subtotal: canonical(subtotal),
    vatAmount: canonical(vatTotal),
    total: canonical(subtotal.plus(vatTotal)),
  };
  const allAmounts = [
    computed.subtotal,
    computed.vatAmount,
    computed.total,
    ...computed.lines.flatMap((l) => [l.amount, l.vatAmount]),
  ];
  if (allAmounts.some((v) => money(v).abs().greaterThanOrEqualTo(MAX_TOTAL_EXCLUSIVE))) {
    return { normalized, computed, error: 'TOTAL_TOO_LARGE' };
  }
  return { normalized, computed, error: null };
}

/** Parses jsonb lines from DB (accepting camelCase or snake_case keys) into RecurringSalesLineInput[]. */
export function parseStoredRecurringSalesLines(raw: unknown): RecurringSalesLineInput[] {
  const arr = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  if (!Array.isArray(arr)) return [];
  const out: RecurringSalesLineInput[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const description = typeof rec.description === 'string' ? rec.description.trim() : '';
    const unit = typeof rec.unit === 'string' && rec.unit.trim() !== '' ? rec.unit.trim() : null;
    const quantity = typeof rec.quantity === 'string' ? rec.quantity : typeof rec.quantity === 'number' ? String(rec.quantity) : '0';
    const rawPrice = rec.unitPrice ?? rec.unit_price;
    const unitPrice = typeof rawPrice === 'string' ? rawPrice : typeof rawPrice === 'number' ? String(rawPrice) : '0';
    const rawVat = rec.vatRate ?? rec.vat_rate;
    const vatRate = typeof rawVat === 'string' ? rawVat : '10%';
    if (description === '') continue;
    out.push({ description, unit, quantity, unitPrice, vatRate });
  }
  return out;
}
