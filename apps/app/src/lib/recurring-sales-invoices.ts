// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Recurring Sales Invoices UI (Wave 5C-A2; Refs #10101, #10099).
// Uses Decimal from @ludy/l10n-vn for all money arithmetic (zero JS float math).
import {
  CURRENCY_MINOR_UNITS,
  vietnamToday,
  type BuyerKind,
  type RecurringSalesInvoice,
  type RecurringSalesInvoiceCadence,
  type RecurringSalesInvoiceCreateInput,
  type RecurringSalesInvoiceRunStatus,
  type RecurringSalesInvoiceStatus,
  type RecurringSalesInvoiceUpdateInput,
} from '@ludy/kernel-contract';
import { Decimal, normalizeVatRate, parseVatRate, ratePercent } from '@ludy/l10n-vn';
import type { Locale } from '../i18n/locale.ts';
import { decimalToSend, readDecimal, showDecimal } from './decimal-input.ts';

export const RECURRING_SALES_FILTERS = ['all', 'active', 'paused', 'ended'] as const;
export type RecurringSalesFilter = (typeof RECURRING_SALES_FILTERS)[number];

export const RECURRING_SALES_CADENCE_FILTERS = ['all', 'monthly', 'quarterly', 'yearly'] as const;
export type RecurringSalesCadenceFilter = (typeof RECURRING_SALES_CADENCE_FILTERS)[number];

export interface RecurringSalesCadenceCounts {
  all: number;
  monthly: number;
  quarterly: number;
  yearly: number;
}

export interface RecurringSalesCurrencySummary {
  currency: string;
  scheduleCount: number;
  cycleTotal: string;
  estimatedMrr: string;
}

export interface RecurringSalesFilteredSummary {
  scheduleCount: number;
  byCurrency: RecurringSalesCurrencySummary[];
}

export const RECURRING_SALES_VAT_RATES = ['0%', '5%', '8%', '10%', 'KCT', 'KKKNT'] as const;

// Rates offered to an org on the Global pack (as on Sales invoices, #12085). They are suggestions: any percentage from
// 0 to 100, with up to six decimals, may be typed.
export const RECURRING_SALES_INTL_TAX_RATES = ['0%', '5%', '7%', '8%', '9%', '10%', '15%', '20%'] as const;

const EXEMPT_WORDS = new Set(['kct', 'exempt', 'tax-exempt', 'tax exempt', 'not subject to tax', 'không chịu thuế', 'khong chiu thue', 'miễn thuế', 'mien thue']);
const UNDECLARED_WORDS = new Set(['kkknt', 'not declared', 'không kê khai', 'khong ke khai']);
const INTL_RATE_RE = /^(?:khac:)?(\d{1,3}(?:\.\d{1,6})?) ?%?$/;

/**
 * Reads a tax rate typed by a person on a Global org ("8.25", "7,5%", "Exempt") into the code the server stores, or null
 * when it is not a rate from 0% to 100%. The server keeps a rate outside the Vietnam list as KHAC:<ratio>%.
 */
export function normalizeIntlTaxRate(raw: string): string | null {
  const text = raw.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
  if (EXEMPT_WORDS.has(text)) return 'KCT';
  if (UNDECLARED_WORDS.has(text)) return 'KKKNT';
  const match = INTL_RATE_RE.exec(text.replace(/(\d),(\d)/, '$1.$2'));
  if (!match?.[1]) return null;
  const parsed = parseVatRate(match[1]);
  if (parsed.kind !== 'percent') return null;
  const plain = `${parsed.percent.toFixed()}%`;
  return normalizeVatRate(plain) ?? `KHAC:${plain}`;
}

/** The stored rate as a Global org reads it: "KHAC:8.25%" is "8.25%", and the exemption codes are their labels. */
export function intlTaxRateText(rate: string, labels: { exempt: string; undeclared: string }): string {
  if (rate === 'KCT') return labels.exempt;
  if (rate === 'KKKNT') return labels.undeclared;
  return rate.replace(/^KHAC:(?=[\d.]+%$)/, '');
}

export interface RecurringScheduleLineForm {
  id: string;
  description: string;
  unit: string;
  quantity: string;
  unitPrice: string;
  vatRate: string;
}

