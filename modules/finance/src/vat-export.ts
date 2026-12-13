// Excel export of a period's VAT working (issue #316) for the accountant: a summary sheet with the form 01/GTGT
// indicators and the totals by rate, then one sheet per side listing each invoice by rate (one row per invoice and
// rate, as on a purchase or sales listing). Same cell rules as the journal export (export.ts): amounts exact through
// moneyCell, text never read as a formula. Headers and labels stay Vietnamese in every locale: the file goes to
// Vietnamese accountants and their software.
import type ExcelJS from 'exceljs';
import { money } from '@ludy/l10n-vn';
import { setMoneyCell as setMoney, setTextCell as setText } from './export.ts';
import { addSideTotals, type SideTotals, type VatRate } from './domain/vat-return.ts';
import { REDUCED_RATE_PERCENT, STANDARD_RATE_PERCENT, reducedRateWorksheet, type ReducedRateWorksheet } from './domain/reduced-rate-appendix.ts';
import type { VatInvoiceView, VatReport, VatSide, VatWarning } from './vat.ts';
import { pace, streamWorkbook, type StreamedWorkbook } from './xlsx-stream.ts';

export const VAT_RATE_LABELS: Readonly<Record<VatRate, string>> = {
  '0': '0%',
  '5': '5%',
  '8': '8%',
  '10': '10%',
  KCT: 'Không chịu thuế',
  KKKNT: 'Không kê khai, tính nộp thuế',
  other: 'Chưa rõ thuế suất',
};

export const VAT_WARNING_LABELS: Readonly<Record<VatWarning, string>> = {
  rate_unknown: 'Có dòng chưa rõ thuế suất',
  rate_split: 'Thuế GTGT chia theo thuế suất là số ước tính',
  reduced_rate_outside_period: 'Thuế suất 8% ngoài thời gian được giảm thuế',
  lines_mismatch: 'Tổng các dòng lệch tiền trước thuế của hóa đơn; số tổng cộng theo các dòng',
  vat_mismatch: 'Thuế GTGT lệch giá trị trước thuế nhân thuế suất',
  declared_late: 'Hóa đơn của kỳ trước, ghi sổ và kê khai vào kỳ này vì tháng của hóa đơn đã khóa sổ',
  late_sale: 'Hóa đơn lập sau kỳ của ngày bán (hóa đơn lập muộn): kê khai ở kỳ của ngày bán',
  check_payment: 'Đạt ngưỡng phải thanh toán không dùng tiền mặt mà chưa rõ đã thanh toán qua ngân hàng: kiểm tra chứng từ trước khi khấu trừ',
};

const noTaxCode = (brand: string) => `Chưa nhập mã số thuế của tổ chức nên ${brand} chưa nhận ra hóa đơn bán ra`;

async function invoiceSheet(
  workbook: StreamedWorkbook,
  name: string,
  side: VatSide,
  partyHeader: string,
  taxCodeHeader: string,
  brand: string,
): Promise<void> {
  const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = [
    { key: 'no', width: 6 },
    { key: 'issueDate', width: 14 },
    { key: 'series', width: 12 },
    { key: 'number', width: 12 },
    { key: 'taxCode', width: 16 },
    { key: 'partyName', width: 36 },
    { key: 'rate', width: 16 },
    { key: 'taxable', width: 22 },
    { key: 'vat', width: 20 },
    { key: 'note', width: 40 },
  ];
  const head = sheet.addRow([]);
  const headers: Array<[string, string]> = [
    ['no', 'STT'],
    ['issueDate', 'Ngày hóa đơn'],
    ['series', 'Ký hiệu HĐ'],
    ['number', 'Số HĐ'],
    ['taxCode', taxCodeHeader],
    ['partyName', partyHeader],
    ['rate', 'Thuế suất'],
    ['taxable', 'Giá trị chưa có thuế'],
    ['vat', 'Thuế GTGT'],
    ['note', 'Ghi chú'],
  ];
  for (const [key, label] of headers) setText(head.getCell(key), label);
  head.font = { bold: true };
  head.commit();
  if (!side.available) {
    const row = sheet.addRow([]);
    setText(row.getCell('partyName'), noTaxCode(brand));
    row.commit();
    sheet.commit();
    return;
  }
  let written = 0;
  for (let index = 0; index < side.documents.length; index += 1) {
    const doc = side.documents[index] as VatInvoiceView;
    const parts = doc.saleDate ? [`Ngày bán ${doc.saleDate}`] : [];
    for (const w of doc.warnings) parts.push(VAT_WARNING_LABELS[w]);
    const note = parts.join('; ');
    for (const rate of doc.rates) {
      const row = sheet.addRow([]);
      row.getCell('no').value = index + 1;
      setText(row.getCell('issueDate'), doc.issueDate);
      setText(row.getCell('series'), doc.series);
      setText(row.getCell('number'), doc.number);
      setText(row.getCell('taxCode'), doc.partyTaxCode);
      setText(row.getCell('partyName'), doc.partyName);
      setText(row.getCell('rate'), VAT_RATE_LABELS[rate.rate]);
      setMoney(row.getCell('taxable'), rate.taxable);
      setMoney(row.getCell('vat'), rate.vat);
      setText(row.getCell('note'), note);
      row.commit();
      await pace(++written);
    }
  }
  const total = sheet.addRow([]);
  setText(total.getCell('partyName'), 'Tổng cộng');
  setMoney(total.getCell('taxable'), side.totals.taxable);
  setMoney(total.getCell('vat'), side.totals.vat);
  total.font = { bold: true };
  total.commit();
  sheet.commit();
}

