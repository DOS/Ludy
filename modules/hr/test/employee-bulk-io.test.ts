// SPDX-License-Identifier: AGPL-3.0-only
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
  buildCsvText,
  neutralizeSpreadsheetCell,
  parseBulkCsv,
  parseBulkCsvToSourceRows,
} from '../src/employee-bulk-io.ts';

describe('employee bulk import/export CSV & formula neutralization', () => {
  it('neutralizes formula-injection prefixes across CSV cells and preserves normal values', () => {
    expect(neutralizeSpreadsheetCell('=HYPERLINK("http://example.test","x")')).toBe(
      '\'=HYPERLINK("http://example.test","x")',
    );
    expect(neutralizeSpreadsheetCell('+84900000001')).toBe("'+84900000001");
    expect(neutralizeSpreadsheetCell('-ABC')).toBe("'-ABC");
    expect(neutralizeSpreadsheetCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(neutralizeSpreadsheetCell('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeSpreadsheetCell('\r=1+1')).toBe("'\r=1+1");
    expect(neutralizeSpreadsheetCell('  =CMD()')).toBe("'  =CMD()");
    expect(neutralizeSpreadsheetCell('Nguyễn Văn An')).toBe('Nguyễn Văn An');

    const csv = buildCsvText(['Họ và tên', 'Địa chỉ'], [['=CMD|calc', '12 Lê Lợi, Q1']]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain("'=CMD|calc");
    expect(csv).toContain('"12 Lê Lợi, Q1"');
  });

  it('parses RFC 4180 CSV with Vietnamese/English headers and rejects oversized batches', () => {
    const csv = [
      '\uFEFF"Họ và tên *",Loại hợp đồng *,Ngày hiệu lực *,Lương cơ bản,Số CCCD/CMND',
      '"Nguyễn Văn An",indefinite,01/03/2026,"15,000,000",079095000001',
      '"Trần Thị Bình",fixed_term,2026-04-01,12000000,001200123456',
    ].join('\r\n');

    const { rows, unknownHeaders } = parseBulkCsvToSourceRows(csv);
    expect(unknownHeaders).toEqual([]);
    expect(rows).toEqual([
      {
        rowNumber: 2,
        displayName: 'Nguyễn Văn An',
        contractType: 'indefinite',
        effectiveFrom: '01/03/2026',
        baseWage: '15,000,000',
        identityNumber: '079095000001',
      },
      {
        rowNumber: 3,
        displayName: 'Trần Thị Bình',
        contractType: 'fixed_term',
        effectiveFrom: '2026-04-01',
        baseWage: '12000000',
        identityNumber: '001200123456',
      },
    ]);

    const overLimit = ['Họ và tên *', ...Array.from({ length: 501 }, (_, i) => `Nhân viên ${i + 1}`)].join('\n');
    expect(() => parseBulkCsv(overLimit)).toThrow(/500/);
  });

  it('keeps ExcelJS neutralized string cells free of formula definitions', async () => {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('Test');
    const bad = '=SUM(1,1)';
    const cell = sheet.addRow([neutralizeSpreadsheetCell(bad)]).getCell(1);
    cell.numFmt = '@';
    const rawBuf = await wb.xlsx.writeBuffer();
    const loaded = new ExcelJS.Workbook();
    await loaded.xlsx.load(rawBuf);
    const readCell = loaded.getWorksheet('Test')?.getRow(1).getCell(1);
    expect(readCell?.formula).toBeUndefined();
    expect(readCell?.value).toBe("'=SUM(1,1)");
  });
});
