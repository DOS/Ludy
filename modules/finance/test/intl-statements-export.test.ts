// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for International Financial Statements Excel (.xlsx) and printable PDF/HTML exports
// (US GAAP USD, UK GAAP GBP, IFRS for SMEs KWD 3-decimal & JPY 0-decimal, formula-injection escaping,
// and Vietnam TT133/TT99 non-regression; Refs #11830, #11253).
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { InternationalAccountingRegime, InternationalStatementsPayload } from '@ludy/kernel-contract';
import {
  buildInternationalStatementsPrintHtml,
  buildStatementsWorkbook,
  currencyMoneyCell,
  formatCurrencyDecimal,
  INTL_SIGNATURE_ROLES,
  intlDraftNotice,
  ledgerPeriod,
  sanitizeSpreadsheetText,
  type BookExportUnit,
  type FinancialStatements,
} from '../src/index.ts';
import {
  buildInternationalBalanceSheet,
  buildInternationalCashFlowDirect,
  buildInternationalIncomeStatement,
  type IntlAccountBalance,
} from '../src/domain/intl-reports.ts';
import { DRAFT_NOTICE } from '../src/statements-export.ts';
import { expectExcelSheetNames } from './sheet-names.ts';

const NO_COMPARISON: FinancialStatements['comparison'] = { startOfYear: null, lastYear: null, previous: null };

function makeIntlStatements(
  regime: InternationalAccountingRegime,
  currency: string,
  options: {
    unmapped?: InternationalStatementsPayload['balanceSheet']['unmapped'];
    unit?: BookExportUnit;
    comparison?: FinancialStatements['comparison'];
    mixedCharts?: boolean;
    bigAmount?: string;
  } = {},
): FinancialStatements {
  const cashAmount = options.bigAmount ?? (currency === 'KWD' ? '1250.5' : currency === 'JPY' ? '500000' : '15000.25');
  const revAmount = currency === 'KWD' ? '250.125' : currency === 'JPY' ? '200000' : '4000.5';
  const bsBalances: IntlAccountBalance[] = [
    { accountCode: '1010', debit: cashAmount, credit: '0' },
    { accountCode: '3000', debit: '0', credit: cashAmount },
  ];
  const isBalances: IntlAccountBalance[] = [
    { accountCode: '4000', debit: '0', credit: revAmount },
  ];
  const bs = buildInternationalBalanceSheet(regime, bsBalances, { currency });
  const is = buildInternationalIncomeStatement(regime, isBalances, { currency });
  const cf = buildInternationalCashFlowDirect(
    regime,
    '0',
    [
      {
        entryId: 'e1',
        reversal: false,
        lines: [
          { accountCode: '1010', debit: revAmount, credit: '0' },
          { accountCode: '4000', debit: '0', credit: revAmount },
        ],
      },
    ],
    { currency, actualClosingCash: revAmount },
  );

  const international: InternationalStatementsPayload = {
    regime,
    currency,
    balanceSheet: {
      ...bs,
      unmapped: options.unmapped ?? [],
    },
    incomeStatement: {
      ...is,
      unmapped: [],
    },
    cashFlow: cf,
  };

  return {
    period: ledgerPeriod('2026-Q1'),
    regime,
    currency,
    ...(options.unit ? { unit: options.unit } : {}),
    ...(options.mixedCharts !== undefined ? { mixedCharts: options.mixedCharts } : {}),
    comparison: options.comparison ?? NO_COMPARISON,
    b01: { asOf: '2026-03-31', lines: [], unmapped: [], balanced: bs.balanced },
    b02: { from: '2026-01-01', to: '2026-03-31', lines: [], unmapped: [] },
    international,
  };
}

async function readWorkbook(
  s: FinancialStatements,
  orgName = 'Acme Global LLC',
  unit?: BookExportUnit,
): Promise<ExcelJS.Workbook> {
  const bytes = await buildStatementsWorkbook(s, orgName, 'Ludy', unit);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  return workbook;
}

const rowsOf = (sheet: ExcelJS.Worksheet | undefined) =>
  (sheet?.getRows(1, sheet.rowCount) ?? []).map((row) => (row.values as unknown[]).slice(1));

