// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Tier 1 deterministic Vietnamese/English export template mapper (Wave 68b, #8066):
// pasted Excel/CSV/TSV headers, Vietnamese descriptions, sheetName sanitization, dateFormat inference, and closed catalog enforcement.
import { describe, expect, it } from 'vitest';
import {
  inferDateFormat,
  normalizeVietnameseToken,
  sanitizeSheetName,
  suggestExportTemplateDeterministic,
} from '../src/domain/export-template-suggest.ts';

describe('export-template-suggest Tier 1 deterministic mapper', () => {
  it('maps pasted Vietnamese TSV header row, preserves custom headers, and deduplicates fieldKeys', () => {
    const result = suggestExportTemplateDeterministic({
      voucherKind: 'purchase',
      prompt: 'Ngày chứng từ\tSố hóa đơn\tTên nhà cung cấp\tMST\tTiền hàng\tThuế GTGT\tTổng tiền',
    });

    expect(result.dateFormat).toBe('DD/MM/YYYY');
    expect(result.sheetName).toBe('Bang_Ke_Mua_Vao');
    expect(result.unmatchedTokens).toEqual([]);
    expect(result.matchedCount).toBe(6);
    expect(result.columns).toEqual([
      { header: 'Ngày chứng từ', fieldKey: 'entryDate' },
      { header: 'Số hóa đơn', fieldKey: 'invoice.number' },
      { header: 'Tên nhà cung cấp', fieldKey: 'party.name' },
      { header: 'MST', fieldKey: 'party.taxCode' },
      { header: 'Tiền hàng', fieldKey: 'line.amount' },
      { header: 'Thuế GTGT', fieldKey: 'vatAmount' },
    ]);
  });

  it('maps a natural Vietnamese description and strips the preamble', () => {
    const result = suggestExportTemplateDeterministic({
      voucherKind: 'purchase',
      prompt: 'Xuất bảng kê mua vào gồm ngày, số hóa đơn, tên NCC, mã số thuế, tiền trước thuế, VAT, tổng cộng',
    });

    expect(result.dateFormat).toBe('DD/MM/YYYY');
    expect(result.sheetName).toBe('Bang_Ke_Mua_Vao');
    expect(result.unmatchedTokens).toEqual([]);
    expect(result.columns.map((c) => c.fieldKey)).toEqual([
      'entryDate',
      'invoice.number',
      'party.name',
      'party.taxCode',
      'line.amount',
      'vatAmount',
    ]);
  });

  it('uses only the first header row when Excel TSV paste includes sample data rows', () => {
    const result = suggestExportTemplateDeterministic({
      voucherKind: 'sale',
      prompt: [
        'Ngày hóa đơn\tKý hiệu HĐ\tSố hóa đơn\tTên khách hàng\tDoanh thu\t% thuế GTGT\tTiền thuế GTGT',
        '15/03/2026\t1C26TAA\t0000123\tCông ty TNHH ABC\t10000000\t10%\t1000000',
      ].join('\n'),
    });

    expect(result.unmatchedTokens).toEqual([]);
    expect(result.columns.map((c) => c.fieldKey)).toEqual([
      'invoice.date',
      'invoice.series',
      'invoice.number',
      'party.name',
      'line.amount',
      'vat.code',
      'vatAmount',
    ]);
  });

  it('enforces closed catalog per voucherKind: cash allows personName and rejects VAT/invoice fields', () => {
    const cashResult = suggestExportTemplateDeterministic({
      voucherKind: 'cash',
      prompt: 'Ngày chứng từ; Số chứng từ; Người nộp/nhận; Diễn giải; TK Nợ; TK Có; Số tiền; Số hóa đơn; Thuế GTGT',
    });

    expect(cashResult.columns.map((c) => c.fieldKey)).toEqual([
      'entryDate',
      'voucherNo',
      'personName',
      'description',
      'line.debitAccount',
      'line.creditAccount',
      'line.amount',
    ]);
    expect(cashResult.unmatchedTokens).toEqual(['Số hóa đơn', 'Thuế GTGT']);

    const purchaseResult = suggestExportTemplateDeterministic({
      voucherKind: 'purchase',
      prompt: 'Ngày hạch toán, Người nộp/nhận, Mã dự án nội bộ',
    });

    expect(purchaseResult.columns.map((c) => c.fieldKey)).toEqual(['entryDate']);
    expect(purchaseResult.unmatchedTokens).toEqual(['Người nộp/nhận', 'Mã dự án nội bộ']);
  });

  it('infers YYYY-MM-DD when ISO or Bravo date format is requested', () => {
    expect(inferDateFormat('Export sales with DocDate, DocNo, Amount, ISO date')).toBe('YYYY-MM-DD');
    expect(inferDateFormat('Mẫu Bravo ngày YYYY-MM-DD')).toBe('YYYY-MM-DD');
    expect(inferDateFormat('Bảng kê bán ra định dạng ngày DD/MM/YYYY')).toBe('DD/MM/YYYY');

    const result = suggestExportTemplateDeterministic({
      voucherKind: 'sale',
      prompt: 'Export sales columns: DocDate, DocNo, CustomerName, TaxCode, Amount, ISO date',
    });
    expect(result.dateFormat).toBe('YYYY-MM-DD');
    expect(result.columns.map((c) => c.fieldKey)).toEqual([
      'entryDate',
      'voucherNo',
      'party.name',
      'party.taxCode',
      'line.amount',
    ]);
  });

  it('sanitizes Excel forbidden characters and caps sheetName at 31 chars', () => {
    expect(sanitizeSheetName('Bao:cao\\ban/hang?*2026[Q1]', 'sale')).toBe('Baocaobanhang2026Q1');
    expect(sanitizeSheetName(':::///***???[[[]]]', 'cash')).toBe('Thu_Chi');
    expect(sanitizeSheetName('A'.repeat(45), 'purchase')).toHaveLength(31);

    const result = suggestExportTemplateDeterministic({
      voucherKind: 'purchase',
      prompt: 'Sheet: Bang:ke/mua*vao?2026[1], Ngày chứng từ, Số hóa đơn, Thành tiền',
    });
    expect(result.sheetName).toBe('Bangkemuavao20261');
    expect(result.sheetName).not.toMatch(/[:\\/?*[\]]/);
    expect(result.sheetName.length).toBeLessThanOrEqual(31);
  });

  it('normalizes Vietnamese đ/Đ and diacritics consistently', () => {
    expect(normalizeVietnameseToken('Đơn vị tính (*)')).toBe('don vi tinh');
    expect(normalizeVietnameseToken('Địa chỉ NCC')).toBe('dia chi ncc');
  });

  it('neutralizes Excel formula-prefixed headers and strips bidi/stealth characters', () => {
    const result = suggestExportTemplateDeterministic({
      voucherKind: 'purchase',
      prompt: "=1+1 Ngày chứng từ\t+SUM(A1:A9) MST\t=CMD|' /C calc'!A0 Số hóa đơn\t-SUM(A1) Tiền hàng\t@SUM(A1) Thuế GTGT\tTên\u202E nhà cung cấp",
    });

    expect(result.columns).toEqual([
      { header: 'Ngày hạch toán', fieldKey: 'entryDate' },
      { header: 'Mã số thuế', fieldKey: 'party.taxCode' },
      { header: 'Số hóa đơn', fieldKey: 'invoice.number' },
      { header: 'Thành tiền', fieldKey: 'line.amount' },
      { header: 'Tiền thuế GTGT', fieldKey: 'vatAmount' },
      { header: 'Tên nhà cung cấp', fieldKey: 'party.name' },
    ]);
    for (const col of result.columns) {
      expect(col.header).not.toMatch(/^[=+\-@]/);
      expect(col.header).not.toMatch(/\p{Cf}/u);
    }
  });

  it('sanitizes quoted, formula-prefixed, reserved History, and stealth-char sheet names', () => {
    expect(sanitizeSheetName("'MySheet'", 'sale')).toBe('MySheet');
    expect(sanitizeSheetName('=Sheet1', 'purchase')).toBe('Sheet1');
    expect(sanitizeSheetName("'=Sheet1'", 'purchase')).toBe('Sheet1');
    expect(sanitizeSheetName('History', 'sale')).toBe('Ban_Hang');
    expect(sanitizeSheetName('HISTORY', 'cash')).toBe('Thu_Chi');
    expect(sanitizeSheetName('Bang\u202EKe\u200B2026', 'purchase')).toBe('BangKe2026');
  });
});
