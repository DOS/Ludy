// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for Stage 39B Slice 2 (#10651):
// Formula-safe ExcelJS staff expense register workbook (`buildStaffExpenseRegisterWorkbook`
// + `inspectStaffExpenseRegisterWorkbook`), zero formula cells, zero salary/payroll columns.
import { describe, expect, it } from 'vitest';
import {
  buildStaffExpenseRegisterWorkbook,
  inspectStaffExpenseRegisterWorkbook,
  neutralizeStaffExpenseCellText,
} from '../src/staff-expenses-xlsx.ts';

describe('HR Stage 39B Slice 2 staff expense register XLSX export (#10651)', () => {
  it('neutralizes leading formula triggers, whitespace/control prefixes, and em/en dashes', () => {
    expect(neutralizeStaffExpenseCellText('=HYPERLINK("http://evil.example","click")')).toBe(
      '\'=HYPERLINK("http://evil.example","click")',
    );
    expect(neutralizeStaffExpenseCellText('+cmd|\' /C calc\'!A0')).toBe(
      '\'+cmd|\' /C calc\'!A0',
    );
    expect(neutralizeStaffExpenseCellText('-SUM(A1:A5)')).toBe('\'-SUM(A1:A5)');
    expect(neutralizeStaffExpenseCellText('@SUM(1,2)')).toBe('\'@SUM(1,2)');
    expect(neutralizeStaffExpenseCellText('\t=1+1')).toBe('\'\t=1+1');
    expect(neutralizeStaffExpenseCellText('   +2+2')).toBe('\'   +2+2');
    expect(neutralizeStaffExpenseCellText('\r\n@evil')).toBe('\'\r\n@evil');
    expect(neutralizeStaffExpenseCellText('Grab \u2014 Q1 \u2013 Delivery')).toBe(
      'Grab - Q1 - Delivery',
    );
    expect(neutralizeStaffExpenseCellText('Normal Vendor Ltd')).toBe('Normal Vendor Ltd');
  });

  it('builds a 3-sheet formula-free XLSX workbook with neutralized cells and zero salary columns', async () => {
    const bytes = await buildStaffExpenseRegisterWorkbook({
      legalEntityName: '=COMPANY_EVIL()',
      month: '2026-10',
      lang: 'vi',
      summary: {
        claimCount: 2,
        submittedCount: 0,
        approvedCount: 2,
        approvedUnsettledCount: 0,
        settledPayrollCount: 1,
        settledVoucherCount: 1,
        totalSubmittedVnd: '800000',
        totalApprovedVnd: '800000',
        duplicateCount: 1,
        missingVatCount: 1,
        softCapAlertCount: 1,
      },
      rows: [
        {
          expenseOn: '2026-10-05',
          employeeName: '+Nguyen Van A',
          departmentName: 'Kho van',
          branchName: '-Chi nhanh Q1',
          category: 'delivery_courier',
          vendorName: '=HYPERLINK("https://evil.test","Grab")',
          invoiceNumber: '  =INV001',
          hasVatInvoice: true,
          amountVnd: '350000',
          status: 'approved',
          settlementMode: 'payroll_reimbursement',
          settlementMonth: '2026-10',
          settledAt: '2026-10-06T09:00:00.000Z',
          duplicateWarning: true,
          missingVatInvoiceWarning: false,
          description: '@SUM(A1:A9) giao hang gap',
        },
        {
          expenseOn: '2026-10-08',
          employeeName: 'Tran Thi B',
          departmentName: 'Hanh chinh',
          branchName: 'Chi nhanh Q7',
          category: 'stationery_supplies',
          vendorName: 'Thien Long',
          invoiceNumber: '',
          hasVatInvoice: false,
          amountVnd: '450000',
          status: 'approved',
          settlementMode: 'finance_voucher',
          settlementMonth: null,
          settledAt: '2026-10-09T10:00:00.000Z',
          duplicateWarning: false,
          missingVatInvoiceWarning: true,
          description: 'Giay in va but viet',
        },
      ],
      subtotals: [
        {
          branchName: '-Chi nhanh Q1',
          category: 'delivery_courier',
          claimCount: 1,
          submittedVnd: '350000',
          approvedVnd: '350000',
          monthlySoftCapVnd: '400000',
          utilizationPct: '87.5',
          exceeded: false,
          alert: true,
        },
        {
          branchName: 'Chi nhanh Q7',
          category: 'stationery_supplies',
          claimCount: 1,
          submittedVnd: '450000',
          approvedVnd: '450000',
          monthlySoftCapVnd: '2000000',
          utilizationPct: '22.5',
          exceeded: false,
          alert: false,
        },
      ],
    });

    const inspection = await inspectStaffExpenseRegisterWorkbook(bytes);
    expect(inspection.sheetNames).toHaveLength(3);
    expect(inspection.formulaCells).toBe(0);
    // Every dangerous string cell must be prefixed with leading apostrophe, never raw `=`, `+`, `-`, `@`.
    for (const val of inspection.stringValues) {
      expect(val).not.toMatch(/^(?:[\s\p{C}]*[=+\-@]|[\t\r\n])/u);
    }
    expect(inspection.stringValues).toContain('\'=HYPERLINK("https://evil.test","Grab")');
    expect(inspection.stringValues).toContain('\'@SUM(A1:A9) giao hang gap');
    expect(inspection.stringValues).toContain('\'+Nguyen Van A');
    expect(inspection.stringValues).toContain('\'-Chi nhanh Q1');

    // Ensure zero salary/payroll compensation headers appear anywhere in the workbook.
    const lowered = inspection.stringValues.map((s) => s.toLowerCase());
    for (const forbidden of ['base salary', 'luong co ban', 'bhxh', 'tncn', 'gross', 'net pay']) {
      expect(lowered.some((h) => h.includes(forbidden))).toBe(false);
    }
  });
});
