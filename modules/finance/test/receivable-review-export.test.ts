// SPDX-License-Identifier: AGPL-3.0-only
// The overdue receivables workbook (#6894): one sheet with the reference-only caution at the top, the bands with the circular's share as a reference, the total, then one row per overdue invoice. Amounts exact and no text read as a
// formula, as in the other exports; every figure is the review's own, so the file and the card agree.
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { ReceivableReview } from '@ludy/kernel-contract';
import { buildReceivableReview, type ReviewInvoice } from '../src/domain/receivable-review.ts';
import { buildReceivableReviewWorkbook } from '../src/index.ts';
import { RECEIVABLE_REVIEW_CAUTION } from '../src/receivable-review-export.ts';
import { expectExcelSheetNames } from './sheet-names.ts';

const invoice = (n: string, dueDate: string, amountDue: string, daysOverdue: number, partyName = 'Khách A'): ReviewInvoice => ({ documentId: `00000000-0000-0000-0000-${n.padStart(12, '0')}`, partyId: 'p', partyName, series: 'C26TAA', number: n, date: dueDate, dueDate, amountDue, daysOverdue });

const review = (): ReceivableReview => {
  const built = buildReceivableReview([invoice('1', '2022-01-31', '8000', 1795), invoice('2', '2026-03-03', '1000', 303, '=SUM(A1)'), invoice('3', '2026-12-30', '100', 1), invoice('4', '2027-02-01', '50', -32)], '2026-12-31');
  return { asOf: '2026-12-31', legalEntityId: '01900000-0000-7000-8000-000000000001', bands: built.bands, invoices: built.invoices, overdueTotal: built.overdueTotal, referenceTotal: built.referenceTotal, undated: '70', truncated: false };
};

async function rowsOf(data: ReceivableReview, orgName = 'demo') {
  const bytes = await buildReceivableReviewWorkbook(data, orgName);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  expectExcelSheetNames(workbook);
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
});
