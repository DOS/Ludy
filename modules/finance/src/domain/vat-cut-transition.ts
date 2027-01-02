// SPDX-License-Identifier: AGPL-3.0-only
// Screening of sales invoices around the end of the 8% VAT rate (issue #14427, Official Letter 10129/CT-VP of 2026-12-31). Pure: no database, no model, every amount through decimal.js.
// Four signals, each a prompt to check and never a conclusion: a spike in the last half of the last month, an 8% invoice dated after the end, an invoice on the other side of the end from
// its sale or delivery, and a high-value invoice near the end with no payment or document linked. A spike can be ordinary (season, promotion, one large contract), so it weighs least.
// The end date is read from REDUCED_RATE_PERIODS: a period added there moves the window, nothing here holds it.
import type { VatCutFindingCodeContract } from '@ludy/kernel-contract';
import { Decimal, money, type DecimalValue, type Money } from '@ludy/l10n-vn';
import { reducedEnd } from './einvoice-correction-rate.ts';
import { canonical } from './money.ts';

// The invoices near the end are those dated from this day of the last month, and up to the day before it in the month after.
export const VAT_CUT_LATE_FROM_DAY = 16;
export const VAT_CUT_BASELINE_MONTHS = 3;
// Fewer active months than this say too little about what is usual for the business.
export const VAT_CUT_MIN_BASELINE_MONTHS = 2;
export const VAT_CUT_SPIKE_RATIO = '2';
export const VAT_CUT_SPIKE_MIN_VALUE_INCREASE = '50000000';
export const VAT_CUT_SPIKE_MIN_COUNT_INCREASE = 10;
export const VAT_CUT_HIGH_VALUE = '20000000';
// The invoices listed per finding, the largest first; the finding's own count covers all of them.
export const VAT_CUT_INVOICES_PER_FINDING = 20;

export interface VatCutWindow {
  // 'before': the last month of the rate; 'after': the month that follows; 'later': any month after that, where only the rate is checked.
  stage: 'before' | 'after' | 'later';
  endDate: string;
}

const two = (n: number) => String(n).padStart(2, '0');

function addMonths(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const index = y * 12 + (m - 1) + delta;
  return `${Math.floor(index / 12)}-${two((index % 12) + 1)}`;
}

export function vatCutWindow(month: string, endDate: string = reducedEnd()): VatCutWindow | null {
  const last = endDate.slice(0, 7);
  if (month < last) return null;
  if (month === last) return { stage: 'before', endDate };
  return { stage: month === addMonths(last, 1) ? 'after' : 'later', endDate };
}

/** The months a late spike is compared with, oldest first. */
export function vatCutBaselineMonths(endDate: string): string[] {
  return Array.from({ length: VAT_CUT_BASELINE_MONTHS }, (_, i) => addMonths(endDate.slice(0, 7), i - VAT_CUT_BASELINE_MONTHS));
}

export interface VatCutMonthSales {
  month: string;
  // Every sales invoice of the month: a month with none is not an active month.
  monthCount: number;
  // From VAT_CUT_LATE_FROM_DAY to the end of the month.
  lateCount: number;
  lateValue: Money;
}

export interface VatCutSpike {
  lateCount: number;
  lateValue: Money;
  baselineMonths: number;
  baselineCount: Money;
  baselineValue: Money;
}

/** The late spike, or null when there is none or too little history to compare with. Like is compared with like: the same half of each month. */
export function findVatCutSpike(sales: readonly VatCutMonthSales[], endDate: string): VatCutSpike | null {
  const late = sales.find((s) => s.month === endDate.slice(0, 7));
  if (!late || late.lateCount === 0) return null;
  const months = new Set(vatCutBaselineMonths(endDate));
  const baseline = sales.filter((s) => months.has(s.month) && s.monthCount > 0);
  if (baseline.length < VAT_CUT_MIN_BASELINE_MONTHS) return null;
  const averageValue = baseline.reduce((sum, s) => sum.plus(money(s.lateValue)), money(0)).dividedBy(baseline.length);
  const averageCount = baseline.reduce((sum, s) => sum.plus(s.lateCount), new Decimal(0)).dividedBy(baseline.length);
  const value = money(late.lateValue);
  const count = new Decimal(late.lateCount);
  const spikes = (now: DecimalValue, usual: DecimalValue, minIncrease: string | number) =>
    now.greaterThanOrEqualTo(usual.times(VAT_CUT_SPIKE_RATIO)) && now.minus(usual).greaterThanOrEqualTo(minIncrease);
  if (!spikes(value, averageValue, VAT_CUT_SPIKE_MIN_VALUE_INCREASE) && !spikes(count, averageCount, VAT_CUT_SPIKE_MIN_COUNT_INCREASE)) return null;
  return {
    lateCount: late.lateCount,
    lateValue: canonical(value),
    baselineMonths: baseline.length,
    baselineCount: canonical(averageCount.toDecimalPlaces(1, Decimal.ROUND_HALF_UP)),
    baselineValue: canonical(averageValue.toDecimalPlaces(0, Decimal.ROUND_HALF_UP)),
  };
}

