// SPDX-License-Identifier: AGPL-3.0-only
// The reduced-rate worksheet of a period's VAT export (#6647): Section II (goods and services sold in the period) of the form "Giảm thuế giá trị gia tăng theo Nghị quyết số 204/2025/QH15",
// Mẫu số 01 of Phụ lục III to Decree 174/2025/NĐ-CP of 30 June 2025, filed with the VAT return (Article 1(6); applies 1 July 2025 to 31 December 2026). Source of the form: the Official Gazette,
// Công báo số 895 + 896 of 15 July 2025, pages 77 and 78 (https://congbaocdn.chinhphu.vn/CongBaoCP/VanBan/2025/6/45374/57334-1-2025895-896174-2025-nd-cp.pdf). Its Section II columns are
// (1) STT, (2) Tên hàng hóa, dịch vụ, (3) value without VAT, (4) the rate by the rules (10%), (5) the rate after the reduction = (4) x 80% (8%), (6) the VAT reduced = (3) x [(4) - (5)], with the
// totals [07] (column 3) and [08] (column 6). Not here, on purpose: Section I (purchases at 8%, "được khấu trừ": Ludy does not decide which input VAT is deductible, [25] is the accountant's) and
// Section III ([09] = [08] - [06], which needs Section I). The invoices carry no item names in the VAT working, so column (2) is a reference to the invoice, not the name of an item; the accountant
// writes the names when the appendix is made. One row per sale invoice that has an 8% line; column (6) is rounded to the dong per row, half up (the form fixes no rule: the PO's decision on #6647,
// asked of the accountant on #61), and [08] is the sum of the rows. Amounts are decimal strings through decimal.js, never JS numbers.
import { Decimal, money, type Money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import type { RateAmounts } from './vat-return.ts';

// The rate by the rules and the rate after the reduction, in percent: (5) = (4) x 80% (10% minus 2 points).
export const STANDARD_RATE_PERCENT = 10;
export const REDUCED_RATE_PERCENT = 8;
// The invoice fields the worksheet reads (a VatInvoiceView has them; the domain does not import it, domain-pure).
interface ReducedRateInvoice {
  issueDate: string;
  series: string;
  number: string;
  partyName: string;
  rates: readonly RateAmounts[];
  warnings: readonly string[];
}

export interface ReducedRateRow {
  no: number;
  series: string;
  number: string;
  issueDate: string;
  partyName: string;
  // Column (3): the value of the invoice's 8% line without VAT.
  taxable: Money;
  // Column (6): (3) x [(4) - (5)], to the dong.
  reduced: Money;
}

export interface ReducedRateWorksheet {
  rows: ReducedRateRow[];
  // [07], the sum of column (3), and [08], the sum of column (6).
  taxable: Money;
  reduced: Money;
  // Invoices with an 8% line dated outside the time the reduction applies (they carry `reduced_rate_outside_period`): not listed, counted so the sheet can say so.
  outsidePeriod: number;
}

// The VAT reduced on a value: value x (10 - 8) / 100, rounded to the dong, half up (ties away from zero, as for a negative value of an adjustment).
export function reducedVat(taxable: Money): Money {
  return canonical(money(taxable).times(STANDARD_RATE_PERCENT - REDUCED_RATE_PERCENT).dividedBy(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP));
}

// The worksheet of the sales of a period, or null when none of them has an 8% line (the export then has no such sheet).
export function reducedRateWorksheet(sales: readonly ReducedRateInvoice[]): ReducedRateWorksheet | null {
  const rows: ReducedRateRow[] = [];
  let outsidePeriod = 0;
  let taxable = money(0);
  let reduced = money(0);
  let any = false;
  for (const doc of sales) {
    const line = doc.rates.find((r) => r.rate === '8');
    if (!line) continue;
    any = true;
    if (doc.warnings.includes('reduced_rate_outside_period')) {
      outsidePeriod += 1;
      continue;
    }
    const cut = reducedVat(line.taxable);
    rows.push({ no: rows.length + 1, series: doc.series, number: doc.number, issueDate: doc.issueDate, partyName: doc.partyName, taxable: canonical(money(line.taxable)), reduced: cut });
    taxable = taxable.plus(money(line.taxable));
    reduced = reduced.plus(money(cut));
  }
  if (!any) return null;
  return { rows, taxable: canonical(taxable), reduced: canonical(reduced), outsidePeriod };
}