export interface RecurringScheduleFormState {
  id: string | null;
  currency?: string;
  name: string;
  cadence: RecurringSalesInvoiceCadence;
  dayOfMonth: string;
  startDate: string;
  endDate: string;
  seriesId: string;
  buyerKind: BuyerKind;
  buyerPartyId: string | null;
  buyerName: string;
  buyerTaxCode: string;
  buyerAddress: string;
  buyerEmail: string;
  lines: RecurringScheduleLineForm[];
  note: string;
  attachPaymentLink: boolean;
}

export interface RecurringScheduleFormErrors {
  name?: 'required';
  dayOfMonth?: 'invalid';
  startDate?: 'required';
  endDate?: 'beforeStart';
  buyerName?: 'required';
  buyerEmail?: 'tooShort';
  lines?: 'invalid' | 'taxRate';
}

let lineKeySeq = 0;
export function nextLineKey(): string {
  lineKeySeq += 1;
  return `line-${lineKeySeq}`;
}

export function blankRecurringLine(isInternational = false): RecurringScheduleLineForm {
  return {
    id: nextLineKey(),
    description: '',
    unit: '',
    quantity: '1',
    unitPrice: '',
    vatRate: isInternational ? '0%' : '10%',
  };
}

export function normalizeScheduleCurrency(currency: string | undefined, fallback = 'VND'): string {
  const code = currency?.trim().toUpperCase();
  if (code && code.length > 0) return code;
  const fallbackCode = fallback.trim().toUpperCase();
  return fallbackCode.length > 0 ? fallbackCode : 'VND';
}

