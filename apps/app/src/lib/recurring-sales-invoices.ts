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
import { Decimal } from '@ludy/l10n-vn';
import type { Locale } from '../i18n/locale.ts';
import { decimalToSend, readDecimal, showDecimal } from './decimal-input.ts';

export const RECURRING_SALES_FILTERS = ['all', 'active', 'paused', 'ended'] as const;
export type RecurringSalesFilter = (typeof RECURRING_SALES_FILTERS)[number];

export const RECURRING_SALES_VAT_RATES = ['0%', '5%', '8%', '10%', 'KCT', 'KKKNT'] as const;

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
}

export interface RecurringScheduleFormErrors {
  name?: 'required';
  dayOfMonth?: 'invalid';
  startDate?: 'required';
  endDate?: 'beforeStart';
  buyerName?: 'required';
  buyerEmail?: 'tooShort';
  lines?: 'invalid';
}

let lineKeySeq = 0;
export function nextLineKey(): string {
  lineKeySeq += 1;
  return `line-${lineKeySeq}`;
}

export function blankRecurringLine(): RecurringScheduleLineForm {
  return {
    id: nextLineKey(),
    description: '',
    unit: '',
    quantity: '1',
    unitPrice: '',
    vatRate: '10%',
  };
}

function normalizeScheduleCurrency(currency: string | undefined): string {
  const code = currency?.trim().toUpperCase();
  return code && code.length > 0 ? code : 'VND';
}

function scheduleMinorUnits(currency: string | undefined): number {
  return CURRENCY_MINOR_UNITS[normalizeScheduleCurrency(currency)] ?? 0;
}

export function blankRecurringForm(defaultSeriesId = '', currency = 'VND'): RecurringScheduleFormState {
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
    lines: [blankRecurringLine()],
    note: '',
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

function parseVatRateDecimal(vatRate: string) {
  const trimmed = vatRate.trim().toUpperCase();
  if (trimmed === 'KCT' || trimmed === 'KKKNT' || trimmed === '0%') return new Decimal(0);
  const pct = /^(\d+(?:\.\d+)?)%$/.exec(trimmed);
  if (pct?.[1]) return new Decimal(pct[1]).div(100);
  const khac = /^KHAC:(\d+(?:\.\d+)?)%?$/.exec(trimmed);
  if (khac?.[1]) return new Decimal(khac[1]).div(100);
  return new Decimal(0);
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

export function filterRecurringSchedules(
  items: readonly RecurringSalesInvoice[],
  statusFilter: RecurringSalesFilter,
  query: string,
): RecurringSalesInvoice[] {
  const needle = query.trim().toLowerCase();
  return items.filter((item) => {
    if (statusFilter !== 'all' && item.status !== statusFilter) return false;
    if (needle === '') return true;
    const haystack = [
      item.name,
      item.buyer.name ?? '',
      item.buyer.taxCode ?? '',
      item.buyer.email ?? '',
      item.note ?? '',
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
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
): RecurringSalesInvoiceCreateInput {
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    name: form.name.trim(),
    cadence: form.cadence,
    dayOfMonth: Number(form.dayOfMonth),
    startDate: form.startDate,
    endDate: form.endDate === '' ? null : form.endDate,
    seriesId: form.seriesId === '' ? null : form.seriesId,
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
      vatRate: line.vatRate,
    })),
    note: orNull(form.note),
  };
}

export function buildUpdateSchedulePayload(
  id: string,
  form: RecurringScheduleFormState,
  locale: Locale,
  legalEntityId: string | undefined,
  currency?: string,
): RecurringSalesInvoiceUpdateInput {
  return {
    id,
    ...buildCreateSchedulePayload(form, locale, legalEntityId, currency),
  };
}
