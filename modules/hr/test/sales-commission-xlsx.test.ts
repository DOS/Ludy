// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for Stage 39C Slice 2 (#10856):
// Formula-safe ExcelJS sales commission workbook (`buildSalesCommissionWorkbook`
// + `inspectSalesCommissionWorkbook`), zero formula cells, zero base-salary/BHXH/PIT columns.
import { describe, expect, it } from 'vitest';
import {
  buildSalesCommissionWorkbook,
  inspectSalesCommissionWorkbook,
  neutralizeCommissionCellText,
} from '../src/sales-commission-xlsx.ts';

describe('HR Stage 39C Slice 2 sales commission XLSX export (#10856)', () => {
  it('neutralizes leading formula triggers, whitespace/control prefixes, and em/en dashes', () => {
    expect(neutralizeCommissionCellText('=HYPERLINK("http://evil.example","click")')).toBe(
      '\'=HYPERLINK("http://evil.example","click")',
    );
    expect(neutralizeCommissionCellText('+cmd|\' /C calc\'!A0')).toBe(
      '\'+cmd|\' /C calc\'!A0',
    );
    expect(neutralizeCommissionCellText('-SUM(A1:A5)')).toBe('\'-SUM(A1:A5)');
    expect(neutralizeCommissionCellText('@SUM(1,2)')).toBe('\'@SUM(1,2)');
    expect(neutralizeCommissionCellText('\t=1+1')).toBe('\'\t=1+1');
    expect(neutralizeCommissionCellText('   +2+2')).toBe('\'   +2+2');
    expect(neutralizeCommissionCellText('\r\n@evil')).toBe('\'\r\n@evil');
    expect(neutralizeCommissionCellText('Plan Q4 \u2014 Sales \u2013 VN')).toBe(
      'Plan Q4 - Sales - VN',
    );
    expect(neutralizeCommissionCellText('SO-2026-0001')).toBe('SO-2026-0001');
  });

  it('builds a 2-sheet formula-free XLSX workbook with neutralized cells and zero salary/BHXH columns', async () => {
    const bytes = await buildSalesCommissionWorkbook({
      legalEntityName: '=COMPANY_EVIL()',
      periodMonth: '2026-10',
      lang: 'vi',
      summary: {
        lineCount: 2,
        employeeCount: 1,
        grossCommissionVnd: '5000000',
        totalClawbackVnd: '7000000',
        payableCommissionVnd: '0',
        carryoverClawbackVnd: '2000000',
      },
      rows: [
        {
          periodMonth: '2026-10',
          employeeName: '+Nguyen Van Sales',
          departmentName: '-Kinh doanh B2B',
          planName: '=HYPERLINK("https://evil.test","Tiered Plan")',
          lineKind: 'commission',
          sourceKind: 'crm_sales_order',
          sourceOrderNumber: '  =SO-2026-001',
          orderDate: '2026-10-05',
          settlementState: 'paid',
          splitPct: '100',
          eligibleRevenueVnd: '100000000',
          quotaTargetVnd: '80000000',
          quotaAttainmentPct: '125.00',
          effectiveRatePct: '5.00',
          commissionAmountVnd: '5000000',
          status: 'approved',
          syncedAt: '2026-10-28T09:00:00.000Z',
          note: '@SUM(A1:A9) chot don Q4',
        },
        {
          periodMonth: '2026-10',
          employeeName: '+Nguyen Van Sales',
          departmentName: '-Kinh doanh B2B',
          planName: '=HYPERLINK("https://evil.test","Tiered Plan")',
          lineKind: 'clawback',
          sourceKind: 'crm_sales_order',
          sourceOrderNumber: 'SO-2026-000',
          orderDate: '2026-09-20',
          settlementState: 'cancelled',
          splitPct: '100',
          eligibleRevenueVnd: '140000000',
          quotaTargetVnd: null,
          quotaAttainmentPct: null,
          effectiveRatePct: '5.00',
          commissionAmountVnd: '-7000000',
          status: 'approved',
          syncedAt: '2026-10-28T09:00:00.000Z',
          note: '\t=1+1 hoan tru don huy',
        },
      ],
      employeeSummaries: [
        {
          periodMonth: '2026-10',
          employeeName: '+Nguyen Van Sales',
          departmentName: '-Kinh doanh B2B',
          grossCommissionVnd: '5000000',
          totalClawbackVnd: '7000000',
          rawNetVnd: '-2000000',
          payableCommissionVnd: '0',
          carryoverClawbackVnd: '2000000',
          art102FloorApplied: true,
        },
      ],
    });

    const inspection = await inspectSalesCommissionWorkbook(bytes);
    expect(inspection.sheetNames).toHaveLength(2);
    expect(inspection.formulaCells).toBe(0);
    for (const val of inspection.stringValues) {
      expect(val).not.toMatch(/^(?:[\s\p{C}]*[=+\-@]|[\t\r\n])/u);
    }
    expect(inspection.stringValues).toContain('\'=HYPERLINK("https://evil.test","Tiered Plan")');
    expect(inspection.stringValues).toContain('\'@SUM(A1:A9) chot don Q4');
    expect(inspection.stringValues).toContain('\'+Nguyen Van Sales');
    expect(inspection.stringValues).toContain('\'-Kinh doanh B2B');
    expect(inspection.stringValues).toContain('\'  =SO-2026-001');
    expect(inspection.stringValues).toContain('\'\t=1+1 hoan tru don huy');

    const lowered = inspection.stringValues.map((s) => s.toLowerCase());
    for (const forbidden of ['base salary', 'luong co ban', 'bhxh', 'tncn', 'net pay']) {
      expect(lowered.some((h) => h.includes(forbidden))).toBe(false);
    }
  });
});
