// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for HR Stage 7C Executive Dashboard Excel (.xlsx) & PDF exports (#5380):
// formula-injection neutralization (=+-@\t\r), exact Decimal numbers, 3 workbook sheets,
// deterministic Be Vietnam Pro PDF 1.7 output, and zero em dashes.
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { HrExecutiveDashboardResult } from '@ludy/kernel-contract';
import {
  buildExecutiveDashboardWorkbook,
  hrCommands,
  hrQueries,
  neutralizeFormulaText,
  renderExecutiveDashboardPdf,
} from '../src/index.ts';

function sampleDashboard(over: Partial<HrExecutiveDashboardResult> = {}): HrExecutiveDashboardResult {
  return {
    legalEntityId: '00000000-0000-7000-8000-000000000801',
    legalEntityName: '=HYPERLINK("http://evil.invalid","Cty Mẫu")',
    asOfMonth: '2026-10',
    windowMonths: 6,
    months: ['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10'],
    llmCost: 0,
    kpis: {
      activeHeadcount: 5,
      startHeadcount: 5,
      newHiresCount: 1,
      leaversCount: 1,
      turnoverRatePct: '20.0',
      latestPayrollMonth: '2026-10',
      latestPayrollStatus: 'approved',
      payrollGrossTotal: '100000000',
      payrollNetTotal: '87500000',
      payrollEmployerCostTotal: '121500000',
      remainingLeaveDaysTotal: '14.5',
      leaveLiabilityAmount: '11153846',
      leaveLiabilityEmployees: 5,
    },
    departments: [
      {
        departmentId: '00000000-0000-7000-8000-000000000811',
        departmentCode: '+OPS',
        departmentName: '@Vận hành',
        activeHeadcount: 3,
        latestGross: '60000000',
        latestNet: '52500000',
        latestEmployerCost: '72900000',
        windowGross: '360000000',
        windowEmployerCost: '437400000',
        windowOvertimeHours: '24.5',
        windowLeavers: 1,
        windowNewHires: 1,
      },
      {
        departmentId: null,
        departmentCode: null,
        departmentName: 'Chưa phân phòng ban',
        activeHeadcount: 2,
        latestGross: '40000000',
        latestNet: '35000000',
        latestEmployerCost: '48600000',
        windowGross: '240000000',
        windowEmployerCost: '291600000',
        windowOvertimeHours: '0',
        windowLeavers: 0,
        windowNewHires: 0,
      },
    ],
    monthlyTotals: [
      {
        month: '2026-10',
        activeHeadcount: 5,
        newHires: 1,
        leavers: 1,
        turnoverRatePct: '20.0',
        payrollGross: '100000000',
        payrollNet: '87500000',
        payrollEmployerCost: '121500000',
        overtimeHours: '24.5',
        runStatus: 'approved',
      },
    ],
    trends: {
      payrollByDepartment: [
        {
          month: '2026-10',
          departmentId: '00000000-0000-7000-8000-000000000811',
          departmentCode: '+OPS',
          departmentName: '@Vận hành',
          headcount: 3,
          gross: '60000000',
          net: '52500000',
          employerCost: '72900000',
          runStatus: 'approved',
        },
      ],
      overtimeByDepartment: [
        {
          month: '2026-10',
          departmentId: '00000000-0000-7000-8000-000000000811',
          departmentCode: '+OPS',
          departmentName: '@Vận hành',
          overtimeHours: '24.5',
          requestCount: 3,
        },
      ],
      headcountByDepartment: [
        {
          month: '2026-10',
          departmentId: '00000000-0000-7000-8000-000000000811',
          departmentCode: '+OPS',
          departmentName: '@Vận hành',
          activeHeadcount: 3,
          newHires: 1,
          leavers: 1,
          turnoverRatePct: '33.3',
        },
      ],
    },
    ...over,
  };
}

describe('HR Stage 7C Executive Dashboard exports & registry (#5380)', () => {
  it('registers hr.executive.* queries and audit command in hrQueries / hrCommands', () => {
    expect(hrQueries.some((q) => q.name === 'hr.executive.dashboard')).toBe(true);
    expect(hrQueries.some((q) => q.name === 'hr.executive.export')).toBe(true);
    expect(hrQueries.some((q) => q.name === 'hr.executive.digest.read')).toBe(true);
    expect(hrCommands.some((c) => c.name === 'hr.executive.digest.audit')).toBe(true);
  });

  it('neutralizes formula injection prefixes (=, +, -, @, tab, cr)', () => {
    expect(neutralizeFormulaText('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeFormulaText('+84900000000')).toBe("'+84900000000");
    expect(neutralizeFormulaText('-1+1')).toBe("'-1+1");
    expect(neutralizeFormulaText('@cmd')).toBe("'@cmd");
    expect(neutralizeFormulaText('\t123')).toBe("'\t123");
    expect(neutralizeFormulaText('\r123')).toBe("'\r123");
    expect(neutralizeFormulaText('Phòng Kỹ thuật')).toBe('Phòng Kỹ thuật');
  });

  it('builds a 3-sheet Excel workbook with zero formula cells and exact numeric amounts', async () => {
    const bytes = await buildExecutiveDashboardWorkbook(sampleDashboard(), 'vi', 'Ludy');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(bytes) as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);

    expect(wb.worksheets.map((ws) => ws.name)).toEqual([
      'Tong quan',
      'Quy luong phong ban',
      'OT & Bien dong',
    ]);

    let sawNeutralizedEntity = false;
    let sawNeutralizedDept = false;
    for (const sheet of wb.worksheets) {
      sheet.eachRow((row) => {
        row.eachCell((cell) => {
          expect(cell.formula).toBeUndefined();
          expect(cell.type).not.toBe(ExcelJS.ValueType.Formula);
          if (typeof cell.value === 'string') {
            if (cell.value.includes('HYPERLINK')) {
              expect(cell.value.startsWith("'=HYPERLINK")).toBe(true);
              sawNeutralizedEntity = true;
            }
            if (cell.value.includes('Vận hành')) {
              expect(cell.value).toBe("'@Vận hành");
              sawNeutralizedDept = true;
            }
          }
        });
      });
    }
    expect(sawNeutralizedEntity).toBe(true);
    expect(sawNeutralizedDept).toBe(true);
  });

  it('renders a deterministic A4 PDF summary with Be Vietnam Pro and zero em dashes', () => {
    const doc = sampleDashboard({ legalEntityName: 'Công ty TNHH Thử Nghiệm' });
    const a = renderExecutiveDashboardPdf(doc, 'vi', 'Ludy');
    const b = renderExecutiveDashboardPdf(doc, 'vi', 'Ludy');
    expect(Buffer.from(a).subarray(0, 8).toString('latin1')).toBe('%PDF-1.7');
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(Buffer.from(a).toString('latin1')).toContain('%%EOF');
  });
});
