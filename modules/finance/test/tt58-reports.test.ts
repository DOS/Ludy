// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Circular 58/2026/TT-BTC B01-DNSN & B02-DNSN pure builders and streaming Excel export (#8906, TT58-2).
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
  TT58_CIT_PERCENTAGE_EXEMPT_REASON,
  TT58_NOT_ACTIVE_REASON,
  type Tt58StatementsView,
} from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import type { ReportEntry } from '../src/domain/tt133-reports.ts';
import {
  TT58_DRAFT_WATERMARK,
  buildB01Dnsn,
  buildB02Dnsn,
} from '../src/domain/tt58-reports.ts';
import { buildTt58StatementsWorkbook } from '../src/tt58-statements.ts';

const LE = '00000000-0000-4000-8000-000000000001';
const CUST_A = '00000000-0000-4000-8000-000000000011';
const CUST_B = '00000000-0000-4000-8000-000000000012';

function entry(
  entryDate: string,
  lines: Array<{ accountCode: string; debit?: string; credit?: string; partyId?: string | null }>,
  opts: { legalEntityId?: string; reversal?: boolean } = {},
): ReportEntry {
  return {
    legalEntityId: opts.legalEntityId ?? LE,
    entryDate,
    currency: 'VND',
    reversal: opts.reversal ?? false,
    lines: lines.map((l) => ({
      accountCode: l.accountCode,
      partyId: l.partyId ?? null,
      debit: l.debit ?? '0',
      credit: l.credit ?? '0',
    })),
  };
}

