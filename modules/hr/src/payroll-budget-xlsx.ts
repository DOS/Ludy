// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39D S39D-2 (#11136, docs/plan/payroll.md section 41):
// Formula-safe 3-sheet XLSX export for Payroll Budget vs Actual, Committed Pipeline,
// and 3/6/12-Month Cash Outflow.
// Strictly blocks CSV/Excel formula injection (=, +, -, @, \t, \r, \n) on every text cell,
// uses amountCell + Text format '@', emits ZERO formula cells, and writes ZERO raw VND or
// employee PII into WORM audit_event.
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import {
  zHrBudgetExportXlsxAsk,
  type HrBudgetExportXlsxResult,
  type HrBudgetForecastMonth,
  type HrBudgetPipelineItem,
  type HrBudgetRevenueBridge,
  type HrBudgetScopeVariance,
} from '@ludy/kernel-contract';
import { defineCommand, sha256Hex } from '@ludy/kernel-runtime';
import { amountCell } from './declaration-xlsx.ts';
import { MANAGERS, userOf } from './employees.ts';
import { neutralizeFormulaText } from './executive-dashboard.ts';
import { computeBudgetForecastSnapshot } from './payroll-budget.ts';

const EXCEL_TEXT_FMT = '@';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' as const;
const STRICT_FORMULA_PREFIX_RE = /^(?:[\s\p{C}]*[=+\-@]|[\t\r\n])/u;

export const BUDGET_XLSX_SHEET_NAMES = [
  'Budget vs Actual',
  'Committed Pipeline',
  '3-6-12M Cash Outflow',
] as const;

/**
 * Neutralizes spreadsheet formula prefixes (`=`, `+`, `-`, `@`) including leading
 * whitespace or control characters (`\t`, `\r`, `\n`, Unicode control chars).
 */
export function neutralizeBudgetCellText(value: string): string {
  const clean = value.replace(/[\u2014\u2013]/g, '-');
  if (STRICT_FORMULA_PREFIX_RE.test(clean)) {
    return `'${clean}`;
  }
  return neutralizeFormulaText(clean);
}

function setSafeText(cell: ExcelJS.Cell, value: string): void {
  cell.value = neutralizeBudgetCellText(value);
  cell.numFmt = EXCEL_TEXT_FMT;
}

function setMoneyCell(cell: ExcelJS.Cell, vnd: string | null): void {
  if (vnd === null) {
    setSafeText(cell, '');
    return;
  }
  const a = amountCell(vnd);
  if (a.kind === 'number') {
    cell.value = a.value;
    cell.numFmt = a.numFmt;
  } else {
    cell.value = neutralizeBudgetCellText(a.value);
    cell.numFmt = EXCEL_TEXT_FMT;
    cell.alignment = { horizontal: 'right' };
  }
}

function addTextRow(ws: ExcelJS.Worksheet, values: readonly string[], bold = false): void {
  const row = ws.addRow([]);
  for (let i = 0; i < values.length; i += 1) {
    setSafeText(row.getCell(i + 1), values[i] ?? '');
  }
  if (bold) row.font = { bold: true };
  row.commit();
}

export interface BuildPayrollBudgetWorkbookInput {
  legalEntityName: string;
  startMonth: string;
  horizonMonths: 3 | 6 | 12;
  lang: 'vi' | 'en';
  revenueBridge: HrBudgetRevenueBridge;
  currentMonthVariance: HrBudgetScopeVariance;
  departmentSplits: readonly HrBudgetScopeVariance[];
  branchSplits: readonly HrBudgetScopeVariance[];
  committedPipeline: readonly HrBudgetPipelineItem[];
  months: readonly HrBudgetForecastMonth[];
  totals: {
    totalGrossVnd: string;
    totalEmployerBurdenVnd: string;
    totalTetAccrualVnd: string;
    totalTetPayoutCliffVnd: string;
    totalCashOutflowVnd: string;
    totalAccruedCostVnd: string;
    peakMonth: string;
    peakCashOutflowVnd: string;
  };
}

