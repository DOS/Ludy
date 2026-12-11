// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Circular 78/96 Form 01/TNDN pure builder and formula-safe CSV export (Wave 70d, Refs #8128).
import { describe, expect, it } from 'vitest';
import {
  buildForm01TndnCsv,
  buildForm01TndnReport,
  escapeForm01TndnCsvCell,
  type Form01TndnSourceRow,
} from '../src/domain/form-01-tndn.ts';

describe('form-01-tndn domain (Wave 70d, #8128)', () => {
  it('builds rows with 1-based index, exact decimal.js totals, and flags missing seller info', () => {
    const sourceRows: Form01TndnSourceRow[] = [
      {
        documentId: '00000000-0000-4000-8000-000000000001',
        lineNo: 1,
        purchaseDate: '2026-04-05',
        sellerName: 'Nguyen Van An',
        sellerAddress: 'Xa Tan Phu, Dong Nai',
        sellerTaxCode: '079090001234',
        description: 'Nong san tuoi',
        quantity: '10.500000',
        unitPrice: '120000.0000',
        totalAmount: '1260000.0000',
      },
      {
        documentId: '00000000-0000-4000-8000-000000000002',
        lineNo: null,
        purchaseDate: '2026-04-12',
        sellerName: 'Tran Thi Binh',
        sellerAddress: null,
        sellerTaxCode: null,
        description: 'Dich vu boc xep',
        quantity: null,
        unitPrice: null,
        totalAmount: '500000.50',
      },
      {
        documentId: '00000000-0000-4000-8000-000000000003',
        lineNo: 1,
        purchaseDate: '2026-04-18',
        sellerName: '   ',
        sellerAddress: 'Quan 1, TP.HCM',
        sellerTaxCode: null,
        description: 'Vat lieu phu',
        quantity: '2',
        unitPrice: '150000',
        totalAmount: '300000.50',
      },
    ];

    const report = buildForm01TndnReport({
      legalEntityId: '00000000-0000-4000-8000-000000000099',
      from: '2026-04-01',
      to: '2026-04-30',
      sourceRows,
    });

    expect(report.rowCount).toBe(3);
    expect(report.totalAmount).toBe('2060001');
    expect(report.missingSellerInfoCount).toBe(2);
    expect(report.truncated).toBe(false);

    expect(report.rows[0]).toEqual({
      index: 1,
      documentId: '00000000-0000-4000-8000-000000000001',
      purchaseDate: '2026-04-05',
      sellerName: 'Nguyen Van An',
      sellerAddressOrId: 'Xa Tan Phu, Dong Nai - 079090001234',
      description: 'Nong san tuoi',
      quantity: '10.5',
      unitPrice: '120000',
      totalAmount: '1260000',
      missingSellerInfo: false,
    });

    expect(report.rows[1]).toEqual({
      index: 2,
      documentId: '00000000-0000-4000-8000-000000000002',
      purchaseDate: '2026-04-12',
      sellerName: 'Tran Thi Binh',
      sellerAddressOrId: '',
      description: 'Dich vu boc xep',
      quantity: '1',
      unitPrice: '500000.5',
      totalAmount: '500000.5',
      missingSellerInfo: true,
    });

    expect(report.rows[2]?.missingSellerInfo).toBe(true);
    expect(report.rows[2]?.sellerName).toBe('');
  });

  it('returns zero totals for an empty period', () => {
    const report = buildForm01TndnReport({
      legalEntityId: '00000000-0000-4000-8000-000000000099',
      from: '2026-05-01',
      to: '2026-05-31',
      sourceRows: [],
      truncated: false,
    });

    expect(report.rows).toEqual([]);
    expect(report.rowCount).toBe(0);
    expect(report.totalAmount).toBe('0');
    expect(report.missingSellerInfoCount).toBe(0);
  });

  it('neutralizes Excel formula-injection prefixes and quotes RFC-4180 special characters', () => {
    expect(escapeForm01TndnCsvCell('=CMD("calc")')).toBe('"\'=CMD(""calc"")"');
    expect(escapeForm01TndnCsvCell('+1+2')).toBe("'+1+2");
    expect(escapeForm01TndnCsvCell('-100')).toBe("'-100");
    expect(escapeForm01TndnCsvCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(escapeForm01TndnCsvCell('\tmalicious')).toBe("'\tmalicious");
    expect(escapeForm01TndnCsvCell('\rmalicious')).toBe('"\'\rmalicious"');
    expect(escapeForm01TndnCsvCell('A, "B"\nC')).toBe('"A, ""B""\nC"');
    expect(escapeForm01TndnCsvCell('Plain text')).toBe('Plain text');
  });

  it('generates RFC-4180 CSV with headers, sanitized rows, and total row', () => {
    const report = buildForm01TndnReport({
      legalEntityId: '00000000-0000-4000-8000-000000000099',
      from: '2026-04-01',
      to: '2026-04-30',
      sourceRows: [
        {
          documentId: '00000000-0000-4000-8000-000000000001',
          lineNo: 1,
          purchaseDate: '2026-04-05',
          sellerName: '=HYPERLINK("http://evil")',
          sellerAddress: 'Quan 3, TP.HCM',
          sellerTaxCode: null,
          description: 'Ca phe, loai "A"',
          quantity: '5',
          unitPrice: '100000',
          totalAmount: '500000',
        },
      ],
    });

    const csv = buildForm01TndnCsv(report);
    const lines = csv.split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('STT,Ngày mua hàng,Tên người bán');
    expect(lines[1]).toBe(
      '1,2026-04-05,"\'=HYPERLINK(""http://evil"")","Quan 3, TP.HCM","Ca phe, loai ""A""",5,100000,500000,',
    );
    expect(lines[2]).toBe('Tổng cộng,,,,,,,500000,');
  });
});
