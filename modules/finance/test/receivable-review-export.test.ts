// SPDX-License-Identifier: AGPL-3.0-only
// The overdue receivables workbook (#6894): one sheet with the reference-only caution at the top, the bands with the circular's share as a reference, the total, then one row per overdue invoice. Amounts exact and no text read as a
// formula, as in the other exports; every figure is the review's own, so the file and the card agree.
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { ReceivableReview } from '@ludy/kernel-contract';
import { buildReceivableReview, type ReviewInvoice } from '../src/domain/receivable-review.ts';
import { buildReceivableReviewWorkbook } from '../src/index.ts';
import { RECEIVABLE_REVIEW_CAUTION, RECEIVABLE_REVIEW_CAUTION_GLOBAL } from '../src/receivable-review-export.ts';
import { expectExcelSheetNames } from './sheet-names.ts';

const invoice = (n: string, dueDate: string, amountDue: string, daysOverdue: number, partyName = 'Khách A'): ReviewInvoice => ({ documentId: `00000000-0000-0000-0000-${n.padStart(12, '0')}`, partyId: 'p', partyName, series: 'C26TAA', number: n, date: dueDate, dueDate, amountDue, daysOverdue });

const review = (): ReceivableReview => {
  const built = buildReceivableReview([invoice('1', '2022-01-31', '8000', 1795), invoice('2', '2026-03-03', '1000', 303, '=SUM(A1)'), invoice('3', '2026-12-30', '100', 1), invoice('4', '2027-02-01', '50', -32)], '2026-12-31');
  return { asOf: '2026-12-31', legalEntityId: '01900000-0000-7000-8000-000000000001', bands: built.bands, invoices: built.invoices, overdueTotal: built.overdueTotal, referenceTotal: built.referenceTotal, undated: '70', truncated: false };
};

async function loadWorkbook(data: ReceivableReview, orgName = 'demo') {
  const bytes = await buildReceivableReviewWorkbook(data, orgName);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  expectExcelSheetNames(workbook);
  return workbook;
}

async function rowsOf(data: ReceivableReview, orgName = 'demo') {
  const workbook = await loadWorkbook(data, orgName);
  expect(workbook.worksheets.map((s) => s.name)).toEqual(['Nợ phải thu quá hạn']);
  const sheet = workbook.getWorksheet('Nợ phải thu quá hạn');
  return (sheet?.getRows(1, sheet.rowCount) ?? []).map((row) => (row.values as unknown[]).slice(1));
}