export async function buildPayrollBudgetWorkbook(
  input: BuildPayrollBudgetWorkbookInput,
): Promise<Buffer> {
  const isVi = input.lang === 'vi';
  const chunks: Buffer[] = [];
  const stream = new PassThrough();
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve, reject) => {
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });

  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream, useStyles: true });
  wb.creator = 'Ludy';

  // Sheet 1: Budget vs Actual
  const wsBudget = wb.addWorksheet(BUDGET_XLSX_SHEET_NAMES[0]);
  addTextRow(
    wsBudget,
    [isVi ? 'DU TOAN VA THUC CHI QUY LUONG' : 'PAYROLL BUDGET VS ACTUAL'],
    true,
  );
  addTextRow(wsBudget, [
    isVi ? 'Phap nhan' : 'Legal entity',
    input.legalEntityName,
    isVi ? 'Thang bat dau' : 'Start month',
    input.startMonth,
    isVi ? 'Chu ky du bao (thang)' : 'Horizon (months)',
    String(input.horizonMonths),
  ]);
  addTextRow(wsBudget, [
    isVi ? 'Nguon doanh thu' : 'Revenue source',
    input.revenueBridge.revenueSource,
    isVi ? 'Ty le quy luong / doanh thu (%)' : 'Payroll % of revenue',
    input.revenueBridge.payrollPctOfRevenue ?? '',
    isVi ? 'Muc tieu (%)' : 'Target (%)',
    input.revenueBridge.targetPayrollPctOfRevenue ?? '',
  ]);
  addTextRow(wsBudget, []);

  const budgetHeaders = isVi
    ? [
        'Pham vi',
        'Ten don vi',
        'Thang',
        'Han muc thang (VND)',
        'Thuc chi / Run-rate (VND)',
        'Offer cam ket (VND)',
        'Tuyen theo dinh bien (VND)',
        'Thuc chi + Cam ket (VND)',
        'Chenh lech vs Cam ket (VND)',
        'Ty le su dung (%)',
        'Trang thai',
        'Nhan su hien huu',
        'Offer cam ket (SL)',
        'Dinh bien duyet',
      ]
    : [
        'Scope Type',
        'Scope Name',
        'Month',
        'Budget Cap (VND)',
        'Actual / Run-Rate (VND)',
        'Committed Offers (VND)',
        'Planned Hires (VND)',
        'Actual + Committed (VND)',
        'Variance vs Committed (VND)',
        'Utilization (%)',
        'Status',
        'Active Headcount',
        'Committed Offers',
        'Approved Headcount',
      ];
  addTextRow(wsBudget, budgetHeaders, true);

  const scopeRows: HrBudgetScopeVariance[] = [
    input.currentMonthVariance,
    ...input.departmentSplits,
    ...input.branchSplits,
  ];
  for (const s of scopeRows) {
    const row = wsBudget.addRow([]);
    setSafeText(row.getCell(1), s.scopeType);
    setSafeText(row.getCell(2), s.scopeName);
    setSafeText(row.getCell(3), s.month);
    setMoneyCell(row.getCell(4), s.budgetCapVnd);
    setMoneyCell(row.getCell(5), s.actualPayrollVnd);
    setMoneyCell(row.getCell(6), s.committedOffersVnd);
    setMoneyCell(row.getCell(7), s.plannedHiresVnd);
    setMoneyCell(row.getCell(8), s.actualPlusCommittedVnd);
    setMoneyCell(row.getCell(9), s.varianceVsCommittedVnd);
    setSafeText(row.getCell(10), s.utilizationCommittedPct ?? '');
    setSafeText(row.getCell(11), s.status);
    setSafeText(row.getCell(12), String(s.activeHeadcount));
    setSafeText(row.getCell(13), String(s.committedOfferHeadcount));
    setSafeText(row.getCell(14), String(s.approvedHeadcount));
    row.commit();
  }
  await wsBudget.commit();

  // Sheet 2: Committed Pipeline
  const wsPipeline = wb.addWorksheet(BUDGET_XLSX_SHEET_NAMES[1]);
  const pipelineHeaders = isVi
    ? [
        'Loai su kien',
        'Vi tri / Mo ta',
        'Pham vi',
        'Phong ban',
        'Chi nhanh',
        'Ngay hieu luc',
        'Bien dong luong gross / thang (VND)',
        'Bien dong tong chi phi NSDL / thang (VND)',
        'Trang thai',
      ]
    : [
        'Event Kind',
        'Role / Label',
        'Scope Type',
        'Department',
        'Branch',
        'Effective Date',
        'Monthly Gross Delta (VND)',
        'Monthly Employer Cost Delta (VND)',
        'Status',
      ];
  addTextRow(wsPipeline, pipelineHeaders, true);

  for (const item of input.committedPipeline) {
    const row = wsPipeline.addRow([]);
    setSafeText(row.getCell(1), item.itemKind);
    setSafeText(row.getCell(2), item.label);
    setSafeText(row.getCell(3), item.scopeType);
    setSafeText(row.getCell(4), item.departmentName ?? '');
    setSafeText(row.getCell(5), item.workLocationName ?? '');
    setSafeText(row.getCell(6), item.effectiveOn);
    setMoneyCell(row.getCell(7), item.monthlyGrossDeltaVnd);
    setMoneyCell(row.getCell(8), item.monthlyEmployerCostDeltaVnd);
    setSafeText(row.getCell(9), item.status);
    row.commit();
  }
  await wsPipeline.commit();

  // Sheet 3: 3-6-12M Cash Outflow
  const wsOutflow = wb.addWorksheet(BUDGET_XLSX_SHEET_NAMES[2]);
  const outflowHeaders = isVi
    ? [
        'Thang',
        'Nhan su hien huu',
        'Offer cam ket',
        'Tuyen ke hoach',
        'Tong nhan su',
        'Tong Gross (VND)',
        'BHXH + KPCD NSDL 23.5% (VND)',
        'Trich truoc thang 13 (VND)',
        'Chi tra thuong Tet (VND)',
        'Tong dong tien chi luong (VND)',
        'Tong chi phi trich truoc (VND)',
        'Han muc ngan sach (VND)',
        'Chenh lech ngan sach (VND)',
        'Thuc chi ky luong (VND)',
        'Doanh thu (VND)',
        'Ty le quy luong / DT (%)',
        'Canh bao dinh chi 60 ngay',
      ]
    : [
        'Month',
        'Active HC',
        'Committed Offers',
        'Planned Hires',
        'Total HC',
        'Total Gross (VND)',
        'Employer Statutory Burden 23.5% (VND)',
        '13th-Month Accrual (VND)',
        'Tet Payout Cliff (VND)',
        'Total Cash Outflow (VND)',
        'Total Accrued Cost (VND)',
        'Budget Cap (VND)',
        'Budget Variance (VND)',
        'Actual Payroll Run (VND)',
        'Revenue (VND)',
        'Payroll % of Revenue',
        '60d Cash Cliff',
      ];
  addTextRow(wsOutflow, outflowHeaders, true);

  for (const m of input.months) {
    const row = wsOutflow.addRow([]);
    setSafeText(row.getCell(1), m.month);
    setSafeText(row.getCell(2), String(m.activeHeadcount));
    setSafeText(row.getCell(3), String(m.committedOfferHeadcount));
    setSafeText(row.getCell(4), String(m.plannedHireHeadcount));
    setSafeText(row.getCell(5), String(m.totalHeadcount));
    setMoneyCell(row.getCell(6), m.totalGrossVnd);
    setMoneyCell(row.getCell(7), m.totalEmployerBurdenVnd);
    setMoneyCell(row.getCell(8), m.tetAccrualVnd);
    setMoneyCell(row.getCell(9), m.tetPayoutCliffVnd);
    setMoneyCell(row.getCell(10), m.totalCashOutflowVnd);
    setMoneyCell(row.getCell(11), m.totalAccruedCostVnd);
    setMoneyCell(row.getCell(12), m.budgetCapVnd);
    setMoneyCell(row.getCell(13), m.budgetVarianceVnd);
    setMoneyCell(row.getCell(14), m.actualPayrollVnd);
    setMoneyCell(row.getCell(15), m.revenueVnd);
    setSafeText(row.getCell(16), m.payrollPctOfRevenue ?? '');
    setSafeText(row.getCell(17), m.isCashCliff60d ? m.cliffReasons.join(', ') : '');
    row.commit();
  }

  // Totals footer row (pure numeric values, zero Excel formulas).
  const totalRow = wsOutflow.addRow([]);
  setSafeText(totalRow.getCell(1), isVi ? 'TONG CONG' : 'TOTAL');
  setSafeText(totalRow.getCell(2), '');
  setSafeText(totalRow.getCell(3), '');
  setSafeText(totalRow.getCell(4), '');
  setSafeText(totalRow.getCell(5), '');
  setMoneyCell(totalRow.getCell(6), input.totals.totalGrossVnd);
  setMoneyCell(totalRow.getCell(7), input.totals.totalEmployerBurdenVnd);
  setMoneyCell(totalRow.getCell(8), input.totals.totalTetAccrualVnd);
  setMoneyCell(totalRow.getCell(9), input.totals.totalTetPayoutCliffVnd);
  setMoneyCell(totalRow.getCell(10), input.totals.totalCashOutflowVnd);
  setMoneyCell(totalRow.getCell(11), input.totals.totalAccruedCostVnd);
  setSafeText(totalRow.getCell(12), '');
  setSafeText(totalRow.getCell(13), '');
  setSafeText(totalRow.getCell(14), '');
  setSafeText(totalRow.getCell(15), '');
  setSafeText(totalRow.getCell(16), '');
  setSafeText(totalRow.getCell(17), input.totals.peakMonth);
  totalRow.font = { bold: true };
  totalRow.commit();

  await wsOutflow.commit();
  await wb.commit();
  return done;
}

