// SPDX-License-Identifier: AGPL-3.0-only
// Shared printable header and signature-footer helper for accounting workbooks (#6880).
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
  BOOK_SIGNATURE_DATE_LINE,
  BOOK_SIGNATURE_HINTS,
  BOOK_SIGNATURE_ROLES,
  BOOK_SIGNATURE_ROW_COUNT,
  bookHeaderRowCount,
  resolveBookUnit,
  signatureColumns,
  writeBookHeader,
  writeBookSignatureFooter,
} from '../src/book-export-chrome.ts';

const rowsOf = (sheet: ExcelJS.Worksheet) => (sheet.getRows(1, sheet.rowCount) ?? []).map((r) => (r.values as unknown[]).slice(1));

describe('book-export-chrome', () => {
  it('writes unit name, tax code, address, optional verified form code, title, period and notices', () => {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('Test');
    const options = {
      notices: ['BẢN NHÁP'],
      unit: { name: 'Công ty TNHH Minh Anh', taxCode: '0101234564', address: '123 Lê Lợi, Q.1, TP.HCM' },
      formCode: 'S03a-DNN',
      title: 'Sổ nhật ký chung',
      period: 'Từ ngày 2026-01-01 đến ngày 2026-12-31',
    };
    const written = writeBookHeader(sheet, options);
    expect(written).toBe(bookHeaderRowCount(options));
    expect(written).toBe(7);
    expect(rowsOf(sheet)).toEqual([
      ['BẢN NHÁP'],
      ['Đơn vị: Công ty TNHH Minh Anh'],
      ['MST: 0101234564'],
      ['Địa chỉ: 123 Lê Lợi, Q.1, TP.HCM'],
      ['Mẫu số: S03a-DNN'],
      ['Sổ nhật ký chung'],
      ['Kỳ báo cáo: Từ ngày 2026-01-01 đến ngày 2026-12-31'],
    ]);
    expect(sheet.getRow(1).font?.bold).toBe(true);
    expect(sheet.getRow(2).font?.bold).toBe(true);
    expect(sheet.getRow(3).font?.bold).toBeFalsy();
    expect(sheet.getRow(6).font?.bold).toBe(true);
  });

  it('omits optional fields when blank and keeps formula-like payloads inert text', () => {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('Safe');
    const unit = resolveBookUnit({ name: '=HYPERLINK("http://evil.example","x")', taxCode: '   ', address: '+123' }, 'fallback');
    writeBookHeader(sheet, { unit, title: 'Sổ cái' });
    expect(rowsOf(sheet)).toEqual([
      ['Đơn vị: =HYPERLINK("http://evil.example","x")'],
      ['Địa chỉ: +123'],
      ['Sổ cái'],
    ]);
    for (let r = 1; r <= 3; r++) {
      const cell = sheet.getRow(r).getCell(1);
      expect(cell.type).toBe(ExcelJS.ValueType.String);
      expect(cell.numFmt).toBe('@');
      expect(cell.formula).toBeUndefined();
    }
  });

  it('writes the date line and three signature columns cleanly across sheet widths', () => {
    expect(signatureColumns(3)).toEqual([1, 2, 3]);
    expect(signatureColumns(6)).toEqual([1, 3, 6]);
    expect(signatureColumns(8)).toEqual([1, 4, 8]);
    expect(signatureColumns(10)).toEqual([1, 5, 10]);

    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('Footer');
    const written = writeBookSignatureFooter(sheet, { columnCount: 6 });
    expect(written).toBe(BOOK_SIGNATURE_ROW_COUNT);
    expect(rowsOf(sheet)).toEqual([
      [],
      [undefined, undefined, undefined, undefined, undefined, BOOK_SIGNATURE_DATE_LINE],
      [BOOK_SIGNATURE_ROLES[0], undefined, BOOK_SIGNATURE_ROLES[1], undefined, undefined, BOOK_SIGNATURE_ROLES[2]],
      [BOOK_SIGNATURE_HINTS[0], undefined, BOOK_SIGNATURE_HINTS[1], undefined, undefined, BOOK_SIGNATURE_HINTS[2]],
    ]);
    expect(sheet.getRow(3).font?.bold).toBe(true);
    expect(sheet.getRow(4).font?.italic).toBe(true);
  });
});
