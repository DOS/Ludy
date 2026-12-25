// SPDX-License-Identifier: AGPL-3.0-only
// The year-end review of overdue receivables (#6881) as pure functions: nothing here reads the database. The read (receivable-review.ts) hands over the open invoices with the due dates the reminders already use; this
// file counts the whole calendar months past the due date, puts each invoice in the band of Circular 48/2019/TT-BTC Art. 6 cl. 2 pt. a and gives the circular's share of the band as a REFERENCE (30% for 6 months to under
// 1 year, 50% for 1 to under 2 years, 70% for 2 to under 3 years, 100% for 3 years or more; none under 6 months). The circular counts from the original due date and ignores agreed extensions: Ludy holds one due date
// per invoice (the invoice date plus the customer's terms), so that is the one used. Which debts to provide for, and how much, is the accountant's decision (#61); nothing is posted. Money is decimal.js, never JS numbers.
import { RECEIVABLE_REVIEW_ROWS_MAX, type ReceivableReview, type ReceivableReviewBand, RECEIVABLE_REVIEW_BANDS } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { canonical } from './money.ts';

export const REFERENCE_PERCENT: Record<ReceivableReviewBand, string | null> = {
  not_due: null,
  under_6_months: null,
  months_6_to_12: '30',
  years_1_to_2: '50',
  years_2_to_3: '70',
  years_3_plus: '100',
};

export interface ReviewInvoice {
  documentId: string;
  partyId: string;
  partyName: string;
  series: string;
  number: string;
  date: string;
  dueDate: string;
  amountDue: string;
  daysOverdue: number;
  opening?: boolean;
  pausedUntil?: string | null | undefined;
}

// A date plus whole months, the day clamped to the month's last day (31 August + 6 months is the last day of February).
export function addMonthsClamped(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

// Whole calendar months from the due date to the day asked (0 when not yet a month, or not due): the most n for which due date + n months is on or before the day.
export function monthsOverdue(dueDate: string, asOf: string): number {
  if (asOf <= dueDate) return 0;
  const [y1, m1] = dueDate.split('-').map(Number) as [number, number];
  const [y2, m2] = asOf.split('-').map(Number) as [number, number];
  let n = (y2 - y1) * 12 + (m2 - m1);
  while (n > 0 && addMonthsClamped(dueDate, n) > asOf) n -= 1;
  return n;
}

export function bandOf(daysOverdue: number, months: number): ReceivableReviewBand {
  if (daysOverdue <= 0) return 'not_due';
  if (months < 6) return 'under_6_months';
  if (months < 12) return 'months_6_to_12';
  if (months < 24) return 'years_1_to_2';
  if (months < 36) return 'years_2_to_3';
  return 'years_3_plus';
}

export function buildReceivableReview(invoices: readonly ReviewInvoice[], asOf: string, rowsMax: number = RECEIVABLE_REVIEW_ROWS_MAX): Pick<ReceivableReview, 'bands' | 'invoices' | 'overdueTotal' | 'referenceTotal'> & { listed: number } {
  const totals = new Map<ReceivableReviewBand, { count: number; amount: InstanceType<typeof Decimal> }>(RECEIVABLE_REVIEW_BANDS.map((band) => [band, { count: 0, amount: new Decimal(0) }]));
  const rows = invoices.map((invoice) => {
    const months = monthsOverdue(invoice.dueDate, asOf);
    const band = bandOf(invoice.daysOverdue, months);
    const total = totals.get(band);
    if (total) {
      total.count += 1;
      total.amount = total.amount.plus(invoice.amountDue);
    }
    const { opening, pausedUntil, ...rest } = invoice;
    return {
      ...rest,
      partyName: invoice.partyName.slice(0, 300),
      amountDue: canonical(new Decimal(invoice.amountDue)),
      monthsOverdue: months,
      band,
      ...(opening ? { opening: true } : {}),
      ...(pausedUntil ? { pausedUntil } : {}),
    };
  });
  let overdue = new Decimal(0);
  let reference = new Decimal(0);
  const bands = RECEIVABLE_REVIEW_BANDS.map((band) => {
    const { count, amount } = totals.get(band) ?? { count: 0, amount: new Decimal(0) };
    const percent = REFERENCE_PERCENT[band];
    const share = percent === null ? null : amount.times(percent).dividedBy(100);
    if (band !== 'not_due') overdue = overdue.plus(amount);
    if (share !== null) reference = reference.plus(share);
    return { band, count, amount: canonical(amount), referencePercent: percent, referenceAmount: share === null ? null : canonical(share) };
  });
  // Past due only, the largest amount first, then the oldest, then the invoice number and id so the order never changes between two reads.
  const listed = rows
    .filter((row) => row.band !== 'not_due')
    .sort((a, b) => new Decimal(b.amountDue).comparedTo(a.amountDue) || b.daysOverdue - a.daysOverdue || a.series.localeCompare(b.series) || a.number.localeCompare(b.number) || a.documentId.localeCompare(b.documentId));
  return { bands, invoices: listed.slice(0, rowsMax), overdueTotal: canonical(overdue), referenceTotal: canonical(reference), listed: listed.length };
}