export interface InspectedPayrollBudgetWorkbook {
  sheetNames: string[];
  formulaCellCount: number;
  stringValues: string[];
  cellTexts: string[];
}

export async function inspectPayrollBudgetWorkbook(
  buffer: Buffer,
): Promise<InspectedPayrollBudgetWorkbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);
  const sheetNames: string[] = [];
  const stringValues: string[] = [];
  const cellTexts: string[] = [];
  let formulaCellCount = 0;

  wb.eachSheet((ws) => {
    sheetNames.push(ws.name);
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        const val = cell.value;
        if (
          typeof val === 'object' &&
          val !== null &&
          ('formula' in val || 'sharedFormula' in val)
        ) {
          formulaCellCount += 1;
        }
        if (typeof val === 'string' && val.length > 0) {
          stringValues.push(val);
        }
        const text = typeof val === 'string' ? val : cell.text ?? '';
        if (text) {
          cellTexts.push(text);
        }
      });
    });
  });

  return {
    sheetNames,
    formulaCellCount,
    stringValues,
    cellTexts,
  };
}

export const budgetExportXlsx = defineCommand({
  name: 'hr.budget.export_xlsx',
  input: zHrBudgetExportXlsxAsk,
  risk: 'R1',
  sideEffect: 'none',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [],
  handler: async (ctx, input): Promise<HrBudgetExportXlsxResult> => {
    userOf(ctx.actor);
    const computed = await computeBudgetForecastSnapshot(ctx, {
      legalEntityId: input.legalEntityId,
      startMonth: input.startMonth,
      horizonMonths: input.horizonMonths,
      includeTetAccrual: input.includeTetAccrual,
      tetPayoutMonth: input.tetPayoutMonth,
      tetBonusMonths: input.tetBonusMonths,
      includeUnionFee: input.includeUnionFee,
      includePendingOffers: input.includePendingOffers,
      includePlannedHeadcount: input.includePlannedHeadcount,
    });

    const r = computed.result;
    const buffer = await buildPayrollBudgetWorkbook({
      legalEntityName: computed.legalEntityName,
      startMonth: r.startMonth,
      horizonMonths: r.horizonMonths,
      lang: input.lang,
      revenueBridge: r.revenueBridge,
      currentMonthVariance: r.currentMonthVariance,
      departmentSplits: r.departmentSplits,
      branchSplits: r.branchSplits,
      committedPipeline: r.committedPipeline,
      months: r.months,
      totals: r.totals,
    });

    const sha256 = sha256Hex(buffer);
    const filename = `ludy-payroll-budget-${r.startMonth}-${r.horizonMonths}m.xlsx`;

    // Strictly zero raw VND amounts or employee/scope PII in audit_event.
    ctx.audit({
      legalEntityId: r.legalEntityId,
      startMonth: r.startMonth,
      horizonMonths: r.horizonMonths,
      lang: input.lang,
      monthCount: r.months.length,
      pipelineCount: r.committedPipeline.length,
      sha256,
    });

    return {
      filename,
      mimeType: XLSX_MIME,
      base64: buffer.toString('base64'),
      sha256,
      sheetNames: [...BUDGET_XLSX_SHEET_NAMES],
      monthCount: r.months.length,
      pipelineCount: r.committedPipeline.length,
    };
  },
});

export const hrPayrollBudgetXlsxCommands = [budgetExportXlsx];
