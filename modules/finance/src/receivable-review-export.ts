// SPDX-License-Identifier: AGPL-3.0-only
// Excel export of the overdue receivables by invoice (#6894, follow-up of #6881; Global pack & book-currency parity #12571) for the accountant's year-end working papers: one sheet with a header block (the reference-only
// caution), the aging bands with reference shares, and one row per overdue invoice. Same cell rules as the other exports (export.ts): amounts exact with book-currency minor-unit precision, text never read as a formula.
// Vietnam orgs keep Vietnamese labels and Circular 48/2019/TT-BTC Art. 6 wording unchanged; Global orgs emit English/international headers, ISO dates, and ASC 326 / FRS 102 / IFRS for SMEs allowance-review framing.
import ExcelJS from 'exceljs';
import { CURRENCY_MINOR_UNITS, type ReceivableReview, type ReceivableReviewBand } from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { setTextCell as setText } from './export.ts';

const EXCEL_SIGNIFICANT_DIGITS = 15;
const TEXT_FORMAT = '@';

const BAND_LABELS: Record<ReceivableReviewBand, string> = {
  not_due: 'Chưa đến hạn',
  under_6_months: 'Quá hạn dưới 6 tháng',
  months_6_to_12: 'Từ 6 tháng đến dưới 1 năm',
  years_1_to_2: 'Từ 1 năm đến dưới 2 năm',
  years_2_to_3: 'Từ 2 năm đến dưới 3 năm',
  years_3_plus: 'Từ 3 năm trở lên',
};

const BAND_LABELS_GLOBAL: Record<ReceivableReviewBand, string> = {
  not_due: 'Not yet due',
  under_6_months: 'Overdue, under 6 months',
  months_6_to_12: '6 months to under 1 year',
  years_1_to_2: '1 year to under 2 years',
  years_2_to_3: '2 years to under 3 years',
  years_3_plus: '3 years or more',
};

// The caution the card shows, at the top of the file: the shares are a reference, not a provision.
export const RECEIVABLE_REVIEW_CAUTION =
  'Tỷ lệ chỉ là mức tham khảo theo Thông tư 48/2019/TT-BTC Điều 6, tính từ hạn thanh toán mà hệ thống đang giữ (ngày hóa đơn cộng điều khoản thanh toán của khách). Đây không phải khoản dự phòng đã hạch toán hay được trừ thuế: kế toán quyết định khoản nào cần trích và trích bao nhiêu.';

// International allowance-review caution for Global pack orgs (ASC 326 / FRS 102 / IFRS for SMEs).
export const RECEIVABLE_REVIEW_CAUTION_GLOBAL =
  'Reference aging rates are review guidelines only and are not a booked or tax-deductible allowance under US GAAP (ASC 326), UK GAAP (FRS 102), or IFRS for SMEs. Due dates are calculated from invoice dates plus customer payment terms. Your accountant decides which receivables require an allowance and how much to provide.';

const dateLabel = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;

function resolveCurrencyMinorUnits(currency: string | undefined): number {
  if (!currency) return 0;
  const code = currency.trim().toUpperCase();
  return CURRENCY_MINOR_UNITS[code] ?? 2;
}

/**
 * Writes a monetary amount with exact decimal.js precision and book-currency minor-unit formatting
 * (whole `#,##0` for VND/JPY/KRW, decimal `#,##0.00` for USD/EUR/GBP, 3dp for KWD/BHD). Falls back
 * to right-aligned exact text if the number exceeds Excel's 15 significant digits.
 */
function setCurrencyMoney(cell: ExcelJS.Cell, amount: string, currency: string | undefined): void {
  const exact = money(amount);
  const places = Math.max(resolveCurrencyMinorUnits(currency), exact.decimalPlaces());
  const numFmt = places === 0 ? '#,##0' : `#,##0.${'0'.repeat(places)}`;
  if (exact.isZero()) {
    cell.value = 0;
    cell.numFmt = numFmt;
    return;
  }
  const canonical = exact.toFixed();
  if (exact.precision(true) <= EXCEL_SIGNIFICANT_DIGITS) {
    const asNumber = Number(canonical);
    if (Number.isFinite(asNumber) && new Decimal(String(asNumber)).eq(exact)) {
      cell.value = asNumber;
      cell.numFmt = numFmt;
      return;
    }
  }
  cell.value = exact.toFixed(places);
  cell.numFmt = TEXT_FORMAT;
  cell.alignment = { horizontal: 'right' };
}

function globalOverdueLabel(days: number, months: number): string {
  return `${days} ${days === 1 ? 'day' : 'days'} (${months} ${months === 1 ? 'month' : 'months'})`;
}