export interface VatCutInvoiceInput {
  id: string;
  series: string;
  number: string;
  invoiceDate: string;
  counterparty: string | null;
  total: Money;
  // The sale date on the issued e-invoice draft, when it has one of its own.
  saleDate: string | null;
  // The first and the last delivery of the order lines the invoice bills.
  firstDelivery: string | null;
  lastDelivery: string | null;
}

/** The date that puts the sale or a delivery on the other side of the end from the invoice, or null when they agree or nothing is known. */
export function vatCutDateAcross(
  invoice: Pick<VatCutInvoiceInput, 'invoiceDate' | 'saleDate' | 'firstDelivery' | 'lastDelivery'>,
  endDate: string,
): string | null {
  const before = invoice.invoiceDate <= endDate;
  for (const date of [invoice.saleDate, invoice.firstDelivery, invoice.lastDelivery]) {
    if (date !== null && (date <= endDate) !== before) return date;
  }
  return null;
}

/** Whether a missing payment or document is worth asking about: a high-value invoice dated in the half-months on each side of the end. */
export function needsVatCutEvidence(invoice: Pick<VatCutInvoiceInput, 'invoiceDate' | 'total'>, endDate: string): boolean {
  if (!money(invoice.total).greaterThanOrEqualTo(VAT_CUT_HIGH_VALUE)) return false;
  const last = endDate.slice(0, 7);
  return invoice.invoiceDate >= `${last}-${two(VAT_CUT_LATE_FROM_DAY)}` && invoice.invoiceDate < `${addMonths(last, 1)}-${two(VAT_CUT_LATE_FROM_DAY)}`;
}

export interface VatCutInvoice {
  id: string;
  findingCode: Exclude<VatCutFindingCodeContract, 'vat_cut_late_spike'>;
  reference: string;
  invoiceDate: string;
  // The sale or delivery date across the end, for a timing finding only.
  relatedDate: string | null;
  counterparty: string | null;
  amount: Money;
}

export interface VatCutGroup {
  count: number;
  total: Money;
  invoices: VatCutInvoice[];
}

export interface VatCutTransitionFacts {
  window: VatCutWindow;
  spike: VatCutSpike | null;
  rateAfterEnd: VatCutGroup;
  timing: VatCutGroup;
  missingEvidence: VatCutGroup;
  // More invoices than one read takes: the counts are then a lower bound.
  truncated: boolean;
}

export interface VatCutTransitionReport {
  stage: VatCutWindow['stage'];
  endDate: string;
  spike: VatCutSpike | null;
  invoices: VatCutInvoice[];
  truncated: boolean;
}

/** One finding's invoices: all of them counted, the largest listed. A correction that lowers an invoice has a negative total and counts by its size. */
export function vatCutGroup(
  findingCode: VatCutInvoice['findingCode'],
  rows: ReadonlyArray<Pick<VatCutInvoiceInput, 'id' | 'series' | 'number' | 'invoiceDate' | 'counterparty' | 'total'> & { relatedDate?: string | null }>,
): VatCutGroup {
  const invoices = rows.map((r) => ({
    id: r.id,
    findingCode,
    reference: [r.series, r.number].filter((part) => part !== '').join(' '),
    invoiceDate: r.invoiceDate,
    relatedDate: r.relatedDate ?? null,
    counterparty: r.counterparty,
    amount: canonical(money(r.total).abs()),
  }));
  invoices.sort((a, b) => money(b.amount).comparedTo(money(a.amount)) || (a.id < b.id ? -1 : 1));
  return {
    count: invoices.length,
    total: canonical(invoices.reduce((sum, i) => sum.plus(money(i.amount)), money(0))),
    invoices: invoices.slice(0, VAT_CUT_INVOICES_PER_FINDING),
  };
}

export interface VatCutFinding {
  code: VatCutFindingCodeContract;
  severity: 'high' | 'medium' | 'low';
  count: number;
  amount: Money;
}

/** The findings of the screening. None blocks a period: a person checks each and records the explanation. */
export function vatCutFindings(facts: VatCutTransitionFacts): VatCutFinding[] {
  const out: VatCutFinding[] = [];
  if (facts.spike) out.push({ code: 'vat_cut_late_spike', severity: 'low', count: facts.spike.lateCount, amount: facts.spike.lateValue });
  const group = (code: VatCutFindingCodeContract, severity: VatCutFinding['severity'], g: VatCutGroup) => {
    if (g.count > 0) out.push({ code, severity, count: g.count, amount: g.total });
  };
  group('vat_cut_rate_after_end', 'high', facts.rateAfterEnd);
  group('vat_cut_timing_mismatch', 'medium', facts.timing);
  group('vat_cut_missing_evidence', 'medium', facts.missingEvidence);
  return out;
}

export function vatCutReport(facts: VatCutTransitionFacts): VatCutTransitionReport {
  return {
    stage: facts.window.stage,
    endDate: facts.window.endDate,
    spike: facts.spike,
    invoices: [...facts.rateAfterEnd.invoices, ...facts.timing.invoices, ...facts.missingEvidence.invoices],
    truncated: facts.truncated,
  };
}
