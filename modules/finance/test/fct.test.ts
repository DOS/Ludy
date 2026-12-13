// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Foreign Contractor Tax (Circular 103/2014/TT-BTC & Form 01/NTNN; issue #8573 FCT-1):
// - All 8 deemed rate categories (Art. 12-13)
// - GROSS and NET sequential gross-up arithmetic (decimal.js, ROUND_HALF_UP to whole VND)
// - Journal voucher lines (TK 33382 credit invariant; TT133 6422 vs TT99 6427; 1331 deductible vs expense; 331 GROSS)
// - HTKK Form 01/NTNN XML escaping & 14-digit HTKK amount cap
// - Streamed Excel workbook & formula-injection protection ('@' Text format).
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
  FCT_DEEMED_RATES,
  FCT_LIABILITY_ACCOUNT,
  FCT_SERVICE_CATEGORIES,
  buildFctJournalLines,
  calculateFct,
  fctVoucherDescription,
  fctVoucherKey,
  parseFctKey,
  type FctServiceCategory,
} from '../src/domain/fct.ts';
import { buildForm01NtnnXml } from '../src/domain/fct-01ntnn-xml.ts';
import { HtkkAmountError } from '../src/domain/vat-01gtgt-xml.ts';
import { vatPeriod } from '../src/domain/vat-return.ts';
import { buildFctWorkbook } from '../src/fct-export.ts';