// brand: the product name users see (BRAND_NAME, #1045), as the file's creator.
export async function buildReceivableReviewWorkbook(review: ReceivableReview, orgName: string, brand = 'Ludy'): Promise<Uint8Array> {
  const isGlobal = review.localizationPack === 'global';
  const currency = review.currency?.trim().toUpperCase() || (isGlobal ? 'USD' : 'VND');
  const bandLabels = isGlobal ? BAND_LABELS_GLOBAL : BAND_LABELS;

  const workbook = new ExcelJS.Workbook();
  workbook.creator = brand;
  workbook.title = isGlobal
    ? `Overdue receivables by invoice - ${orgName}`
    : `Công nợ phải thu quá hạn theo hóa đơn ${orgName}`;
  const sheet = workbook.addWorksheet(isGlobal ? 'Overdue Receivables' : 'Nợ phải thu quá hạn');
  sheet.columns = [
    { key: 'a', width: 34 },
    { key: 'b', width: 32 },
    { key: 'c', width: 14 },
    { key: 'd', width: 22 },
    { key: 'e', width: 18 },
    { key: 'f', width: 28 },
  ];
  const note = (text: string, bold = false) => {
    const row = sheet.addRow([]);
    setText(row.getCell('a'), text);
    if (bold) row.font = { bold: true };
  };
  note(
    isGlobal
      ? `Overdue receivables by invoice as of ${review.asOf} (${currency})`
      : `Công nợ phải thu quá hạn theo từng hóa đơn, tính đến ngày ${dateLabel(review.asOf)}`,
    true,
  );
  note(isGlobal ? RECEIVABLE_REVIEW_CAUTION_GLOBAL : RECEIVABLE_REVIEW_CAUTION);
  if (review.truncated) {
    note(
      isGlobal
        ? 'List is incomplete: a read limit was reached.'
        : 'Danh sách chưa đầy đủ: một giới hạn đọc đã bị chạm.',
    );
  }
  sheet.addRow([]);

  const bandHead = sheet.addRow([]);
  const bandHeaders: ReadonlyArray<readonly [string, string]> = isGlobal
    ? [
        ['a', 'Aging band'],
        ['b', 'Invoices'],
        ['c', 'Reference rate (%)'],
        ['d', `Amount due (${currency})`],
        ['e', `Reference allowance (${currency})`],
      ]
    : [
        ['a', 'Thời gian quá hạn'],
        ['b', 'Số hóa đơn'],
        ['c', 'Tỷ lệ tham khảo (%)'],
        ['d', 'Còn phải thu'],
        ['e', 'Mức tham khảo'],
      ];
  bandHeaders.forEach(([key, title]) => setText(bandHead.getCell(key), title));
  bandHead.font = { bold: true };
  for (const band of review.bands) {
    const row = sheet.addRow([]);
    setText(row.getCell('a'), bandLabels[band.band]);
    row.getCell('b').value = band.count;
    setText(row.getCell('c'), band.referencePercent ?? '');
    setCurrencyMoney(row.getCell('d'), band.amount, currency);
    if (band.referenceAmount === null) setText(row.getCell('e'), '');
    else setCurrencyMoney(row.getCell('e'), band.referenceAmount, currency);
  }
  const total = sheet.addRow([]);
  setText(total.getCell('a'), isGlobal ? 'Total overdue' : 'Tổng quá hạn');
  setCurrencyMoney(total.getCell('d'), review.overdueTotal, currency);
  setCurrencyMoney(total.getCell('e'), review.referenceTotal, currency);
  total.font = { bold: true };
  if (!money(review.undated).isZero()) {
    const undated = sheet.addRow([]);
    setText(
      undated.getCell('a'),
      isGlobal
        ? 'Unallocated balance (not tied to an invoice; no due date and excluded from aging bands)'
        : 'Số dư không thuộc hóa đơn nào (không có hạn thanh toán, không nằm trong nhóm nào)',
    );
    setCurrencyMoney(undated.getCell('d'), review.undated, currency);
  }
  sheet.addRow([]);

  const head = sheet.addRow([]);
  const invoiceHeaders: ReadonlyArray<readonly [string, string]> = isGlobal
    ? [
        ['a', 'Customer'],
        ['b', 'Invoice'],
        ['c', 'Due date'],
        ['d', 'Overdue'],
        ['e', `Amount due (${currency})`],
        ['f', 'Aging band'],
      ]
    : [
        ['a', 'Khách hàng'],
        ['b', 'Hóa đơn'],
        ['c', 'Hạn thanh toán'],
        ['d', 'Quá hạn'],
        ['e', 'Còn phải thu'],
        ['f', 'Nhóm'],
      ];
  invoiceHeaders.forEach(([key, title]) => setText(head.getCell(key), title));
  head.font = { bold: true };
  for (const invoice of review.invoices) {
    const row = sheet.addRow([]);
    setText(row.getCell('a'), invoice.partyName);
    setText(
      row.getCell('b'),
      invoice.opening
        ? isGlobal
          ? `Opening balance, invoice no. ${invoice.number}`
          : `Số dư đầu kỳ, hóa đơn số ${invoice.number}`
        : `${invoice.series} ${invoice.number}`.trim(),
    );
    setText(row.getCell('c'), isGlobal ? invoice.dueDate : dateLabel(invoice.dueDate));
    setText(
      row.getCell('d'),
      isGlobal
        ? globalOverdueLabel(invoice.daysOverdue, invoice.monthsOverdue)
        : `${invoice.daysOverdue} ngày (${invoice.monthsOverdue} tháng)`,
    );
    setCurrencyMoney(row.getCell('e'), invoice.amountDue, currency);
    setText(row.getCell('f'), bandLabels[invoice.band]);
  }
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}