// The sheet of the reduced-rate worksheet (#6647): Section II of Mẫu số 01, Phụ lục III, Decree 174/2025/NĐ-CP, as a reference for the accountant. The source of the form and every rule of the
// figures are in domain/reduced-rate-appendix.ts; the notes under the table say the same to the person who opens the file.
export const REDUCED_RATE_SHEET = 'Bảng kê giảm thuế 8%';
async function reducedRateSheet(
  workbook: StreamedWorkbook,
  worksheet: ReducedRateWorksheet,
  period: { period: string; from: string; to: string },
  orgName: string,
): Promise<void> {
  const sheet = workbook.addWorksheet(REDUCED_RATE_SHEET);
  sheet.columns = [
    { key: 'no', width: 6 },
    { key: 'name', width: 52 },
    { key: 'taxable', width: 26 },
    { key: 'standard', width: 20 },
    { key: 'reduced', width: 20 },
    { key: 'relief', width: 24 },
  ];
  const title = sheet.addRow([]);
  setText(title.getCell('name'), 'Bảng kê tham khảo: giảm thuế giá trị gia tăng theo Nghị quyết số 204/2025/QH15, Phần II (hàng hóa, dịch vụ bán ra trong kỳ)');
  title.font = { bold: true };
  title.commit();
  const subtitle = sheet.addRow([]);
  setText(subtitle.getCell('name'), `Kèm tờ khai thuế GTGT, kỳ tính thuế ${period.period} (${period.from} đến ${period.to}). [01] Tên người nộp thuế: ${orgName}`);
  subtitle.commit();
  const currencyRow = sheet.addRow([]);
  setText(currencyRow.getCell('name'), 'Đơn vị tiền: Đồng Việt Nam');
  currencyRow.commit();
  sheet.addRow([]).commit();
  const head = sheet.addRow([]);
  setText(head.getCell('no'), 'STT');
  setText(head.getCell('name'), 'Tên hàng hóa, dịch vụ');
  setText(head.getCell('taxable'), 'Giá trị hàng hóa, dịch vụ chưa có thuế GTGT/Doanh thu hàng hóa, dịch vụ chịu thuế');
  setText(head.getCell('standard'), 'Thuế suất/Tỷ lệ tính thuế GTGT theo quy định');
  setText(head.getCell('reduced'), 'Thuế suất/Tỷ lệ tính thuế GTGT sau giảm');
  setText(head.getCell('relief'), 'Thuế GTGT của hàng hóa, dịch vụ bán ra được giảm');
  head.font = { bold: true };
  head.alignment = { wrapText: true, vertical: 'top' };
  head.commit();
  const numbers = sheet.addRow([]);
  for (const [key, label] of [['no', '(1)'], ['name', '(2)'], ['taxable', '(3)'], ['standard', '(4)'], ['reduced', '(5)=(4)x80%'], ['relief', '(6)=(3)x[(4)-(5)]']] as const) setText(numbers.getCell(key), label);
  numbers.commit();
  let written = 0;
  for (const r of worksheet.rows) {
    const row = sheet.addRow([]);
    row.getCell('no').value = r.no;
    // Column (2): the invoice, as the working has no item names.
    setText(row.getCell('name'), `Hóa đơn ${r.series} ${r.number} ngày ${r.issueDate}, ${r.partyName}`);
    setMoney(row.getCell('taxable'), r.taxable);
    setText(row.getCell('standard'), `${STANDARD_RATE_PERCENT}%`);
    setText(row.getCell('reduced'), `${REDUCED_RATE_PERCENT}%`);
    setMoney(row.getCell('relief'), r.reduced);
    row.commit();
    await pace(++written);
  }
  const total = sheet.addRow([]);
  setText(total.getCell('name'), 'Tổng cộng');
  setMoney(total.getCell('taxable'), worksheet.taxable);
  setMoney(total.getCell('relief'), worksheet.reduced);
  total.font = { bold: true };
  total.commit();
  sheet.addRow([]).commit();
  const notes = [
    'Bảng kê tham khảo, không phải mẫu để nộp: kế toán rà soát và lập phụ lục theo mẫu trước khi nộp. Chỉ gồm Phần II (hàng hóa, dịch vụ bán ra) của các hóa đơn ở sheet Bán ra; không có Phần I (mua vào được khấu trừ) và Phần III ([09]).',
    'Cột (2) là tham chiếu hóa đơn, không phải tên hàng hóa, dịch vụ: kế toán ghi tên khi lập phụ lục. Mỗi dòng là một hóa đơn bán ra có dòng thuế suất 8%; cột (3) là giá trị chưa thuế của dòng 8% đó.',
    'Cột (6) = cột (3) x [(4) - (5)], làm tròn đến đồng từng dòng (từ nửa đồng trở lên làm tròn lên); [07] là tổng cột (3), [08] là tổng cột (6).',
    'Mẫu: Phụ lục III, Mẫu số 01 kèm Nghị định số 174/2025/NĐ-CP ngày 30/6/2025 (Công báo số 895 + 896 ngày 15/7/2025, trang 77 và 78); áp dụng từ 01/7/2025 đến hết 31/12/2026.',
  ];
  if (worksheet.outsidePeriod > 0) {
    notes.push(`${worksheet.outsidePeriod} hóa đơn có dòng thuế suất 8% ngoài thời gian được giảm thuế không đưa vào bảng này: xem sheet Bán ra.`);
  }
  for (const note of notes) {
    const row = sheet.addRow([]);
    setText(row.getCell('name'), note);
    row.commit();
  }
  sheet.commit();
}

