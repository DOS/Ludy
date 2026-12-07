// SPDX-License-Identifier: AGPL-3.0-only
// Excel export of the overdue receivables by invoice (#6894, follow-up of #6881) for the accountant's year-end working papers: one sheet with a header block (the reference-only caution), the bands with the circular's share as a
// reference, and one row per overdue invoice. Same cell rules as the other exports (export.ts): amounts exact through moneyCell, text never read as a formula. Labels stay Vietnamese in every locale. The figures are the card's own
// (finance.receivable.review): nothing here recomputes a band or a share, and nothing says a provision is booked or deductible: the accountant decides (Circular 48/2019/TT-BTC Art. 6).
import ExcelJS from 'exceljs';
import type { ReceivableReview, ReceivableReviewBand } from '@ludy/kernel-contract';
import { setMoneyCell as setMoney, setTextCell as setText } from './export.ts';

const BAND_LABELS: Record<ReceivableReviewBand, string> = {
  not_due: 'Chưa đến hạn',
  under_6_months: 'Quá hạn dưới 6 tháng',
  months_6_to_12: 'Từ 6 tháng đến dưới 1 năm',
  years_1_to_2: 'Từ 1 năm đến dưới 2 năm',
  years_2_to_3: 'Từ 2 năm đến dưới 3 năm',
  years_3_plus: 'Từ 3 năm trở lên',
};

// The caution the card shows, at the top of the file: the shares are a reference, not a provision.
export const RECEIVABLE_REVIEW_CAUTION =
  'Tỷ lệ chỉ là mức tham khảo theo Thông tư 48/2019/TT-BTC Điều 6, tính từ hạn thanh toán mà hệ thống đang giữ (ngày hóa đơn cộng điều khoản thanh toán của khách). Đây không phải khoản dự phòng đã hạch toán hay được trừ thuế: kế toán quyết định khoản nào cần trích và trích bao nhiêu.';

const dateLabel = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;

// brand: the product name users see (BRAND_NAME, #1045), as the file's creator.
export async function buildReceivableReviewWorkbook(review: ReceivableReview, orgName: string, brand = 'Ludy'): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = brand;
  workbook.title = `Công nợ phải thu quá hạn theo hóa đơn ${orgName}`;
  const sheet = workbook.addWorksheet('Nợ phải thu quá hạn');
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
  note(`Công nợ phải thu quá hạn theo từng hóa đơn, tính đến ngày ${dateLabel(review.asOf)}`, true);
  note(RECEIVABLE_REVIEW_CAUTION);
  if (review.truncated) note('Danh sách chưa đầy đủ: một giới hạn đọc đã bị chạm.');
  sheet.addRow([]);

  const bandHead = sheet.addRow([]);
  [['a', 'Thời gian quá hạn'], ['b', 'Số hóa đơn'], ['c', 'Tỷ lệ tham khảo (%)'], ['d', 'Còn phải thu'], ['e', 'Mức tham khảo']].forEach(([key, title]) => setText(bandHead.getCell(key as string), title as string));
  bandHead.font = { bold: true };
  for (const band of review.bands) {
    const row = sheet.addRow([]);
    setText(row.getCell('a'), BAND_LABELS[band.band]);
    row.getCell('b').value = band.count;
    setText(row.getCell('c'), band.referencePercent ?? '');
    setMoney(row.getCell('d'), band.amount);
    if (band.referenceAmount === null) setText(row.getCell('e'), '');
    else setMoney(row.getCell('e'), band.referenceAmount);
  }
  const total = sheet.addRow([]);
  setText(total.getCell('a'), 'Tổng quá hạn');
  setMoney(total.getCell('d'), review.overdueTotal);
  setMoney(total.getCell('e'), review.referenceTotal);
  total.font = { bold: true };
  if (review.undated !== '0') {
    const undated = sheet.addRow([]);
    setText(undated.getCell('a'), 'Số dư không thuộc hóa đơn nào (không có hạn thanh toán, không nằm trong nhóm nào)');
    setMoney(undated.getCell('d'), review.undated);
  }
  sheet.addRow([]);

  const head = sheet.addRow([]);
  [['a', 'Khách hàng'], ['b', 'Hóa đơn'], ['c', 'Hạn thanh toán'], ['d', 'Quá hạn'], ['e', 'Còn phải thu'], ['f', 'Nhóm']].forEach(([key, title]) => setText(head.getCell(key as string), title as string));
  head.font = { bold: true };
  for (const invoice of review.invoices) {
    const row = sheet.addRow([]);
    setText(row.getCell('a'), invoice.partyName);
    setText(row.getCell('b'), invoice.opening ? `Số dư đầu kỳ, hóa đơn số ${invoice.number}` : `${invoice.series} ${invoice.number}`.trim());
    setText(row.getCell('c'), dateLabel(invoice.dueDate));
    setText(row.getCell('d'), `${invoice.daysOverdue} ngày (${invoice.monthsOverdue} tháng)`);
    setMoney(row.getCell('e'), invoice.amountDue);
    setText(row.getCell('f'), BAND_LABELS[invoice.band]);
  }
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}