describe('TT58 B01-DNSN & B02-DNSN pure builders (#8906)', () => {
  it('builds a balanced B01-DNSN with prior-year comparison and party-split receivables', () => {
    const priorEntries: ReportEntry[] = [
      entry('2026-01-01', [
        { accountCode: '1111', debit: '100000000' },
        { accountCode: '4111', credit: '100000000' },
      ]),
    ];
    const currentEntries: ReportEntry[] = [
      ...priorEntries,
      // Customer A owes 30M; Customer B paid 10M in advance -> 121 = 30M, 312 = 10M
      entry('2027-03-10', [
        { accountCode: '131', debit: '30000000', partyId: CUST_A },
        { accountCode: '5111', credit: '30000000' },
      ]),
      entry('2027-04-05', [
        { accountCode: '1121', debit: '10000000' },
        { accountCode: '131', credit: '10000000', partyId: CUST_B },
      ]),
      // Fixed asset 20M and accumulated depreciation 4M -> 141 = 20M, 142 = -4M, 140 = 16M
      entry('2027-05-01', [
        { accountCode: '2111', debit: '20000000' },
        { accountCode: '1111', credit: '20000000' },
      ]),
      entry('2027-12-31', [
        { accountCode: '6422', debit: '4000000' },
        { accountCode: '2141', credit: '4000000' },
      ]),
    ];

    const res = buildB01Dnsn(currentEntries, priorEntries, {
      legalEntityId: LE,
      asOf: '2027-12-31',
      priorAsOf: '2026-12-31',
      citMethod: 'income',
    });

    expect(res.exempt).toBe(false);
    if (res.exempt) return;
    expect(res.draftPreview).toBe(true);
    expect(res.watermark).toBe(TT58_DRAFT_WATERMARK);
    expect(res.balanced).toBe(true);
    expect(res.priorBalanced).toBe(true);
    expect(res.unmappedCount).toBe(0);
    expect(res.unmappedAccounts).toEqual([]);

    const byCode = new Map(res.lines.map((l) => [l.code, l]));
    expect(byCode.get('110')?.amount).toBe('90000000');
    expect(byCode.get('110')?.priorAmount).toBe('100000000');
    expect(byCode.get('121')?.amount).toBe('30000000');
    expect(byCode.get('140')?.amount).toBe('16000000');
    expect(byCode.get('142')?.amount).toBe('-4000000');
    expect(byCode.get('200')?.amount).toBe('136000000');
    expect(byCode.get('312')?.amount).toBe('10000000');
    expect(byCode.get('411')?.amount).toBe('100000000');
    expect(byCode.get('412')?.amount).toBe('26000000');
    expect(byCode.get('500')?.amount).toBe('136000000');
    expect(res.totalAssets).toBe('136000000');
    expect(res.totalSources).toBe('136000000');
  });

  it('flags unbalanced B01-DNSN and surfaces unmapped TT133 accounts without dropping them', () => {
    const entries: ReportEntry[] = [
      // Account 121 (trading securities) is outside the micro-enterprise preset -> surfaces as unmapped
      // and causes totalAssets (200) != totalSources (500).
      entry('2027-06-01', [
        { accountCode: '1211', debit: '15000000' },
        { accountCode: '4111', credit: '15000000' },
      ]),
    ];

    const res = buildB01Dnsn(entries, null, {
      legalEntityId: LE,
      asOf: '2027-12-31',
      citMethod: 'income',
    });

    expect(res.exempt).toBe(false);
    if (res.exempt) return;
    expect(res.balanced).toBe(false);
    expect(res.unmappedCount).toBe(1);
    expect(res.unmappedAccounts).toEqual([
      { accountCode: '1211', partyId: null, amount: '15000000' },
    ]);
  });

  it('builds B02-DNSN with decimal precision, prior-year comparison, 911 exclusion, and unmapped surfacing', () => {
    const priorEntries: ReportEntry[] = [
      entry('2026-08-01', [
        { accountCode: '1121', debit: '50000000' },
        { accountCode: '5111', credit: '50000000' },
      ]),
      entry('2026-08-02', [
        { accountCode: '632', debit: '30000000' },
        { accountCode: '1561', credit: '30000000' },
      ]),
    ];
    const currentEntries: ReportEntry[] = [
      entry('2027-02-01', [
        { accountCode: '1121', debit: '100000000.10' },
        { accountCode: '5111', credit: '100000000.10' },
      ]),
      entry('2027-02-02', [
        { accountCode: '1121', debit: '0.20' },
        { accountCode: '5111', credit: '0.20' },
      ]),
      entry('2027-02-15', [
        { accountCode: '632', debit: '40000000' },
        { accountCode: '1561', credit: '40000000' },
      ]),
      entry('2027-03-01', [
        { accountCode: '6422', debit: '10000000' },
        { accountCode: '1111', credit: '10000000' },
      ]),
      entry('2027-12-31', [
        { accountCode: '821', debit: '7500000' },
        { accountCode: '3334', credit: '7500000' },
      ]),
      // Year-end closing entry touching 911 must be excluded from B02-DNSN
      entry('2027-12-31', [
        { accountCode: '5111', debit: '100000000.30' },
        { accountCode: '911', credit: '100000000.30' },
      ]),
      // Unmapped class 6 account (641 is TT99/TT200, not TT133/TT58)
      entry('2027-05-01', [
        { accountCode: '641', debit: '1200000' },
        { accountCode: '1111', credit: '1200000' },
      ]),
    ];

    const res = buildB02Dnsn(currentEntries, priorEntries, {
      legalEntityId: LE,
      from: '2027-01-01',
      to: '2027-12-31',
      priorFrom: '2026-01-01',
      priorTo: '2026-12-31',
      citMethod: 'income',
    });

    expect(res.exempt).toBe(false);
    if (res.exempt) return;
    expect(res.draftPreview).toBe(true);
    const byCode = new Map(res.lines.map((l) => [l.code, l]));
    expect(byCode.get('01')?.amount).toBe('100000000.3');
    expect(byCode.get('01')?.priorAmount).toBe('50000000');
    expect(byCode.get('20')?.amount).toBe('60000000.3');
    expect(byCode.get('20')?.priorAmount).toBe('20000000');
    expect(byCode.get('50')?.amount).toBe('50000000.3');
    expect(byCode.get('60')?.amount).toBe('42500000.3');
    expect(res.unmappedCount).toBe(1);
    expect(res.unmappedAccounts[0]?.accountCode).toBe('641');
  });

  it('strictly exempts cit_method = percentage on both B01-DNSN and B02-DNSN', () => {
    const b01 = buildB01Dnsn([], null, {
      legalEntityId: LE,
      asOf: '2027-12-31',
      citMethod: 'percentage',
    });
    const b02 = buildB02Dnsn([], null, {
      legalEntityId: LE,
      from: '2027-01-01',
      to: '2027-12-31',
      citMethod: 'percentage',
    });

    expect(b01).toEqual({
      draftPreview: true,
      watermark: TT58_DRAFT_WATERMARK,
      exempt: true,
      reason: TT58_CIT_PERCENTAGE_EXEMPT_REASON,
    });
    expect(b02).toEqual({
      draftPreview: true,
      watermark: TT58_DRAFT_WATERMARK,
      exempt: true,
      reason: TT58_CIT_PERCENTAGE_EXEMPT_REASON,
    });
  });

  it('streams a watermarked .xlsx workbook with formula-injection protection and rejects exempt/inactive views', async () => {
    const b01 = buildB01Dnsn(
      [
        entry('2027-01-01', [
          { accountCode: '1111', debit: '50000000' },
          { accountCode: '4111', credit: '50000000' },
        ]),
      ],
      null,
      { legalEntityId: LE, asOf: '2027-12-31', citMethod: 'income' },
    );
    const b02 = buildB02Dnsn(
      [
        entry('2027-06-01', [
          { accountCode: '1111', debit: '12000000' },
          { accountCode: '5111', credit: '12000000' },
        ]),
      ],
      null,
      { legalEntityId: LE, from: '2027-01-01', to: '2027-12-31', citMethod: 'income' },
    );
    if (b01.exempt || b02.exempt) throw new Error('expected non-exempt');

    const hostileName = '=HYPERLINK("https://evil.example","Click")';
    const view: Tt58StatementsView = {
      legalEntityId: LE,
      entityName: hostileName,
      year: 2027,
      fiscalYearEndMonth: 12,
      period: { from: '2027-01-01', to: '2027-12-31' },
      priorPeriod: null,
      draftPreview: true,
      watermark: TT58_DRAFT_WATERMARK,
      active: true,
      exempt: false,
      reason: null,
      profile: {
        id: '00000000-0000-4000-8000-000000000099',
        effectiveFrom: '2027-01-01',
        enabled: true,
        vatMethod: 'deduction',
        citMethod: 'income',
        createdAt: '2027-01-01T00:00:00.000Z',
      },
      group: 1,
      b01: {
        ...b01,
        unmappedCount: 1,
        unmappedAccounts: [
          {
            accountCode: '1211',
            accountName: '=CMD|"/c calc"!A0',
            partyName: '+SUM(A1:A2)',
            amount: '100000',
          },
        ],
      },
      b02: {
        ...b02,
        unmappedAccounts: [],
      },
    };

    const bytes = await buildTt58StatementsWorkbook(view, { name: hostileName, taxCode: '0101234567' });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(bytes) as unknown as ExcelJS.Buffer);

    const s1 = wb.getWorksheet('B01-DNSN');
    const s2 = wb.getWorksheet('B02-DNSN');
    expect(s1).toBeDefined();
    expect(s2).toBeDefined();

    for (const sheet of [s1!, s2!]) {
      // Row 1 carries the prominent Draft/Preview watermark as '@' text.
      const watermarkCell = sheet.getRow(1).getCell(1);
      expect(watermarkCell.value).toBe(TT58_DRAFT_WATERMARK);
      expect(watermarkCell.numFmt).toBe('@');

      // Unit name with leading '=' is stored as plain text with '@' format, never as a formula.
      const unitCell = sheet.getRow(2).getCell(1);
      expect(unitCell.value).toBe(`Đơn vị: ${hostileName}`);
      expect(unitCell.numFmt).toBe('@');
      expect(typeof unitCell.value).toBe('string');
    }

    // Unmapped hostile strings on B01-DNSN are also '@' text, never formulas.
    let foundHostileUnmapped = false;
    s1!.eachRow((row) => {
      const val = row.getCell(1).value;
      if (typeof val === 'string' && val.includes('=CMD|')) {
        foundHostileUnmapped = true;
        expect(row.getCell(1).numFmt).toBe('@');
      }
    });
    expect(foundHostileUnmapped).toBe(true);

    // Exempt view must refuse Excel export
    const exemptView: Tt58StatementsView = {
      ...view,
      exempt: true,
      reason: TT58_CIT_PERCENTAGE_EXEMPT_REASON,
      b01: null,
      b02: null,
    };
    await expect(buildTt58StatementsWorkbook(exemptView)).rejects.toMatchObject({
      code: TT58_CIT_PERCENTAGE_EXEMPT_REASON,
    });

    // Inactive view must refuse Excel export
    const inactiveView: Tt58StatementsView = {
      ...view,
      active: false,
      exempt: false,
      reason: TT58_NOT_ACTIVE_REASON,
      b01: null,
      b02: null,
    };
    await expect(buildTt58StatementsWorkbook(inactiveView)).rejects.toBeInstanceOf(DomainError);
    await expect(buildTt58StatementsWorkbook(inactiveView)).rejects.toMatchObject({
      code: TT58_NOT_ACTIVE_REASON,
    });
  });
});
