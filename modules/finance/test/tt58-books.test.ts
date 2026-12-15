// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Circular 58/2026 simplified books S1-DNSN..S3b-DNSN, streaming Excel export,
// and Year-End TT58 awareness (issue #8907, TT58-3; parent #8461).
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { Tt58BooksView } from '@ludy/kernel-contract';
import {
  buildTt58Book,
  tt58ApplicableBooks,
  tt58BookExcludesClosing,
  type Tt58SourceJournalLine,
} from '../src/domain/tt58-books.ts';
import { TT58_DRAFT_WATERMARK } from '../src/domain/tt58-reports.ts';
import { buildYearEnd, type YearEndReads } from '../src/domain/year-end.ts';
import { buildTt58BookWorkbook } from '../src/tt58-books.ts';

describe('Circular 58/2026 simplified books domain (#8907)', () => {
  it('maps all 4 (vat_method, cit_method) groups to their applicable simplified books', () => {
    const g1 = tt58ApplicableBooks('deduction', 'income');
    expect(g1.map((b) => b.code)).toEqual([
      'S1-DNSN',
      'S2a-DNSN',
      'S2b-DNSN',
      'S2c-DNSN',
      'S2d-DNSN',
      'S3a-DNSN',
      'S3b-DNSN',
    ]);
    expect(g1.find((b) => b.code === 'S2c-DNSN')?.accountPrefixes).toEqual(['333', '133']);

    const g2 = tt58ApplicableBooks('percentage', 'income');
    expect(g2.map((b) => b.code)).toEqual([
      'S1-DNSN',
      'S2a-DNSN',
      'S2b-DNSN',
      'S2c-DNSN',
      'S2d-DNSN',
      'S3a-DNSN',
      'S3b-DNSN',
    ]);
    expect(g2.find((b) => b.code === 'S2c-DNSN')?.accountPrefixes).toEqual(['333']);

    const g3 = tt58ApplicableBooks('deduction', 'percentage');
    expect(g3.map((b) => b.code)).toEqual(['S1-DNSN', 'S2c-DNSN', 'S2d-DNSN', 'S3a-DNSN', 'S3b-DNSN']);
    expect(g3.find((b) => b.code === 'S2c-DNSN')?.accountPrefixes).toEqual(['333', '133']);

    const g4 = tt58ApplicableBooks('percentage', 'percentage');
    expect(g4.map((b) => b.code)).toEqual(['S1-DNSN', 'S2c-DNSN', 'S2d-DNSN']);
    expect(g4.find((b) => b.code === 'S2c-DNSN')?.accountPrefixes).toEqual(['333']);
  });

  it('projects journal lines with decimal.js precision and excludes closing entries on S1/S2b', () => {
    expect(tt58BookExcludesClosing('S1-DNSN')).toBe(true);
    expect(tt58BookExcludesClosing('S2b-DNSN')).toBe(true);
    expect(tt58BookExcludesClosing('S3a-DNSN')).toBe(false);

    const lines: Tt58SourceJournalLine[] = [
      {
        entryId: '00000000-0000-4000-8000-000000000002',
        entryDate: '2027-03-15',
        reference: 'HD-002',
        description: 'Service revenue 2',
        accountCode: '5113',
        debit: '0',
        credit: '0.2',
        reversal: false,
      },
      {
        entryId: '00000000-0000-4000-8000-000000000001',
        entryDate: '2027-02-10',
        reference: 'HD-001',
        description: 'Product revenue 1',
        accountCode: '5111',
        debit: '0',
        credit: '0.1',
        reversal: false,
      },
      {
        entryId: '00000000-0000-4000-8000-000000000003',
        entryDate: '2027-12-31',
        reference: 'KC-2027',
        description: 'Year-end closing to 911',
        accountCode: '5111',
        debit: '0.3',
        credit: '0',
        reversal: false,
        isClosing: true,
      },
      {
        entryId: '00000000-0000-4000-8000-000000000004',
        entryDate: '2027-04-01',
        reference: 'PC-001',
        description: 'Cash payment',
        accountCode: '1111',
        debit: '1000000',
        credit: '0',
        reversal: false,
      },
    ];

    const s1Meta = tt58ApplicableBooks('deduction', 'income').find((b) => b.code === 'S1-DNSN')!;
    const s1 = buildTt58Book(s1Meta, lines);
    expect(s1.rows).toHaveLength(2);
    expect(s1.rows[0]?.entryDate).toBe('2027-02-10');
    expect(s1.rows[1]?.entryDate).toBe('2027-03-15');
    expect(s1.totals.totalDebit).toBe('0');
    expect(s1.totals.totalCredit).toBe('0.3');
    expect(s1.totals.netTotal).toBe('0.3');
  });

  it('streams a Draft-watermarked .xlsx workbook with formula-injection protection', async () => {
    const s1Meta = tt58ApplicableBooks('percentage', 'percentage').find((b) => b.code === 'S1-DNSN')!;
    const selectedBook = buildTt58Book(s1Meta, [
      {
        entryId: '00000000-0000-4000-8000-000000000010',
        entryDate: '2027-05-01',
        reference: '=CMD|calc',
        description: '@SUM(A1:A2) sales revenue',
        accountCode: '5111',
        debit: '0',
        credit: '25000000',
        reversal: false,
      },
    ]);

    const view: Tt58BooksView = {
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      entityName: 'Cong ty Sieu Nho',
      year: 2027,
      fiscalYearEndMonth: 12,
      period: { period: '2027', from: '2027-01-01', to: '2027-12-31' },
      draftPreview: true,
      watermark: TT58_DRAFT_WATERMARK,
      active: true,
      reason: null,
      profile: {
        id: '00000000-0000-4000-8000-000000000002',
        effectiveFrom: '2027-01-01',
        enabled: true,
        vatMethod: 'percentage',
        citMethod: 'percentage',
        createdAt: '2027-01-01T00:00:00.000Z',
      },
      group: 4,
      applicableBooks: tt58ApplicableBooks('percentage', 'percentage'),
      selectedBook,
    };

    const bytes = await buildTt58BookWorkbook(view, { name: 'Cong ty Sieu Nho', taxCode: '0109999999' });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes.buffer as ArrayBuffer);

    const sheet = wb.getWorksheet('S1-DNSN');
    expect(sheet).toBeDefined();

    const textCells: Array<{ value: string; numFmt?: string | undefined }> = [];
    sheet!.eachRow((row) => {
      row.eachCell((cell) => {
        if (typeof cell.value === 'string') {
          textCells.push({ value: cell.value, numFmt: cell.numFmt });
        }
      });
    });

    expect(textCells.some((c) => c.value.includes(TT58_DRAFT_WATERMARK))).toBe(true);
    const refCell = textCells.find((c) => c.value.includes('CMD|calc'));
    expect(refCell?.numFmt).toBe('@');
    const descCell = textCells.find((c) => c.value.includes('SUM(A1:A2)'));
    expect(descCell?.numFmt).toBe('@');
  });

  it('marks BCTC as na for TT58 cit_method = percentage and keeps 90-day B01/B02-DNSN for cit_method = income in buildYearEnd', () => {
    const baseReads: YearEndReads = {
      household: false,
      balances: 0,
      assetMonthsOpen: null,
      stockKept: false,
      stockCounted: false,
      closed: true,
      resultCarried: true,
      hasResultToCarry: false,
      lockedThrough: '2027-12-31',
      tax: {
        obligations: ['financial_statements', 'cit_finalization'],
        fiscalYearEndMonth: 12,
        marked: new Set(),
      },
      householdReturn: { required: false, prepared: false },
      einvoice: { connected: false, nextYearSeries: false },
    };

    const standard = buildYearEnd('00000000-0000-4000-8000-000000000001', 2027, '2028-01-15', baseReads);
    expect(standard.tt58).toBeUndefined();
    expect(standard.items.find((i) => i.key === 'statements')?.state).toBe('open');

    const tt58Pct = buildYearEnd('00000000-0000-4000-8000-000000000001', 2027, '2028-01-15', {
      ...baseReads,
      tt58: { group: 4, vatMethod: 'percentage', citMethod: 'percentage' },
    });
    expect(tt58Pct.items.find((i) => i.key === 'statements')?.state).toBe('na');
    expect(tt58Pct.tt58).toEqual({
      group: 4,
      vatMethod: 'percentage',
      citMethod: 'percentage',
      statementsExempt: true,
      statementsForms: [],
      statementsDueDays: null,
      draftPreview: true,
    });

    const tt58Income = buildYearEnd('00000000-0000-4000-8000-000000000001', 2027, '2028-01-15', {
      ...baseReads,
      tt58: { group: 1, vatMethod: 'deduction', citMethod: 'income' },
    });
    const stmt = tt58Income.items.find((i) => i.key === 'statements');
    expect(stmt?.state).toBe('open');
    expect(stmt?.due).toMatch(/^2028-03-3/);
    expect(tt58Income.tt58).toEqual({
      group: 1,
      vatMethod: 'deduction',
      citMethod: 'income',
      statementsExempt: false,
      statementsForms: ['B01-DNSN', 'B02-DNSN'],
      statementsDueDays: 90,
      draftPreview: true,
    });

    // Respects tax_profile obligations when financial_statements is not registered
    const tt58IncomeUnregistered = buildYearEnd('00000000-0000-4000-8000-000000000001', 2027, '2028-01-15', {
      ...baseReads,
      tax: { obligations: [], fiscalYearEndMonth: 12, marked: new Set() },
      tt58: { group: 1, vatMethod: 'deduction', citMethod: 'income' },
    });
    expect(tt58IncomeUnregistered.items.find((i) => i.key === 'statements')?.state).toBe('na');
    expect(tt58IncomeUnregistered.tt58?.statementsForms).toEqual(['B01-DNSN', 'B02-DNSN']);
  });
});
