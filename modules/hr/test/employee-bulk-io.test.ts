// SPDX-License-Identifier: AGPL-3.0-only
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { HR_BULK_EXPORT_MAX_ROWS } from '@ludy/kernel-contract';
import {
  buildCsvText,
  neutralizeSpreadsheetCell,
  parseBulkCsv,
  parseBulkCsvToSourceRows,
  pickExportEmploymentTerm,
  sliceExportRowsWithTruncation,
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

  it('signals truncation cleanly when fetched rows exceed the 5,000-row export cap (#5450)', () => {
    expect(HR_BULK_EXPORT_MAX_ROWS).toBe(5000);

    const emptySlice = sliceExportRowsWithTruncation([]);
    expect(emptySlice).toEqual({
      rows: [],
      exportedCount: 0,
      limit: 5000,
      truncated: false,
    });

    const exactRows = Array.from({ length: 5000 }, (_, i) => `emp-${i + 1}`);
    const exactSlice = sliceExportRowsWithTruncation(exactRows);
    expect(exactSlice.truncated).toBe(false);
    expect(exactSlice.limit).toBe(5000);
    expect(exactSlice.exportedCount).toBe(5000);
    expect(exactSlice.rows).toHaveLength(5000);
    expect(exactSlice.rows[4999]).toBe('emp-5000');

    const overCapRows = Array.from({ length: 5001 }, (_, i) => `emp-${i + 1}`);
    const truncatedSlice = sliceExportRowsWithTruncation(overCapRows);
    expect(truncatedSlice.truncated).toBe(true);
    expect(truncatedSlice.limit).toBe(5000);
    expect(truncatedSlice.exportedCount).toBe(5000);
    expect(truncatedSlice.rows).toHaveLength(5000);
    expect(truncatedSlice.rows[0]).toBe('emp-1');
    expect(truncatedSlice.rows[4999]).toBe('emp-5000');
  });

  it('deterministically selects active terms or the soonest upcoming term when all terms are future-dated (#5450)', () => {
    const today = '2026-06-15';

    expect(pickExportEmploymentTerm(null, today)).toBeNull();
    expect(pickExportEmploymentTerm(undefined, today)).toBeNull();
    expect(pickExportEmploymentTerm([], today)).toBeNull();
    expect(
      pickExportEmploymentTerm(
        [
          {
            id: '00000000-0000-7000-8000-000000000001',
            effective_from: null,
            contract_type: 'indefinite',
            pay_basis: 'monthly',
            region: 'I',
            base_wage: '10000000',
            hourly_rate: null,
            piece_rate: null,
          },
          {
            id: '00000000-0000-7000-8000-000000000002',
            effective_from: 'not-a-date',
            contract_type: 'indefinite',
            pay_basis: 'monthly',
            region: 'I',
            base_wage: '10000000',
            hourly_rate: null,
            piece_rate: null,
          },
        ],
        today,
      ),
    ).toBeNull();

    // Multiple future-dated terms supplied out of order (and mixing Date + ISO string):
    // intentionally picks `valid[0]` = soonest upcoming scheduled term (`2026-08-01`).
    const futureOnlyPicked = pickExportEmploymentTerm(
      [
        {
          id: '00000000-0000-7000-8000-000000000030',
          effective_from: '2026-12-01',
          contract_type: 'indefinite',
          pay_basis: 'monthly',
          region: 'III',
          base_wage: '22000000',
          hourly_rate: null,
          piece_rate: null,
        },
        {
          id: '00000000-0000-7000-8000-000000000010',
          effective_from: new Date('2026-08-01T00:00:00.000Z'),
          contract_type: 'fixed_term',
          pay_basis: 'monthly',
          region: 'I',
          base_wage: '14000000',
          hourly_rate: null,
          piece_rate: null,
        },
        {
          id: '00000000-0000-7000-8000-000000000020',
          effective_from: '2026-10-01',
          contract_type: 'fixed_term',
          pay_basis: 'monthly',
          region: 'II',
          base_wage: '18000000',
          hourly_rate: null,
          piece_rate: null,
        },
      ],
      today,
    );
    expect(futureOnlyPicked).toEqual({
      effectiveFrom: '2026-08-01',
      contractType: 'fixed_term',
      payBasis: 'monthly',
      region: 'I',
      baseWage: '14000000',
      hourlyRate: null,
      pieceRate: null,
    });

    // Deterministic tie-breaking by `id` when synthetic unit inputs share the same future date
    const tiedFuturePicked = pickExportEmploymentTerm(
      [
        {
          id: '00000000-0000-7000-8000-000000000099',
          effective_from: '2026-08-01',
          contract_type: 'indefinite',
          pay_basis: 'monthly',
          region: 'II',
          base_wage: '19000000',
          hourly_rate: null,
          piece_rate: null,
        },
        {
          id: '00000000-0000-7000-8000-000000000005',
          effective_from: '2026-08-01',
          contract_type: 'fixed_term',
          pay_basis: 'monthly',
          region: 'I',
          base_wage: '15000000',
          hourly_rate: null,
          piece_rate: null,
        },
      ],
      today,
    );
    expect(tiedFuturePicked?.baseWage).toBe('15000000');

    // Mixed historical, active, and future terms: selects the latest term with `effectiveFrom <= today`
    const mixedPicked = pickExportEmploymentTerm(
      [
        {
          id: '00000000-0000-7000-8000-000000000003',
          effective_from: '2026-09-01',
          contract_type: 'indefinite',
          pay_basis: 'monthly',
          region: 'II',
          base_wage: '25000000',
          hourly_rate: null,
          piece_rate: null,
        },
        {
          id: '00000000-0000-7000-8000-000000000001',
          effective_from: '2025-01-01',
          contract_type: 'fixed_term',
          pay_basis: 'monthly',
          region: 'I',
          base_wage: '12000000',
          hourly_rate: null,
          piece_rate: null,
        },
        {
          id: '00000000-0000-7000-8000-000000000002',
          effective_from: '2026-06-15',
          contract_type: 'indefinite',
          pay_basis: 'monthly',
          region: 'I',
          base_wage: '17500000',
          hourly_rate: null,
          piece_rate: null,
        },
      ],
      today,
    );
    expect(mixedPicked).toEqual({
      effectiveFrom: '2026-06-15',
      contractType: 'indefinite',
      payBasis: 'monthly',
      region: 'I',
      baseWage: '17500000',
      hourlyRate: null,
      pieceRate: null,
    });
  });
});