describe('FCT Circular 103/2014/TT-BTC domain calculator (#8573)', () => {
  it('defines all 8 Circular 103 deemed rate categories', () => {
    expect(FCT_SERVICE_CATEGORIES).toHaveLength(8);
    expect(FCT_DEEMED_RATES.services_saas).toMatchObject({ citRate: '0.05', vatRate: '0.05' });
    expect(FCT_DEEMED_RATES.software_royalty).toMatchObject({ citRate: '0.10', vatRate: '0' });
    expect(FCT_DEEMED_RATES.trading_goods).toMatchObject({ citRate: '0.01', vatRate: '0' });
    expect(FCT_DEEMED_RATES.equipment_lease).toMatchObject({ citRate: '0.05', vatRate: '0.05' });
    expect(FCT_DEEMED_RATES.construction_without_materials).toMatchObject({ citRate: '0.02', vatRate: '0.05' });
    expect(FCT_DEEMED_RATES.construction_with_materials).toMatchObject({ citRate: '0.02', vatRate: '0.03' });
    expect(FCT_DEEMED_RATES.loan_interest).toMatchObject({ citRate: '0.05', vatRate: '0' });
    expect(FCT_DEEMED_RATES.international_transport).toMatchObject({ citRate: '0.02', vatRate: '0' });
  });

  it('computes NET sequential gross-up and matches GROSS as exact inverse for services_saas (5% CIT, 5% VAT)', () => {
    // NET = 4,000 USD * 25,000 = 100,000,000 VND
    // CIT taxable = 100,000,000 / 0.95 = 105,263,158; CIT = round(105,263,158 * 0.05) = 5,263,158
    // VAT taxable = (100,000,000 + 5,263,158) / 0.95 = 110,803,324; VAT = round(110,803,324 * 0.05) = 5,540,166
    const net = calculateFct({
      contractMode: 'net',
      serviceCategory: 'services_saas',
      foreignAmount: '4000.00',
      exchangeRate: '25000',
    });
    expect(net).toEqual({
      baseVnd: '100000000',
      citRate: '0.05',
      vatRate: '0.05',
      citTaxableVnd: '105263158',
      citAmountVnd: '5263158',
      vatTaxableVnd: '110803324',
      vatAmountVnd: '5540166',
      totalTaxVnd: '10803324',
    });

    // Inverse check: GROSS with baseVnd = 110,803,324 yields identical VAT and CIT to the dong
    const gross = calculateFct({
      contractMode: 'gross',
      serviceCategory: 'services_saas',
      foreignAmount: '110803324',
      exchangeRate: '1',
    });
    expect(gross.vatTaxableVnd).toBe('110803324');
    expect(gross.vatAmountVnd).toBe('5540166');
    expect(gross.citTaxableVnd).toBe('105263158');
    expect(gross.citAmountVnd).toBe('5263158');
    expect(gross.totalTaxVnd).toBe('10803324');
  });

  it('computes all 8 categories cleanly for both NET and GROSS without NaN or negative values', () => {
    const cases: Array<[FctServiceCategory, string, string]> = [
      ['services_saas', '5263158', '5540166'],
      ['software_royalty', '11111111', '0'],
      ['trading_goods', '1010101', '0'],
      ['equipment_lease', '5263158', '5540166'],
      ['construction_without_materials', '2040816', '5370569'],
      ['construction_with_materials', '2040816', '3155902'],
      ['loan_interest', '5263158', '0'],
      ['international_transport', '2040816', '0'],
    ];
    for (const [category, expectedNetCit, expectedNetVat] of cases) {
      const net = calculateFct({
        contractMode: 'net',
        serviceCategory: category,
        foreignAmount: '10000',
        exchangeRate: '10000',
      });
      expect(net.citAmountVnd).toBe(expectedNetCit);
      expect(net.vatAmountVnd).toBe(expectedNetVat);

      const gross = calculateFct({
        contractMode: 'gross',
        serviceCategory: category,
        foreignAmount: '10000',
        exchangeRate: '10000',
      });
      expect(Number(gross.totalTaxVnd)).toBeGreaterThan(0);
    }
  });

  it('builds balanced journal lines crediting ONLY 33382 (never 3334 or 33311)', () => {
    const partyId = '01950000-0000-7000-8000-000000000001';

    // GROSS -> Dr 331 (partyId) / Cr 33382
    const grossLines = buildFctJournalLines({
      contractMode: 'gross',
      citAmountVnd: '5263158',
      vatAmountVnd: '5540166',
      deductibleVat: true,
      partyId,
      regime: 'tt133',
    });
    expect(grossLines).toEqual([
      expect.objectContaining({ account: '331', partyId, debit: '10803324', credit: '0' }),
      expect.objectContaining({ account: FCT_LIABILITY_ACCOUNT, partyId: null, debit: '0', credit: '10803324' }),
    ]);

    // GROSS without partyId throws
    expect(() =>
      buildFctJournalLines({
        contractMode: 'gross',
        citAmountVnd: '5263158',
        vatAmountVnd: '5540166',
        deductibleVat: true,
        partyId: null,
        regime: 'tt133',
      }),
    ).toThrow(/partyId/);

    // NET TT133 deductible VAT -> Dr 6422 + Dr 1331 / Cr 33382
    const netTt133 = buildFctJournalLines({
      contractMode: 'net',
      citAmountVnd: '5263158',
      vatAmountVnd: '5540166',
      deductibleVat: true,
      partyId: null,
      regime: 'tt133',
    });
    expect(netTt133.map((l) => [l.account, l.debit, l.credit])).toEqual([
      ['6422', '5263158', '0'],
      ['1331', '5540166', '0'],
      ['33382', '0', '10803324'],
    ]);

    // NET TT99 deductible VAT -> Dr 6427 + Dr 1331 / Cr 33382
    const netTt99 = buildFctJournalLines({
      contractMode: 'net',
      citAmountVnd: '5263158',
      vatAmountVnd: '5540166',
      deductibleVat: true,
      partyId: null,
      regime: 'tt99',
    });
    expect(netTt99.map((l) => [l.account, l.debit, l.credit])).toEqual([
      ['6427', '5263158', '0'],
      ['1331', '5540166', '0'],
      ['33382', '0', '10803324'],
    ]);

    // NET TT99 non-deductible VAT -> Dr 6427 (CIT) + Dr 6427 (VAT) / Cr 33382
    const netNonDeductible = buildFctJournalLines({
      contractMode: 'net',
      citAmountVnd: '5263158',
      vatAmountVnd: '5540166',
      deductibleVat: false,
      partyId: null,
      regime: 'tt99',
    });
    expect(netNonDeductible.map((l) => [l.account, l.debit, l.credit])).toEqual([
      ['6427', '5263158', '0'],
      ['6427', '5540166', '0'],
      ['33382', '0', '10803324'],
    ]);

    // COA invariant across all lines: NEVER 3334 or 33311
    for (const lines of [grossLines, netTt133, netTt99, netNonDeductible]) {
      for (const l of lines) {
        expect(l.account).not.toBe('3334');
        expect(l.account).not.toBe('33311');
      }
    }
  });

  it('round-trips the reserved [fct:<uuid>] description key', () => {
    const id = '01950000-0000-7000-8000-0000000000ab';
    const desc = fctVoucherDescription('2026-09', id, 'AWS Singapore Pte. Ltd.');
    expect(desc).toContain(fctVoucherKey(id));
    expect(parseFctKey(desc)).toBe(id);
    expect(parseFctKey('Bút toán bình thường')).toBeNull();
  });

  it('generates escaped HTKK Form 01/NTNN XML and enforces the 14-digit HTKK limit', () => {
    const xml = buildForm01NtnnXml(
      {
        period: vatPeriod('2026-09'),
        rows: [
          {
            id: '01950000-0000-7000-8000-000000000001',
            contractorName: 'Cloud & <SaaS> "Inc." \'SG\'',
            contractorTaxCode: '9999999999',
            contractMode: 'net',
            serviceCategory: 'services_saas',
            currency: 'USD',
            foreignAmount: '4000.00',
            exchangeRate: '25000.000000',
            baseVnd: '100000000',
            citRate: '0.0500',
            vatRate: '0.0500',
            citTaxableVnd: '105263158',
            citAmountVnd: '5263158',
            vatTaxableVnd: '110803324',
            vatAmountVnd: '5540166',
          },
        ],
      },
      { taxCode: '0312345678', name: 'Công ty TNHH <A & B>', address: 'TP. HCM' },
      { today: '2026-10-15' },
    );

    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<maTKhai>01/NTNN</maTKhai>');
    expect(xml).toContain('<tenNNT>Công ty TNHH &lt;A &amp; B&gt;</tenNNT>');
    expect(xml).toContain('<tenNhaThau>Cloud &amp; &lt;SaaS&gt; &quot;Inc.&quot; &apos;SG&apos;</tenNhaThau>');
    expect(xml).toContain('<tongThueGTGTPhaiNop>5540166</tongThueGTGTPhaiNop>');
    expect(xml).toContain('<tongThueTNDNPhaiNop>5263158</tongThueTNDNPhaiNop>');
    expect(xml).toContain('<tongSoThuePhaiNop>10803324</tongSoThuePhaiNop>');

    expect(() =>
      buildForm01NtnnXml(
        {
          period: vatPeriod('2026-09'),
          rows: [
            {
              id: '01950000-0000-7000-8000-000000000002',
              contractorName: 'Huge Corp',
              contractorTaxCode: null,
              contractMode: 'net',
              serviceCategory: 'services_saas',
              currency: 'USD',
              foreignAmount: '999999999999.00',
              exchangeRate: '25000.000000',
              baseVnd: '100000000000000',
              citRate: '0.0500',
              vatRate: '0.0500',
              citTaxableVnd: '100000000000000',
              citAmountVnd: '5000000000000',
              vatTaxableVnd: '100000000000000',
              vatAmountVnd: '5000000000000',
            },
          ],
        },
        { taxCode: '0312345678', name: 'Công ty A', address: null },
        { today: '2026-10-15' },
      ),
    ).toThrow(HtkkAmountError);
  });

  it('streams Excel workbook with "@" Text format preventing formula injection and excludes voided rows', async () => {
    const bytes = await buildFctWorkbook({
      period: vatPeriod('2026-Q3'),
      orgName: 'Công ty Thử Nghiệm',
      assessments: [
        {
          id: 'a1',
          contractorName: '=HYPERLINK("http://evil.example","Click")',
          contractorTaxCode: '9999999999',
          invoiceRef: 'INV-001',
          contractMode: 'net',
          serviceCategory: 'services_saas',
          currency: 'USD',
          foreignAmount: '1000.00',
          exchangeRate: '25000.000000',
          baseVnd: '25000000',
          citRate: '0.0500',
          vatRate: '0.0500',
          citTaxableVnd: '26315789',
          citAmountVnd: '1315789',
          vatTaxableVnd: '27700831',
          vatAmountVnd: '1385042',
          totalTaxVnd: '2700831',
          deductibleVat: true,
          status: 'posted',
        },
        {
          id: 'a2',
          contractorName: 'Voided Vendor',
          contractorTaxCode: null,
          invoiceRef: null,
          contractMode: 'gross',
          serviceCategory: 'software_royalty',
          currency: 'USD',
          foreignAmount: '500.00',
          exchangeRate: '25000.000000',
          baseVnd: '12500000',
          citRate: '0.1000',
          vatRate: '0.0000',
          citTaxableVnd: '12500000',
          citAmountVnd: '1250000',
          vatTaxableVnd: '12500000',
          vatAmountVnd: '0',
          totalTaxVnd: '1250000',
          deductibleVat: false,
          status: 'voided',
        },
      ],
      totals: {
        count: 1,
        draftCount: 0,
        postedCount: 1,
        baseVnd: '25000000',
        citAmountVnd: '1315789',
        vatAmountVnd: '1385042',
        totalTaxVnd: '2700831',
      },
    });

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const detail = wb.getWorksheet('Chi tiết nhà thầu');
    expect(detail).toBeDefined();
    // Row 1 = header, Row 2 = posted assessment, Row 3 = Tổng cộng (voided row excluded)
    expect(detail?.rowCount).toBe(3);
    const contractorCell = detail?.getRow(2).getCell(2);
    expect(contractorCell?.value).toBe('=HYPERLINK("http://evil.example","Click")');
    expect(contractorCell?.numFmt).toBe('@');
    expect(detail?.getRow(2).getCell(18).value).toBe(2700831);
  });
});
