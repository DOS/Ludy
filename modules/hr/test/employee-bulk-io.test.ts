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
      '\uFEFF"Họ và tên *",Loại hợp đồng *,Ngày hiệu lực *,Hình thức trả lương,Lương cơ bản,Đơn giá giờ,Đơn giá sản phẩm,Giờ chuẩn/ngày,Số CCCD/CMND',
      '"Nguyễn Văn An",indefinite,01/03/2026,monthly,"15,000,000",,,,079095000001',
      '"Trần Thị Bình",fixed_term,2026-04-01,hourly,,120000,,4.5,001200123456',
      '"Lê Văn Cường",none,2026-04-15,piece_rate,,,35000,8,079092000002',
    ].join('\r\n');

    const { rows, unknownHeaders } = parseBulkCsvToSourceRows(csv);
    expect(unknownHeaders).toEqual([]);
    expect(rows).toEqual([
      {
        rowNumber: 2,
        displayName: 'Nguyễn Văn An',
        contractType: 'indefinite',
        effectiveFrom: '01/03/2026',
        payBasis: 'monthly',
        baseWage: '15,000,000',
        identityNumber: '079095000001',
      },
      {
        rowNumber: 3,
        displayName: 'Trần Thị Bình',
        contractType: 'fixed_term',
        effectiveFrom: '2026-04-01',
        payBasis: 'hourly',
        hourlyRate: '120000',
        scheduledHoursPerDay: '4.5',
        identityNumber: '001200123456',
      },
      {
        rowNumber: 4,
        displayName: 'Lê Văn Cường',
        contractType: 'none',
        effectiveFrom: '2026-04-15',
        payBasis: 'piece_rate',
        pieceRate: '35000',
        scheduledHoursPerDay: '8',
        identityNumber: '079092000002',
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