// The sales at a rate Ludy cannot place, when there are any: a non-zero taxable value or a non-zero VAT (a sale with VAT and no taxed line has the VAT on this rate and no taxable value, #5238).
function unplacedRate(totals: Pick<SideTotals, 'byRate'>): { taxable: string; vat: string } | null {
  const other = totals.byRate.find((r) => r.rate === 'other');
  if (!other || (money(other.taxable).isZero() && money(other.vat).isZero())) return null;
  return { taxable: other.taxable, vat: other.vat };
}

function rateTotalsTable(summary: ExcelJS.Worksheet, title: string, side: Pick<VatSide, 'available' | 'totals'>, brand: string): void {
  summary.addRow([]).commit();
  const head = summary.addRow([]);
  setText(head.getCell('label'), title);
  setText(head.getCell('taxable'), 'Giá trị chưa có thuế');
  setText(head.getCell('vat'), 'Thuế GTGT');
  head.font = { bold: true };
  head.commit();
  for (const rate of side.totals.byRate) {
    const row = summary.addRow([]);
    setText(row.getCell('label'), VAT_RATE_LABELS[rate.rate]);
    setMoney(row.getCell('taxable'), rate.taxable);
    setMoney(row.getCell('vat'), rate.vat);
    row.commit();
  }
  const total = summary.addRow([]);
  setText(total.getCell('label'), side.available ? `Tổng cộng (${side.totals.documents} hóa đơn)` : noTaxCode(brand));
  setMoney(total.getCell('taxable'), side.totals.taxable);
  setMoney(total.getCell('vat'), side.totals.vat);
  total.font = { bold: true };
  total.commit();
}

// The number of invoices a VAT export lists, for its audit row: the purchases, the sales and the supplementary sales (#3541) that the working and
// the HTKK XML both carry, so the audit never counts fewer documents than the file holds (#5238).
export function vatReportDocumentCount(report: Pick<VatReport, 'input' | 'output' | 'supplementary'>): number {
  return report.input.documents.length + report.output.documents.length + report.supplementary.documents.length;
}