describe('International Financial Statements Export (#11830)', () => {
  it('exports US GAAP (USD, 2 decimals) with dedicated Balance Sheet, Income Statement, and Cash Flow Statement sheets', async () => {
    const stmt = makeIntlStatements('us_gaap', 'USD', {
      unit: { name: 'Acme US Inc.', taxCode: 'EIN-12-3456789', address: '100 Main St, Austin, TX' },
      comparison: {
        startOfYear: { asOf: '2025-12-31', amounts: { cash_and_equivalents: '10000', total_assets: '10000' }, balanced: true, unmapped: 0 },
        lastYear: { period: '2025-Q1', from: '2025-01-01', to: '2025-03-31', amounts: { revenue: '3000' }, unmapped: 0 },
        previous: null,
      },
    });
    const wb = await readWorkbook(stmt, 'acme-us');
    expect(wb.worksheets.map((s) => s.name)).toEqual(['Balance Sheet', 'Income Statement', 'Cash Flow Statement']);
    expectExcelSheetNames(wb);
    expect(wb.title).toContain('US GAAP');

    const bs = wb.getWorksheet('Balance Sheet')!;
    const bsRows = rowsOf(bs);
    expect(bsRows[0]).toEqual([intlDraftNotice('us_gaap', 'USD')]);
    expect(bsRows.map((r) => r[0])).toContain('Entity: Acme US Inc.');
    expect(bsRows.map((r) => r[0])).toContain('Tax ID: EIN-12-3456789');
    expect(bsRows.map((r) => r[0])).toContain('Accounting Standard: US GAAP');
    expect(bsRows.map((r) => r[0])).toContain('Currency: USD');
    // Must never contain Vietnam TT133 templates.
    const allBsText = bsRows.flat().map(String).join(' ');
    expect(allBsText).not.toContain('B01-DNN');
    expect(allBsText).not.toContain('Thông tư 133');
    expect(allBsText).toContain("Stockholders' Equity");

    // Verify 2-decimal USD numFmt on numeric cells.
    const cashRowIdx = bsRows.findIndex((r) => String(r[0]).trim() === 'Cash and Cash Equivalents');
    expect(cashRowIdx).toBeGreaterThan(-1);
    const cashCell = bs.getRow(cashRowIdx + 1).getCell(3);
    expect(cashCell.value).toBe(15000.25);
    expect(cashCell.numFmt).toBe('#,##0.00');

    // Verify international signature roles.
    const sigRow = bsRows.at(-2) ?? [];
    expect(sigRow).toContain(INTL_SIGNATURE_ROLES[0]);
    expect(sigRow).toContain(INTL_SIGNATURE_ROLES[1]);
    expect(sigRow).toContain(INTL_SIGNATURE_ROLES[2]);

    const isRows = rowsOf(wb.getWorksheet('Income Statement'));
    expect(isRows.map((r) => r[0])).toContain('Income Statement');
    expect(isRows.map((r) => r[0])).toContain('Operating Revenue');
    expect(isRows.map((r) => r[0])).toContain('Net Income');
  });

  it('exports UK GAAP (GBP, 2 decimals) with Profit and Loss and UK statutory terminology', async () => {
    const stmt = makeIntlStatements('uk_gaap', 'GBP');
    const wb = await readWorkbook(stmt, 'Thames Trading Ltd');
    expect(wb.worksheets.map((s) => s.name)).toEqual(['Balance Sheet', 'Profit and Loss', 'Cash Flow Statement']);
    expectExcelSheetNames(wb);

    const bsRows = rowsOf(wb.getWorksheet('Balance Sheet'));
    const bsText = bsRows.flat().map(String).join(' ');
    expect(bsText).toContain('UK GAAP (FRS 102 / FRS 105)');
    expect(bsText).toContain('Creditors: Amounts Falling Due Within One Year');
    expect(bsText).toContain('Capital and Reserves');
    expect(bsText).not.toContain('B01-DNN');

    const plSheet = wb.getWorksheet('Profit and Loss')!;
    const plRows = rowsOf(plSheet);
    expect(plRows.map((r) => r[0])).toContain('Profit and Loss Account');
    const turnoverIdx = plRows.findIndex((r) => String(r[0]) === 'Turnover');
    expect(turnoverIdx).toBeGreaterThan(-1);
    const turnoverCell = plSheet.getRow(turnoverIdx + 1).getCell(3);
    expect(turnoverCell.value).toBe(4000.5);
    expect(turnoverCell.numFmt).toBe('#,##0.00');
  });

  it('exports IFRS for SMEs (KWD 3-decimal and JPY 0-decimal) with exact book-currency decimal precision', async () => {
    const kwdStmt = makeIntlStatements('ifrs_sme', 'KWD');
    const kwdWb = await readWorkbook(kwdStmt, 'Gulf Ventures WLL');
    expect(kwdWb.worksheets.map((s) => s.name)).toEqual([
      'Statement of Financial Position',
      'Comprehensive Income',
      'Cash Flow Statement',
    ]);
    expectExcelSheetNames(kwdWb);

    const sfp = kwdWb.getWorksheet('Statement of Financial Position')!;
    const sfpRows = rowsOf(sfp);
    expect(sfpRows.map((r) => r[0])).toContain('Accounting Standard: IFRS for SMEs');
    expect(sfpRows.map((r) => r[0])).toContain('Currency: KWD');
    const cashIdx = sfpRows.findIndex((r) => String(r[0]).trim() === 'Cash and Cash Equivalents');
    expect(cashIdx).toBeGreaterThan(-1);
    const cashCell = sfp.getRow(cashIdx + 1).getCell(3);
    expect(cashCell.value).toBe(1250.5);
    expect(cashCell.numFmt).toBe('#,##0.000');

    const ciSheet = kwdWb.getWorksheet('Comprehensive Income')!;
    const ciRows = rowsOf(ciSheet);
    const revIdx = ciRows.findIndex((r) => String(r[0]) === 'Revenue');
    expect(revIdx).toBeGreaterThan(-1);
    expect(ciSheet.getRow(revIdx + 1).getCell(3).value).toBe(250.125);
    expect(ciSheet.getRow(revIdx + 1).getCell(3).numFmt).toBe('#,##0.000');

    // JPY 0-decimal precision
    const jpyStmt = makeIntlStatements('ifrs_sme', 'JPY');
    const jpyWb = await readWorkbook(jpyStmt, 'Tokyo K.K.');
    const jpySfp = jpyWb.getWorksheet('Statement of Financial Position')!;
    const jpyRows = rowsOf(jpySfp);
    const jpyCashIdx = jpyRows.findIndex((r) => String(r[0]).trim() === 'Cash and Cash Equivalents');
    expect(jpySfp.getRow(jpyCashIdx + 1).getCell(3).value).toBe(500000);
    expect(jpySfp.getRow(jpyCashIdx + 1).getCell(3).numFmt).toBe('#,##0');

    // Large >15 significant digit amount stays exact as text without float rounding.
    const huge = currencyMoneyCell('12345678901234567.125', 'KWD');
    expect(huge).toEqual({ kind: 'text', value: '12345678901234567.125' });
    expect(formatCurrencyDecimal('1250.5', 'KWD')).toBe('1,250.500');
    expect(formatCurrencyDecimal('0', 'KWD')).toBe('0.000');
    expect(formatCurrencyDecimal('15000.5', 'USD')).toBe('15,000.50');
    expect(formatCurrencyDecimal('500000', 'JPY')).toBe('500,000');
  });

  it('neutralizes Excel formula injection (=, +, -, @, \\t, \\r) on org/entity/account text cells', async () => {
    for (const prefix of ['=', '+', '-', '@', '\t', '\r']) {
      expect(sanitizeSpreadsheetText(`${prefix}HYPERLINK("http://evil.example")`)).toBe(
        `'${prefix}HYPERLINK("http://evil.example")`,
      );
    }
    expect(sanitizeSpreadsheetText('Normal Entity Name')).toBe('Normal Entity Name');

    const stmt = makeIntlStatements('us_gaap', 'USD', {
      unit: {
        name: '=CMD|\' /C calc\'!A0',
        taxCode: '+123456789',
        address: '-100 Evil Blvd',
      },
      unmapped: [
        { accountCode: '@9999', accountName: '=SUM(A1:A9)', partyName: '\tBad Party', amount: '42.5' },
        { accountCode: '9998', accountName: '\rCarriage Account', partyName: null, amount: '-10' },
      ],
    });
    const wb = await readWorkbook(stmt, '=EVIL()');
    const bs = wb.getWorksheet('Balance Sheet')!;
    const bsRows = rowsOf(bs);

    expect(bsRows.map((r) => r[0])).toContain("Entity: '=CMD|' /C calc'!A0");
    expect(bsRows.map((r) => r[0])).toContain("Tax ID: '+123456789");
    expect(bsRows.map((r) => r[0])).toContain("Address: '-100 Evil Blvd");

    const badRow1 = bsRows.find((r) => r[1] === "'@9999");
    expect(badRow1?.[0]).toBe("'=SUM(A1:A9), \tBad Party");
    const badRow2 = bsRows.find((r) => r[1] === '9998');
    expect(badRow2?.[0]).toBe("'\rCarriage Account");

    // Verify no text cell in the workbook starts with a raw formula trigger.
    for (const sheet of wb.worksheets) {
      sheet.eachRow((row) => {
        row.eachCell((cell) => {
          if (typeof cell.value === 'string') {
            expect(/^[=+\-@\t\r\n]/.test(cell.value), `unsafe cell: ${cell.value}`).toBe(false);
            expect(cell.numFmt).toBe('@');
          }
        });
      });
    }
  });

  it('builds audit-ready printable PDF/HTML for US GAAP, UK GAAP, and IFRS for SMEs (KWD 3-decimal) with HTML escaping', () => {
    const kwdStmt = makeIntlStatements('ifrs_sme', 'KWD', {
      unmapped: [{ accountCode: '9999', accountName: '<b>Suspicious</b>', partyName: null, amount: '12.3' }],
    });
    const htmlEn = buildInternationalStatementsPrintHtml(
      kwdStmt.international!,
      { period: '2026-Q1', from: '2026-01-01', to: '2026-03-31' },
      '<script>alert(1)</script> Corp',
      { locale: 'en' },
    );
    expect(htmlEn).toContain('<!DOCTYPE html>');
    expect(htmlEn).toContain('@media print');
    expect(htmlEn).toContain('IFRS for SMEs');
    expect(htmlEn).toContain('Statement of Financial Position');
    expect(htmlEn).toContain('Statement of Comprehensive Income');
    expect(htmlEn).toContain('Statement of Cash Flows (Direct Method)');
    expect(htmlEn).toContain('1,250.500');
    expect(htmlEn).toContain('250.125');
    expect(htmlEn).toContain('12.300 KWD');
    expect(htmlEn).toContain('&lt;script&gt;alert(1)&lt;/script&gt; Corp');
    expect(htmlEn).toContain('&lt;b&gt;Suspicious&lt;/b&gt;');
    expect(htmlEn).not.toContain('<script>');
    expect(htmlEn).not.toContain('B01-DNN');

    const htmlVi = buildInternationalStatementsPrintHtml(
      kwdStmt.international!,
      { period: '2026-Q1', from: '2026-01-01', to: '2026-03-31' },
      'Công ty Quốc tế',
      { locale: 'vi' },
    );
    expect(htmlVi).toContain('lang="vi"');
    expect(htmlVi).toContain('Báo cáo tình hình tài chính (IFRS for SMEs)');
    expect(htmlVi).toContain('Người lập biểu');
    expect(htmlVi).toContain('1,250.500');
  });

  it('keeps Vietnam TT133 and TT99 Excel exports 100% unchanged (non-regression)', async () => {
    const tt133: FinancialStatements = {
      period: ledgerPeriod('2026-09'),
      regime: 'tt133',
      currency: 'VND',
      comparison: NO_COMPARISON,
      b01: {
        asOf: '2026-09-30',
        lines: [
          { code: '200', label: 'TỔNG CỘNG TÀI SẢN', amount: '1000000', total: true },
          { code: '500', label: 'TỔNG CỘNG NGUỒN VỐN', amount: '1000000', total: true },
        ],
        unmapped: [],
        balanced: true,
      },
      b02: {
        from: '2026-09-01',
        to: '2026-09-30',
        lines: [{ code: '60', label: 'Lợi nhuận sau thuế', amount: '250000', total: true }],
        unmapped: [],
      },
    };
    const wb133 = await readWorkbook(tt133, 'cong-ty-vn');
    expect(wb133.worksheets.map((s) => s.name)).toEqual(['B01-DNN', 'B02-DNN']);
    expect(rowsOf(wb133.getWorksheet('B01-DNN'))[0]).toEqual([DRAFT_NOTICE]);

    const wb99 = await readWorkbook({ ...tt133, regime: 'tt99' }, 'cong-ty-vn');
    expect(wb99.worksheets.map((s) => s.name)).toEqual(['B01-DN', 'B02-DN']);
  });
});