export function scheduleMinorUnits(currency: string | undefined): number {
  return CURRENCY_MINOR_UNITS[normalizeScheduleCurrency(currency)] ?? 0;
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

function parseStrictDecimal(raw: string | null | undefined): InstanceType<typeof Decimal> | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !STRICT_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

function foldSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

export function blankRecurringForm(
  defaultSeriesId = '',
  currency = 'VND',
  isInternational = false,
): RecurringScheduleFormState {
  return {
    id: null,
    currency: normalizeScheduleCurrency(currency),
    name: '',
    cadence: 'monthly',
    dayOfMonth: '1',
    startDate: vietnamToday(),
    endDate: '',
    seriesId: defaultSeriesId,
    buyerKind: 'business',
    buyerPartyId: null,
    buyerName: '',
    buyerTaxCode: '',
    buyerAddress: '',
    buyerEmail: '',
    lines: [blankRecurringLine(isInternational)],
    note: '',
    attachPaymentLink: false,
  };
}

export function recurringFormFromSchedule(
  schedule: RecurringSalesInvoice,
  locale: Locale,
): RecurringScheduleFormState {
  return {
    id: schedule.id,
    currency: normalizeScheduleCurrency(schedule.currency),
    name: schedule.name,
    cadence: schedule.cadence,
    dayOfMonth: String(schedule.dayOfMonth),
    startDate: schedule.startDate,
    endDate: schedule.endDate ?? '',
    seriesId: schedule.seriesId ?? '',
    buyerKind: schedule.buyer.kind,
    buyerPartyId: schedule.buyer.partyId,
    buyerName: schedule.buyer.name ?? '',
    buyerTaxCode: schedule.buyer.taxCode ?? '',
    buyerAddress: schedule.buyer.address ?? '',
    buyerEmail: schedule.buyer.email ?? '',
    lines:
      schedule.lines.length > 0
        ? schedule.lines.map((line) => ({
            id: nextLineKey(),
            description: line.description,
            unit: line.unit ?? '',
            quantity: showDecimal(line.quantity, locale),
            unitPrice: showDecimal(line.unitPrice, locale),
            vatRate: line.vatRate,
          }))
        : [blankRecurringLine()],
    note: schedule.note ?? '',
    attachPaymentLink: Boolean(schedule.attachPaymentLink),
  };
}

/**
 * Computes estimated monthly recurring revenue across active schedules only,
 * normalizing quarterly (/3) and yearly (/12) schedules using Decimal arithmetic.
 */
export function computeMonthlyEstimatedVnd(
  items: readonly RecurringSalesInvoice[],
  currency = 'VND',
): string {
  const minor = scheduleMinorUnits(currency);
  let sum = new Decimal(0);
  for (const item of items) {
    if (item.status !== 'active') continue;
    try {
      const total = new Decimal(item.total);
      if (item.cadence === 'monthly') {
        sum = sum.plus(total);
      } else if (item.cadence === 'quarterly') {
        sum = sum.plus(total.div(3));
      } else {
        sum = sum.plus(total.div(12));
      }
    } catch {
      continue;
    }
  }
  return sum.toDecimalPlaces(minor, Decimal.ROUND_HALF_UP).toFixed(minor);
}

// A rate that cannot be sent (above 100%, unreadable) previews as no tax, as the server's own reader does.
function parseVatRateDecimal(vatRate: string) {
  return ratePercent(normalizeIntlTaxRate(vatRate) ?? vatRate).div(100);
}

/**
 * Computes live preview subtotal, VAT amount, and grand total for form lines using Decimal.
 */
export function computeLineDraftTotals(
  lines: readonly Pick<RecurringScheduleLineForm, 'quantity' | 'unitPrice' | 'vatRate'>[],
  locale: Locale,
  currency = 'VND',
): { subtotal: string; vatAmount: string; total: string } {
  const minor = scheduleMinorUnits(currency);
  let subtotal = new Decimal(0);
  let vatAmount = new Decimal(0);
  for (const line of lines) {
    const qtyRead = readDecimal(line.quantity, locale);
    const priceRead = readDecimal(line.unitPrice, locale);
    if (qtyRead.kind !== 'ok' || priceRead.kind !== 'ok') continue;
    try {
      const qty = new Decimal(qtyRead.value);
      const price = new Decimal(priceRead.value);
      if (qty.isNegative() || price.isNegative()) continue;
      const lineAmount = qty.times(price).toDecimalPlaces(minor, Decimal.ROUND_HALF_UP);
      const lineVat = lineAmount
        .times(parseVatRateDecimal(line.vatRate))
        .toDecimalPlaces(minor, Decimal.ROUND_HALF_UP);
      subtotal = subtotal.plus(lineAmount);
      vatAmount = vatAmount.plus(lineVat);
    } catch {
      // Ignore malformed partial user input while typing.
    }
  }
  const total = subtotal.plus(vatAmount);
  return {
    subtotal: subtotal.toFixed(minor),
    vatAmount: vatAmount.toFixed(minor),
    total: total.toFixed(minor),
  };
}

/**
 * Computes estimated monthly recurring revenue for a single schedule using Decimal arithmetic:
 * active schedules contribute monthly = total, quarterly = total / 3, yearly = total / 12,
 * rounded to currency minor units; paused and ended schedules contribute zero MRR.
 */
export function computeScheduleEstimatedMrr(
  schedule: Pick<RecurringSalesInvoice, 'status' | 'total' | 'cadence' | 'currency'>,
  fallbackCurrency = 'VND',
): string {
  const currency = normalizeScheduleCurrency(schedule.currency, fallbackCurrency);
  const minor = scheduleMinorUnits(currency);
  if (schedule.status !== 'active') {
    return new Decimal(0).toFixed(minor);
  }
  const total = parseStrictDecimal(schedule.total);
  if (total === null) {
    return new Decimal(0).toFixed(minor);
  }
  const monthly =
    schedule.cadence === 'monthly'
      ? total
      : schedule.cadence === 'quarterly'
        ? total.div(3)
        : total.div(12);
  const rounded = monthly.toDecimalPlaces(minor, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? new Decimal(0).toFixed(minor) : rounded.toFixed(minor);
}

/**
 * Counts schedules across cadence filter pills (all / monthly / quarterly / yearly).
 */
export function summarizeRecurringCadences(
  items: readonly Pick<RecurringSalesInvoice, 'cadence'>[],
): RecurringSalesCadenceCounts {
  let monthly = 0;
  let quarterly = 0;
  let yearly = 0;
  for (const item of items) {
    if (item.cadence === 'monthly') monthly += 1;
    else if (item.cadence === 'quarterly') quarterly += 1;
    else if (item.cadence === 'yearly') yearly += 1;
  }
  return {
    all: items.length,
    monthly,
    quarterly,
    yearly,
  };
}

/**
 * Computes filtered cycle totals (all visible rows) and active estimated MRR (active schedules only)
 * strictly via decimal.js, grouped by currency when the filtered subset contains mixed currencies.
 */
export function summarizeFilteredRecurringSchedules(
  items: readonly Pick<RecurringSalesInvoice, 'status' | 'total' | 'cadence' | 'currency'>[],
  defaultCurrency = 'VND',
): RecurringSalesFilteredSummary {
  const primaryCurrency = normalizeScheduleCurrency(defaultCurrency);
  const buckets = new Map<
    string,
    {
      scheduleCount: number;
      cycleSum: InstanceType<typeof Decimal>;
      monthlySum: InstanceType<typeof Decimal>;
      quarterlySum: InstanceType<typeof Decimal>;
      yearlySum: InstanceType<typeof Decimal>;
    }
  >();

  for (const item of items) {
    const currency = normalizeScheduleCurrency(item.currency, primaryCurrency);
    let bucket = buckets.get(currency);
    if (!bucket) {
      bucket = {
        scheduleCount: 0,
        cycleSum: new Decimal(0),
        monthlySum: new Decimal(0),
        quarterlySum: new Decimal(0),
        yearlySum: new Decimal(0),
      };
      buckets.set(currency, bucket);
    }
    bucket.scheduleCount += 1;
    const total = parseStrictDecimal(item.total);
    if (total === null) continue;
    bucket.cycleSum = bucket.cycleSum.plus(total);
    if (item.status !== 'active') continue;
    if (item.cadence === 'monthly') {
      bucket.monthlySum = bucket.monthlySum.plus(total);
    } else if (item.cadence === 'quarterly') {
      bucket.quarterlySum = bucket.quarterlySum.plus(total);
    } else {
      bucket.yearlySum = bucket.yearlySum.plus(total);
    }
  }

  const currencies = [...buckets.keys()].sort((a, b) => {
    if (a === primaryCurrency && b !== primaryCurrency) return -1;
    if (b === primaryCurrency && a !== primaryCurrency) return 1;
    return a.localeCompare(b);
  });

  const byCurrency: RecurringSalesCurrencySummary[] = currencies.map((currency) => {
    const bucket = buckets.get(currency)!;
    const minor = scheduleMinorUnits(currency);
    const cycleRounded = bucket.cycleSum.toDecimalPlaces(minor, Decimal.ROUND_HALF_UP);
    // Combine exact monthly/quarterly/yearly sums before a single division by 12 so repeating
    // decimals never truncate below exact half-minor-unit ROUND_HALF_UP boundaries.
    const mrrExact = bucket.monthlySum
      .times(12)
      .plus(bucket.quarterlySum.times(4))
      .plus(bucket.yearlySum)
      .div(12);
    const mrrRounded = mrrExact.toDecimalPlaces(minor, Decimal.ROUND_HALF_UP);
    return {
      currency,
      scheduleCount: bucket.scheduleCount,
      cycleTotal: cycleRounded.isZero() ? new Decimal(0).toFixed(minor) : cycleRounded.toFixed(minor),
      estimatedMrr: mrrRounded.isZero() ? new Decimal(0).toFixed(minor) : mrrRounded.toFixed(minor),
    };
  });

  return {
    scheduleCount: items.length,
    byCurrency,
  };
}

export function filterRecurringSchedules(
  items: readonly RecurringSalesInvoice[],
  statusFilter: RecurringSalesFilter,
  query: string,
  cadenceFilter: RecurringSalesCadenceFilter = 'all',
): RecurringSalesInvoice[] {
  const needle = query.trim().toLowerCase();
  const foldedNeedle = foldSearchText(needle);
  return items.filter((item) => {
    if (statusFilter !== 'all' && item.status !== statusFilter) return false;
    if (cadenceFilter !== 'all' && item.cadence !== cadenceFilter) return false;
    if (needle === '') return true;
    const joined = [
      item.name,
      item.buyer.name ?? '',
      item.buyer.taxCode ?? '',
      item.buyer.email ?? '',
      item.note ?? '',
    ].join(' ');
    return joined.toLowerCase().includes(needle) || foldSearchText(joined).includes(foldedNeedle);
  });
}

export function recurringStatusBadgeVariant(
  status: RecurringSalesInvoiceStatus,
): 'default' | 'secondary' | 'outline' {
  if (status === 'active') return 'default';
  if (status === 'paused') return 'secondary';
  return 'outline';
}

export function recurringRunStatusBadgeVariant(
  status: RecurringSalesInvoiceRunStatus,
): 'default' | 'destructive' {
  return status === 'generated' ? 'default' : 'destructive';
}

const DECIMAL_WIRE_RE = /^\d{1,12}(\.\d{1,6})?$/;

export function isRecurringLineQuantityInvalid(quantity: string, locale: Locale): boolean {
  const qty = decimalToSend(quantity, locale);
  return !DECIMAL_WIRE_RE.test(qty) || new Decimal(qty).lte(0);
}

export function isRecurringLineUnitPriceInvalid(unitPrice: string, locale: Locale): boolean {
  const price = decimalToSend(unitPrice, locale);
  return !DECIMAL_WIRE_RE.test(price);
}

export function validateRecurringScheduleForm(
  form: RecurringScheduleFormState,
  locale: Locale,
  isInternational = false,
): RecurringScheduleFormErrors {
  const errors: RecurringScheduleFormErrors = {};
  if (form.name.trim() === '') errors.name = 'required';
  const day = Number(form.dayOfMonth);
  if (!Number.isInteger(day) || day < 1 || day > 31) errors.dayOfMonth = 'invalid';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.startDate)) errors.startDate = 'required';
  if (form.endDate !== '' && /^\d{4}-\d{2}-\d{2}$/.test(form.startDate) && form.endDate < form.startDate) {
    errors.endDate = 'beforeStart';
  }
  if (form.buyerKind !== 'consumer' && form.buyerName.trim() === '') {
    errors.buyerName = 'required';
  }
  const trimmedEmail = form.buyerEmail.trim();
  if (form.buyerKind !== 'consumer' && trimmedEmail !== '' && trimmedEmail.length < 3) {
    errors.buyerEmail = 'tooShort';
  }
  if (form.lines.length === 0) {
    errors.lines = 'invalid';
  } else {
    for (const line of form.lines) {
      if (
        line.description.trim() === '' ||
        isRecurringLineQuantityInvalid(line.quantity, locale) ||
        isRecurringLineUnitPriceInvalid(line.unitPrice, locale)
      ) {
        errors.lines = 'invalid';
        break;
      }
      if (isInternational && normalizeIntlTaxRate(line.vatRate) === null) errors.lines = 'taxRate';
    }
  }
  return errors;
}