// brand: the product name users see (BRAND_NAME, #1045), as the file's creator and in its notes.
export function buildVatWorkbook(report: VatReport, orgName: string, brand = 'Ludy'): Promise<Uint8Array> {
  return streamWorkbook(async (workbook) => {
    workbook.creator = brand;
    workbook.lastModifiedBy = brand;
    workbook.title = `Tờ khai GTGT ${report.period.period} ${orgName}`;

    const summary = workbook.addWorksheet('Tổng hợp');
    summary.columns = [
      { key: 'code', width: 10 },
      { key: 'label', width: 70 },
      { key: 'taxable', width: 22 },
      { key: 'vat', width: 20 },
    ];
    const heading = summary.addRow([]);
    setText(heading.getCell('label'), `Kỳ ${report.period.period} (${report.period.from} đến ${report.period.to})`);
    heading.font = { bold: true };
    heading.commit();

    summary.addRow([]).commit();
    const formHead = summary.addRow([]);
    setText(formHead.getCell('code'), 'Chỉ tiêu');
    setText(formHead.getCell('label'), 'Tờ khai 01/GTGT');
    setText(formHead.getCell('taxable'), 'Số tiền');
    formHead.font = { bold: true };
    formHead.commit();
    for (const indicator of report.indicators) {
      const row = summary.addRow([]);
      setText(row.getCell('code'), `[${indicator.code}]`);
      setText(row.getCell('label'), indicator.label);
      setMoney(row.getCell('taxable'), indicator.amount);
      row.commit();
    }
    const reduced = report.output.available ? reducedRateWorksheet(report.output.documents) : null;
    const note = summary.addRow([]);
    setText(
      note.getCell('label'),
      `Chỉ tiêu [25] (thuế GTGT được khấu trừ) do kế toán xác định; hàng hóa 8% kê khai thêm phụ lục giảm thuế GTGT${reduced ? ` (sheet ${REDUCED_RATE_SHEET} là bảng kê tham khảo)` : ''}.`,
    );
    note.commit();
    // Sales at a rate Ludy cannot place are in the totals but in no indicator (issue #358). A sale with VAT and no taxed line puts its VAT on this rate with a taxable value of 0 (#5238),
    // so the note stands when either figure is not zero.
    const otherSales = unplacedRate(report.output.totals);
    if (otherSales) {
      const row = summary.addRow([]);
      setText(row.getCell('label'), 'Doanh thu bán ra chưa rõ thuế suất, không nằm trong chỉ tiêu nào: kiểm tra các hóa đơn đó trước khi nộp tờ khai');
      setMoney(row.getCell('taxable'), otherSales.taxable);
      setMoney(row.getCell('vat'), otherSales.vat);
      row.commit();
    }

    rateTotalsTable(summary, 'Hóa đơn bán ra theo thuế suất', report.output, brand);
    rateTotalsTable(summary, 'Hóa đơn mua vào theo thuế suất', report.input, brand);

    if (report.supplementary.documents.length > 0) {
      rateTotalsTable(summary, 'Hóa đơn bán ra cần kê khai bổ sung theo thuế suất', { available: true, totals: report.supplementary.totals }, brand);
      const combinedOutput = addSideTotals(report.output.totals, report.supplementary.totals);
      const combinedRow = summary.addRow([]);
      setText(combinedRow.getCell('label'), `Tổng bán ra sau bổ sung (${combinedOutput.documents} hóa đơn)`);
      setMoney(combinedRow.getCell('taxable'), combinedOutput.taxable);
      setMoney(combinedRow.getCell('vat'), combinedOutput.vat);
      combinedRow.font = { bold: true };
      combinedRow.commit();
      const suppNote = summary.addRow([]);
      setText(
        suppNote.getCell('label'),
        'Các hóa đơn cần kê khai bổ sung nằm ngoài bảng kê bán ra và chỉ tiêu [26] đến [35] ở trên (kỳ đã khóa sổ hoặc đã nộp tờ khai); số tổng sau bổ sung dùng để đối chiếu khi lập tờ khai bổ sung.',
      );
      suppNote.commit();
      const otherSupplementary = unplacedRate(report.supplementary.totals);
      if (otherSupplementary) {
        const row = summary.addRow([]);
        setText(row.getCell('label'), 'Doanh thu bán ra cần kê khai bổ sung chưa rõ thuế suất, không nằm trong chỉ tiêu nào: kiểm tra các hóa đơn đó trước khi nộp tờ khai bổ sung');
        setMoney(row.getCell('taxable'), otherSupplementary.taxable);
        setMoney(row.getCell('vat'), otherSupplementary.vat);
        row.commit();
      }
    }
    summary.commit();

    await invoiceSheet(workbook, 'Bán ra', report.output, 'Tên người mua', 'MST người mua', brand);
    await invoiceSheet(workbook, 'Mua vào', report.input, 'Tên người bán', 'MST người bán', brand);
    if (reduced) await reducedRateSheet(workbook, reduced, report.period, orgName);
    if (report.supplementary.documents.length > 0) {
      await invoiceSheet(workbook, 'Kê khai bổ sung', { available: true, ...report.supplementary }, 'Tên người mua', 'MST người mua', brand);
    }
  });
}