describe('buildReceivableReviewWorkbook', () => {
  it('starts with the date and the reference-only caution', async () => {
    const rows = await rowsOf(review());
    expect(rows[0]?.[0]).toBe('Công nợ phải thu quá hạn theo từng hóa đơn, tính đến ngày 31/12/2026');
    expect(rows[1]?.[0]).toBe(RECEIVABLE_REVIEW_CAUTION);
    expect(RECEIVABLE_REVIEW_CAUTION).toContain('Thông tư 48/2019/TT-BTC');
    expect(RECEIVABLE_REVIEW_CAUTION).toContain('kế toán quyết định');
  });

  it('lists the six bands with the shares, the totals the card shows and the balance no invoice covers', async () => {
    const data = review();
    const rows = await rowsOf(data);
    const text = rows.map((r) => r.map((v) => (v === undefined || v === null ? '' : String(v))));
    const band = (label: string) => text.find((r) => r[0] === label);
    expect(band('Chưa đến hạn')?.slice(1, 5)).toEqual(['1', '', '50', '']);
    expect(band('Quá hạn dưới 6 tháng')?.slice(1, 5)).toEqual(['1', '', '100', '']);
    expect(band('Từ 6 tháng đến dưới 1 năm')?.slice(1, 5)).toEqual(['1', '30', '1000', '300']);
    expect(band('Từ 3 năm trở lên')?.slice(1, 5)).toEqual(['1', '100', '8000', '8000']);
    // The file's totals are the review's own, the card's figures.
    expect(band('Tổng quá hạn')?.slice(3, 5)).toEqual([data.overdueTotal, data.referenceTotal]);
    expect(data.overdueTotal).toBe('9100');
    expect(data.referenceTotal).toBe('8300');
    expect(text.some((r) => r[0]?.startsWith('Số dư không thuộc hóa đơn nào') && r[3] === '70')).toBe(true);
  });

  it('writes one row per overdue invoice, largest first, never reading a name as a formula', async () => {
    const rows = await rowsOf(review());
    const at = rows.findIndex((r) => r[0] === 'Khách hàng');
    expect(at).toBeGreaterThan(0);
    const invoices = rows.slice(at + 1);
    expect(invoices).toHaveLength(3);
    expect(invoices[0]).toEqual(['Khách A', 'C26TAA 1', '31/01/2022', '1795 ngày (59 tháng)', 8000, 'Từ 3 năm trở lên']);
    expect(invoices[1]?.[0]).toBe('=SUM(A1)');
    expect(invoices[1]?.[3]).toBe('303 ngày (9 tháng)');
    expect(invoices[2]?.[1]).toBe('C26TAA 3');
  });

  it('says so when a bound of the read was hit, and leaves the undated line out when there is none', async () => {
    const rows = await rowsOf({ ...review(), truncated: true, undated: '0' });
    const first = rows.map((r) => String(r[0] ?? ''));
    expect(first).toContain('Danh sách chưa đầy đủ: một giới hạn đọc đã bị chạm.');
    expect(first.some((v) => v.startsWith('Số dư không thuộc hóa đơn nào'))).toBe(false);
  });

  it('words an opening-balance invoice as the opening balance while regular invoices keep series and number (#6920)', async () => {
    const built = buildReceivableReview(
      [
        { ...invoice('HD-1', '2025-01-31', '5000', 699), series: '', opening: true },
        invoice('2', '2026-03-03', '1000', 303),
      ],
      '2026-12-31',
    );
    const rows = await rowsOf({ asOf: '2026-12-31', legalEntityId: '01900000-0000-7000-8000-000000000001', bands: built.bands, invoices: built.invoices, overdueTotal: built.overdueTotal, referenceTotal: built.referenceTotal, undated: '0', truncated: false });
    const at = rows.findIndex((r) => r[0] === 'Khách hàng');
    const invoices = rows.slice(at + 1);
    expect(invoices).toHaveLength(2);
    expect(invoices[0]?.[1]).toBe('Số dư đầu kỳ, hóa đơn số HD-1');
    expect(invoices[1]?.[1]).toBe('C26TAA 2');
  });

  it('retains whole-VND formatting and Circular 48 layout when localizationPack is vn and currency is VND', async () => {
    const data: ReceivableReview = { ...review(), currency: 'VND', localizationPack: 'vn' };
    const workbook = await loadWorkbook(data, 'vn-demo');
    expect(workbook.worksheets.map((s) => s.name)).toEqual(['Nợ phải thu quá hạn']);
    const sheet = workbook.getWorksheet('Nợ phải thu quá hạn')!;
    const rows = (sheet.getRows(1, sheet.rowCount) ?? []).map((row) => (row.values as unknown[]).slice(1));
    expect(rows[1]?.[0]).toBe(RECEIVABLE_REVIEW_CAUTION);
    // Band total row amount cell uses whole VND numFmt.
    const totalRowIndex = rows.findIndex((r) => r[0] === 'Tổng quá hạn') + 1;
    expect(sheet.getRow(totalRowIndex).getCell('d').numFmt).toBe('#,##0');
    expect(sheet.getRow(totalRowIndex).getCell('e').numFmt).toBe('#,##0');
  });

  it('emits English international headers, ASC 326/FRS 102/IFRS caution, and USD 2-decimal numFmt on Global orgs (#12571)', async () => {
    const built = buildReceivableReview(
      [
        { ...invoice('1001', '2022-01-31', '8000.50', 1795, 'Acme LLC'), series: 'INV' },
        { ...invoice('1002', '2026-03-03', '1000', 303, '=SUM(A1)'), series: 'INV' },
        { ...invoice('1003', '2026-12-30', '100.25', 1, 'Beta Inc'), series: '', opening: true },
        { ...invoice('1004', '2027-02-01', '50', -32, 'Gamma Ltd'), series: 'INV' },
      ],
      '2026-12-31',
    );
    const data: ReceivableReview = {
      asOf: '2026-12-31',
      legalEntityId: '01900000-0000-7000-8000-000000000001',
      currency: 'USD',
      localizationPack: 'global',
      bands: built.bands,
      invoices: built.invoices,
      overdueTotal: built.overdueTotal,
      referenceTotal: built.referenceTotal,
      undated: '70.50',
      truncated: true,
    };

    const workbook = await loadWorkbook(data, 'global-demo');
    expect(workbook.worksheets.map((s) => s.name)).toEqual(['Overdue Receivables']);
    const sheet = workbook.getWorksheet('Overdue Receivables')!;
    const rows = (sheet.getRows(1, sheet.rowCount) ?? []).map((row) => (row.values as unknown[]).slice(1));

    expect(rows[0]?.[0]).toBe('Overdue receivables by invoice as of 2026-12-31 (USD)');
    expect(rows[1]?.[0]).toBe(RECEIVABLE_REVIEW_CAUTION_GLOBAL);
    expect(RECEIVABLE_REVIEW_CAUTION_GLOBAL).toContain('ASC 326');
    expect(RECEIVABLE_REVIEW_CAUTION_GLOBAL).toContain('FRS 102');
    expect(RECEIVABLE_REVIEW_CAUTION_GLOBAL).toContain('IFRS for SMEs');
    expect(RECEIVABLE_REVIEW_CAUTION_GLOBAL).not.toContain('48/2019');
    expect(rows[2]?.[0]).toBe('List is incomplete: a read limit was reached.');

    const allText = rows.flat().map((v) => String(v ?? '')).join('\n');
    expect(allText).not.toContain('Thông tư 48');
    expect(allText).not.toContain('Công nợ phải thu');

    const bandHeadIdx = rows.findIndex((r) => r[0] === 'Aging band');
    expect(bandHeadIdx).toBeGreaterThan(0);
    expect(rows[bandHeadIdx]?.slice(0, 5)).toEqual([
      'Aging band',
      'Invoices',
      'Reference rate (%)',
      'Amount due (USD)',
      'Reference allowance (USD)',
    ]);

    const totalIdx = rows.findIndex((r) => r[0] === 'Total overdue') + 1;
    expect(totalIdx).toBeGreaterThan(0);
    expect(sheet.getRow(totalIdx).getCell('d').value).toBe(9100.75);
    expect(sheet.getRow(totalIdx).getCell('d').numFmt).toBe('#,##0.00');
    expect(sheet.getRow(totalIdx).getCell('e').value).toBe(8300.5);
    expect(sheet.getRow(totalIdx).getCell('e').numFmt).toBe('#,##0.00');

    const undatedIdx = rows.findIndex((r) => String(r[0] ?? '').startsWith('Unallocated balance')) + 1;
    expect(undatedIdx).toBeGreaterThan(0);
    expect(sheet.getRow(undatedIdx).getCell('d').value).toBe(70.5);
    expect(sheet.getRow(undatedIdx).getCell('d').numFmt).toBe('#,##0.00');

    const invHeadIdx = rows.findIndex((r) => r[0] === 'Customer');
    expect(invHeadIdx).toBeGreaterThan(0);
    expect(rows[invHeadIdx]?.slice(0, 6)).toEqual([
      'Customer',
      'Invoice',
      'Due date',
      'Overdue',
      'Amount due (USD)',
      'Aging band',
    ]);
    const invRows = rows.slice(invHeadIdx + 1);
    expect(invRows).toHaveLength(3);
    expect(invRows[0]).toEqual(['Acme LLC', 'INV 1001', '2022-01-31', '1795 days (59 months)', 8000.5, '3 years or more']);
    expect(invRows[1]).toEqual(['=SUM(A1)', 'INV 1002', '2026-03-03', '303 days (9 months)', 1000, '6 months to under 1 year']);
    expect(invRows[2]).toEqual(['Beta Inc', 'Opening balance, invoice no. 1003', '2026-12-30', '1 day (0 months)', 100.25, 'Overdue, under 6 months']);

    // Formula-like customer name stays text ('@'), never a formula, and whole USD amount still gets '#,##0.00'.
    const secondInvRow = sheet.getRow(invHeadIdx + 3);
    expect(secondInvRow.getCell('a').numFmt).toBe('@');
    expect(secondInvRow.getCell('e').numFmt).toBe('#,##0.00');
  });

  it('respects 3-decimal (KWD) and 0-decimal (JPY) currencies and keeps >15 significant digits as exact text', async () => {
    const builtKwd = buildReceivableReview([invoice('1', '2025-01-01', '1234567890123.456', 729, 'Gulf Co')], '2026-12-31');
    const kwdBook = await loadWorkbook(
      {
        asOf: '2026-12-31',
        legalEntityId: '01900000-0000-7000-8000-000000000001',
        currency: 'KWD',
        localizationPack: 'global',
        bands: builtKwd.bands,
        invoices: builtKwd.invoices,
        overdueTotal: builtKwd.overdueTotal,
        referenceTotal: builtKwd.referenceTotal,
        undated: '0',
        truncated: false,
      },
      'kwd-demo',
    );
    const kwdSheet = kwdBook.getWorksheet('Overdue Receivables')!;
    const kwdRows = (kwdSheet.getRows(1, kwdSheet.rowCount) ?? []).map((row) => (row.values as unknown[]).slice(1));
    const kwdTotalIdx = kwdRows.findIndex((r) => r[0] === 'Total overdue') + 1;
    // 16 significant digits exceeds Excel's 15-digit limit -> preserved as exact right-aligned text!
    expect(kwdSheet.getRow(kwdTotalIdx).getCell('d').value).toBe('1234567890123.456');
    expect(kwdSheet.getRow(kwdTotalIdx).getCell('d').numFmt).toBe('@');
    // Zero-amount band in KWD still uses 3 decimal places '#,##0.000'.
    const kwdNotDueIdx = kwdRows.findIndex((r) => r[0] === 'Not yet due') + 1;
    expect(kwdSheet.getRow(kwdNotDueIdx).getCell('d').numFmt).toBe('#,##0.000');

    const builtJpy = buildReceivableReview([invoice('2', '2025-01-01', '50000', 729, 'Tokyo Co')], '2026-12-31');
    const jpyBook = await loadWorkbook(
      {
        asOf: '2026-12-31',
        legalEntityId: '01900000-0000-7000-8000-000000000001',
        currency: 'JPY',
        localizationPack: 'global',
        bands: builtJpy.bands,
        invoices: builtJpy.invoices,
        overdueTotal: builtJpy.overdueTotal,
        referenceTotal: builtJpy.referenceTotal,
        undated: '0',
        truncated: false,
      },
      'jpy-demo',
    );
    const jpySheet = jpyBook.getWorksheet('Overdue Receivables')!;
    const jpyRows = (jpySheet.getRows(1, jpySheet.rowCount) ?? []).map((row) => (row.values as unknown[]).slice(1));
    const jpyTotalIdx = jpyRows.findIndex((r) => r[0] === 'Total overdue') + 1;
    expect(jpySheet.getRow(jpyTotalIdx).getCell('d').numFmt).toBe('#,##0');
  });
});