const orNull = (value: string): string | null => {
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
};

export function buildCreateSchedulePayload(
  form: RecurringScheduleFormState,
  locale: Locale,
  legalEntityId: string | undefined,
  currency?: string,
  isInternational = false,
): RecurringSalesInvoiceCreateInput {
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    name: form.name.trim(),
    cadence: form.cadence,
    dayOfMonth: Number(form.dayOfMonth),
    startDate: form.startDate,
    endDate: form.endDate === '' ? null : form.endDate,
    // An invoice series belongs to Vietnam e-invoices, and a Global org has no picker to see or clear one.
    seriesId: isInternational || form.seriesId === '' ? null : form.seriesId,
    currency: normalizeScheduleCurrency(currency ?? form.currency),
    buyer:
      form.buyerKind === 'consumer'
        ? { kind: 'consumer', partyId: null, taxCode: null, name: null, address: null, email: null }
        : {
            kind: form.buyerKind,
            partyId: form.buyerPartyId,
            taxCode: orNull(form.buyerTaxCode),
            name: orNull(form.buyerName),
            address: orNull(form.buyerAddress),
            email: orNull(form.buyerEmail),
          },
    lines: form.lines.map((line) => ({
      description: line.description.trim(),
      unit: orNull(line.unit),
      quantity: decimalToSend(line.quantity, locale),
      unitPrice: decimalToSend(line.unitPrice, locale),
      vatRate: isInternational ? (normalizeIntlTaxRate(line.vatRate) ?? line.vatRate) : line.vatRate,
    })),
    note: orNull(form.note),
    attachPaymentLink: isInternational ? false : form.attachPaymentLink,
  };
}

export function buildUpdateSchedulePayload(
  id: string,
  form: RecurringScheduleFormState,
  locale: Locale,
  legalEntityId: string | undefined,
  currency?: string,
  isInternational = false,
): RecurringSalesInvoiceUpdateInput {
  return {
    id,
    ...buildCreateSchedulePayload(form, locale, legalEntityId, currency, isInternational),
  };
}
