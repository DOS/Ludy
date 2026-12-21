// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39C Slice 2 (#10856, docs/plan/payroll.md section 40):
// Formula-safe XLSX export for sales commission statements and per-employee Art. 102 summaries.
// Zero formula cells, zero salary/base-pay columns, zero raw VND or employee PII in audit_event.
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import {
  HR_ERASED_NAME,
  zHrCommissionExportXlsxAsk,
  type HrCommissionExportXlsxResult,
  type HrCommissionLineKindValue,
  type HrCommissionLineStatusValue,
  type HrCommissionSettlementStateValue,
  type HrCommissionSourceKindValue,
} from '@ludy/kernel-contract';
import { calculateNetPayrollCommission, money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, sha256Hex } from '@ludy/kernel-runtime';
import { amountCell } from './declaration-xlsx.ts';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  resolveEntity,
  userOf,
} from './employees.ts';
import { neutralizeFormulaText } from './executive-dashboard.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { isoTimestamp, loadDepartmentNameMap, normalizeStage6bMoney } from './stage6b-shared.ts';

const EXCEL_TEXT_FMT = '@';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' as const;
const STRICT_FORMULA_PREFIX_RE = /^(?:[\s\p{C}]*[=+\-@]|[\t\r\n])/u;
const ZERO = money('0');

/**
 * Neutralizes spreadsheet formula prefixes (`=`, `+`, `-`, `@`) including leading
 * whitespace or control characters (`\t`, `\r`, `\n`, Unicode control chars).
 */
export function neutralizeCommissionCellText(value: string): string {
  const clean = value.replace(/[\u2014\u2013]/g, '-');
  if (STRICT_FORMULA_PREFIX_RE.test(clean)) {
    return `'${clean}`;
  }
  return neutralizeFormulaText(clean);
}

function setSafeText(cell: ExcelJS.Cell, value: string): void {
  cell.value = neutralizeCommissionCellText(value);
  cell.numFmt = EXCEL_TEXT_FMT;
}

function setMoneyCell(cell: ExcelJS.Cell, vnd: string): void {
  const a = amountCell(vnd);
  if (a.kind === 'number') {
    cell.value = a.value;
    cell.numFmt = a.numFmt;
  } else {
    cell.value = neutralizeCommissionCellText(a.value);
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

const LINE_KIND_LABELS: Record<'vi' | 'en', Record<HrCommissionLineKindValue, string>> = {
  vi: {
    commission: 'Hoa hồng',
    clawback: 'Hoàn trừ',
    adjustment: 'Điều chỉnh',
  },
  en: {
    commission: 'Commission',
    clawback: 'Clawback',
    adjustment: 'Adjustment',
  },
};

const SOURCE_KIND_LABELS: Record<'vi' | 'en', Record<HrCommissionSourceKindValue, string>> = {
  vi: {
    crm_sales_order: 'Đơn hàng CRM',
    manual_batch: 'Nhập thủ công',
  },
  en: {
    crm_sales_order: 'CRM sales order',
    manual_batch: 'Manual batch',
  },
};

const STATUS_LABELS: Record<'vi' | 'en', Record<HrCommissionLineStatusValue, string>> = {
  vi: {
    draft: 'Nháp',
    approved: 'Đã duyệt',
    rejected: 'Từ chối',
    cancelled: 'Đã hủy',
  },
  en: {
    draft: 'Draft',
    approved: 'Approved',
    rejected: 'Rejected',
    cancelled: 'Cancelled',
  },
};

const SETTLEMENT_LABELS: Record<'vi' | 'en', Record<HrCommissionSettlementStateValue, string>> = {
  vi: {
    paid: 'Đã thu 131',
    partly_paid: 'Thu một phần 131',
    unpaid: 'Chưa thu 131',
    overdue: 'Quá hạn 131',
    not_invoiced: 'Chưa xuất hóa đơn',
    confirmed_order: 'Đơn đã chốt',
    cancelled: 'Đơn đã hủy',
    manual: 'Thủ công',
  },
  en: {
    paid: 'Paid (131)',
    partly_paid: 'Partly paid (131)',
    unpaid: 'Unpaid (131)',
    overdue: 'Overdue (131)',
    not_invoiced: 'Not invoiced',
    confirmed_order: 'Confirmed order',
    cancelled: 'Cancelled',
    manual: 'Manual',
  },
};

export interface SalesCommissionExportRow {
  periodMonth: string;
  employeeName: string;
  departmentName: string;
  planName: string;
  lineKind: HrCommissionLineKindValue;
  sourceKind: HrCommissionSourceKindValue;
  sourceOrderNumber: string;
  orderDate: string;
  settlementState: HrCommissionSettlementStateValue;
  splitPct: string;
  eligibleRevenueVnd: string;
  quotaTargetVnd: string | null;
  quotaAttainmentPct: string | null;
  effectiveRatePct: string;
  commissionAmountVnd: string;
  status: HrCommissionLineStatusValue;
  syncedAt: string | null;
  note: string;
}

export interface SalesCommissionEmployeeSummaryRow {
  periodMonth: string;
  employeeName: string;
  departmentName: string;
  grossCommissionVnd: string;
  totalClawbackVnd: string;
  rawNetVnd: string;
  payableCommissionVnd: string;
  carryoverClawbackVnd: string;
  art102FloorApplied: boolean;
}

export interface BuildSalesCommissionWorkbookInput {
  legalEntityName: string;
  periodMonth: string | null;
  lang: 'vi' | 'en';
  summary: {
    lineCount: number;
    employeeCount: number;
    grossCommissionVnd: string;
    totalClawbackVnd: string;
    payableCommissionVnd: string;
    carryoverClawbackVnd: string;
  };
  rows: readonly SalesCommissionExportRow[];
  employeeSummaries: readonly SalesCommissionEmployeeSummaryRow[];
}

export async function buildSalesCommissionWorkbook(
  input: BuildSalesCommissionWorkbookInput,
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

  const wsLines = wb.addWorksheet(isVi ? 'Bang ke hoa hong' : 'Commission Register');
  addTextRow(
    wsLines,
    [isVi ? 'BANG KE HOA HONG BAN HANG' : 'SALES COMMISSION REGISTER'],
    true,
  );
  addTextRow(wsLines, [
    isVi ? 'Phap nhan' : 'Legal entity',
    input.legalEntityName,
    isVi ? 'Ky' : 'Period',
    input.periodMonth ?? (isVi ? 'Tat ca' : 'All'),
  ]);
  addTextRow(wsLines, [
    isVi ? 'Tong dong' : 'Lines',
    String(input.summary.lineCount),
    isVi ? 'So nhan vien' : 'Employees',
    String(input.summary.employeeCount),
  ]);

  const kpiRow = wsLines.addRow([]);
  setSafeText(kpiRow.getCell(1), isVi ? 'Tong hoa hong da duyet (VND)' : 'Approved gross (VND)');
  setMoneyCell(kpiRow.getCell(2), input.summary.grossCommissionVnd);
  setSafeText(kpiRow.getCell(3), isVi ? 'Tong hoan tru da duyet (VND)' : 'Approved clawback (VND)');
  setMoneyCell(kpiRow.getCell(4), input.summary.totalClawbackVnd);
  setSafeText(kpiRow.getCell(5), isVi ? 'Thuc chi ky nay Art.102 (VND)' : 'Payable Art.102 (VND)');
  setMoneyCell(kpiRow.getCell(6), input.summary.payableCommissionVnd);
  setSafeText(kpiRow.getCell(7), isVi ? 'Hoan tru chuyen ky (VND)' : 'Carryover clawback (VND)');
  setMoneyCell(kpiRow.getCell(8), input.summary.carryoverClawbackVnd);
  kpiRow.commit();

  addTextRow(wsLines, []);

  const lineHeaders = isVi
    ? [
        'Ky',
        'Nhan vien',
        'Phong ban',
        'Chinh sach',
        'Loai dong',
        'Nguon',
        'So don hang',
        'Ngay don',
        'Trang thai 131',
        'Ty le chia (%)',
        'Doanh thu tinh (VND)',
        'Chi tieu (VND)',
        'Dat chi tieu (%)',
        'Ty le hoa hong (%)',
        'Tien hoa hong (VND)',
        'Trang thai duyet',
        'Dong bo bang luong',
        'Ghi chu',
      ]
    : [
        'Period',
        'Employee',
        'Department',
        'Plan',
        'Line Kind',
        'Source',
        'Order Number',
        'Order Date',
        'Settlement State',
        'Split (%)',
        'Eligible Revenue (VND)',
        'Quota Target (VND)',
        'Attainment (%)',
        'Effective Rate (%)',
        'Commission Amount (VND)',
        'Approval Status',
        'Payroll Synced At',
        'Note',
      ];
  addTextRow(wsLines, lineHeaders, true);

  for (const r of input.rows) {
    const row = wsLines.addRow([]);
    setSafeText(row.getCell(1), r.periodMonth);
    setSafeText(row.getCell(2), r.employeeName);
    setSafeText(row.getCell(3), r.departmentName);
    setSafeText(row.getCell(4), r.planName);
    setSafeText(row.getCell(5), LINE_KIND_LABELS[input.lang][r.lineKind]);
    setSafeText(row.getCell(6), SOURCE_KIND_LABELS[input.lang][r.sourceKind]);
    setSafeText(row.getCell(7), r.sourceOrderNumber);
    setSafeText(row.getCell(8), r.orderDate);
    setSafeText(row.getCell(9), SETTLEMENT_LABELS[input.lang][r.settlementState]);
    setSafeText(row.getCell(10), r.splitPct);
    setMoneyCell(row.getCell(11), r.eligibleRevenueVnd);
    if (r.quotaTargetVnd !== null) {
      setMoneyCell(row.getCell(12), r.quotaTargetVnd);
    } else {
      setSafeText(row.getCell(12), '');
    }
    setSafeText(row.getCell(13), r.quotaAttainmentPct ?? '');
    setSafeText(row.getCell(14), r.effectiveRatePct);
    setMoneyCell(row.getCell(15), r.commissionAmountVnd);
    setSafeText(row.getCell(16), STATUS_LABELS[input.lang][r.status]);
    setSafeText(row.getCell(17), r.syncedAt ?? '');
    setSafeText(row.getCell(18), r.note);
    row.commit();
  }
  await wsLines.commit();

  const wsEmp = wb.addWorksheet(isVi ? 'Tong hop nhan vien' : 'Employee Summary');
  const empHeaders = isVi
    ? [
        'Ky',
        'Nhan vien',
        'Phong ban',
        'Hoa hong da duyet (VND)',
        'Hoan tru da duyet (VND)',
        'Chenh lech thuc (VND)',
        'Thuc chi qua luong Art.102 (VND)',
        'Hoan tru chuyen ky sau (VND)',
        'Ap dung san 0 VND Art.102',
      ]
    : [
        'Period',
        'Employee',
        'Department',
        'Approved Commission (VND)',
        'Approved Clawback (VND)',
        'Raw Net (VND)',
        'Payable in Payroll Art.102 (VND)',
        'Carryover Clawback (VND)',
        'Art.102 Floor Applied',
      ];
  addTextRow(wsEmp, empHeaders, true);

  for (const s of input.employeeSummaries) {
    const row = wsEmp.addRow([]);
    setSafeText(row.getCell(1), s.periodMonth);
    setSafeText(row.getCell(2), s.employeeName);
    setSafeText(row.getCell(3), s.departmentName);
    setMoneyCell(row.getCell(4), s.grossCommissionVnd);
    setMoneyCell(row.getCell(5), s.totalClawbackVnd);
    setMoneyCell(row.getCell(6), s.rawNetVnd);
    setMoneyCell(row.getCell(7), s.payableCommissionVnd);
    setMoneyCell(row.getCell(8), s.carryoverClawbackVnd);
    setSafeText(row.getCell(9), s.art102FloorApplied ? (isVi ? 'Co' : 'Yes') : isVi ? 'Khong' : 'No');
    row.commit();
  }
  await wsEmp.commit();

  await wb.commit();
  return done;
}

export interface InspectedSalesCommissionWorkbook {
  sheetNames: string[];
  formulaCellCount: number;
  formulaCells: number;
  stringValues: string[];
  cellTexts: string[];
  headerTexts: string[];
}

export async function inspectSalesCommissionWorkbook(
  buffer: Buffer,
): Promise<InspectedSalesCommissionWorkbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);
  const sheetNames: string[] = [];
  const stringValues: string[] = [];
  const cellTexts: string[] = [];
  const headerTexts: string[] = [];
  let formulaCellCount = 0;

  wb.eachSheet((ws) => {
    sheetNames.push(ws.name);
    ws.eachRow((row, rowNumber) => {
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
          if (rowNumber <= 6) {
            headerTexts.push(text);
          }
        }
      });
    });
  });

  return {
    sheetNames,
    formulaCellCount,
    formulaCells: formulaCellCount,
    stringValues,
    cellTexts,
    headerTexts,
  };
}

export const commissionExportXlsx = defineCommand({
  name: 'hr.commission.export_xlsx',
  input: zHrCommissionExportXlsxAsk,
  risk: 'R1',
  sideEffect: 'none',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [],
  handler: async (ctx, input): Promise<HrCommissionExportXlsxResult> => {
    userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);

    let q = ctx.trx
      .selectFrom('ludy_hr.commission_statement_line as c')
      .selectAll('c')
      .where('c.org_id', '=', ctx.orgId)
      .where('c.legal_entity_id', '=', legalEntityId)
      .where(legalEntityScopeSql('c.legal_entity_id'));

    if (input.periodMonth) {
      q = q.where('c.period_month', '=', input.periodMonth);
    }
    if (input.departmentId) {
      q = q.where('c.department_id', '=', input.departmentId);
    }
    if (input.employeeId) {
      q = q.where('c.employee_id', '=', input.employeeId);
    }
    if (input.status) {
      q = q.where('c.status', '=', input.status);
    }
    if (input.lineKind) {
      q = q.where('c.line_kind', '=', input.lineKind);
    }

    const rows = await q
      .orderBy('c.period_month', 'desc')
      .orderBy('c.created_at', 'desc')
      .orderBy('c.id', 'desc')
      .limit(2001)
      .execute();

    if (rows.length > 2000) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Số lượng dòng hoa hồng vượt giới hạn xuất 2.000 dòng; vui lòng thu hẹp bộ lọc theo kỳ hoặc phòng ban',
      );
    }

    const empIds = [...new Set(rows.map((r) => r.employee_id))];
    const deptIds = [
      ...new Set(rows.map((r) => r.department_id).filter((id): id is string => id !== null)),
    ];
    const planIds = [
      ...new Set(rows.map((r) => r.plan_id).filter((id): id is string => id !== null)),
    ];

    const [entityRow, empRows, deptNames, planRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst(),
      empIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['id', 'display_name', 'erased_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', empIds)
            .execute()
        : Promise.resolve([]),
      loadDepartmentNameMap(ctx.trx, ctx.orgId, deptIds),
      planIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.commission_plan')
            .select(['id', 'name'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', planIds)
            .execute()
        : Promise.resolve([]),
    ]);

    const empNameMap = new Map<string, string>();
    for (const e of empRows) {
      empNameMap.set(e.id, e.erased_at ? HR_ERASED_NAME : e.display_name);
    }
    const planNameMap = new Map<string, string>(planRows.map((p) => [p.id, p.name]));

    const exportRows: SalesCommissionExportRow[] = rows.map((r) => ({
      periodMonth: r.period_month,
      employeeName: empNameMap.get(r.employee_id) ?? HR_ERASED_NAME,
      departmentName: r.department_id ? (deptNames.get(r.department_id)?.name ?? '') : '',
      planName: r.plan_id ? (planNameMap.get(r.plan_id) ?? '') : '',
      lineKind: r.line_kind as HrCommissionLineKindValue,
      sourceKind: r.source_kind as HrCommissionSourceKindValue,
      sourceOrderNumber: r.source_order_number ?? '',
      orderDate: r.order_date === null ? '' : iso(r.order_date),
      settlementState: r.settlement_state as HrCommissionSettlementStateValue,
      splitPct: r.split_pct,
      eligibleRevenueVnd: normalizeStage6bMoney(r.eligible_revenue_vnd),
      quotaTargetVnd: r.quota_target_vnd === null ? null : normalizeStage6bMoney(r.quota_target_vnd),
      quotaAttainmentPct: r.quota_attainment_pct,
      effectiveRatePct: r.effective_rate_pct,
      commissionAmountVnd: normalizeStage6bMoney(r.commission_amount_vnd),
      status: r.status as HrCommissionLineStatusValue,
      syncedAt: isoTimestamp(r.synced_at),
      note: r.note ?? '',
    }));

    // Per (employee, periodMonth) Art. 102 summary over approved rows
    const empPeriodBuckets = new Map<
      string,
      {
        periodMonth: string;
        employeeName: string;
        departmentName: string;
        lines: Array<{ commissionAmountVnd: string }>;
      }
    >();
    for (const r of rows) {
      if (r.status !== 'approved') continue;
      const key = `${r.period_month}:${r.employee_id}`;
      const bucket = empPeriodBuckets.get(key) ?? {
        periodMonth: r.period_month,
        employeeName: empNameMap.get(r.employee_id) ?? HR_ERASED_NAME,
        departmentName: r.department_id ? (deptNames.get(r.department_id)?.name ?? '') : '',
        lines: [],
      };
      bucket.lines.push({ commissionAmountVnd: r.commission_amount_vnd });
      empPeriodBuckets.set(key, bucket);
    }

    let grossTotal = ZERO;
    let clawbackTotal = ZERO;
    let payableTotal = ZERO;
    let carryoverTotal = ZERO;
    const employeeSummaries: SalesCommissionEmployeeSummaryRow[] = [];

    for (const bucket of empPeriodBuckets.values()) {
      const net = calculateNetPayrollCommission(bucket.lines);
      grossTotal = grossTotal.plus(money(net.grossCommissionVnd));
      clawbackTotal = clawbackTotal.plus(money(net.totalClawbackVnd));
      payableTotal = payableTotal.plus(money(net.payableCommissionVnd));
      carryoverTotal = carryoverTotal.plus(money(net.carryoverClawbackVnd));
      employeeSummaries.push({
        periodMonth: bucket.periodMonth,
        employeeName: bucket.employeeName,
        departmentName: bucket.departmentName,
        grossCommissionVnd: net.grossCommissionVnd,
        totalClawbackVnd: net.totalClawbackVnd,
        rawNetVnd: net.rawNetVnd,
        payableCommissionVnd: net.payableCommissionVnd,
        carryoverClawbackVnd: net.carryoverClawbackVnd,
        art102FloorApplied: net.art102FloorApplied,
      });
    }

    const fmtInt = (d: ReturnType<typeof money>): string => (d.isZero() ? '0' : d.toFixed(0));
    const payableCommissionVnd = fmtInt(payableTotal);
    const carryoverClawbackVnd = fmtInt(carryoverTotal);

    const buffer = await buildSalesCommissionWorkbook({
      legalEntityName: entityRow?.name ?? legalEntityId,
      periodMonth: input.periodMonth ?? null,
      lang: input.lang,
      summary: {
        lineCount: exportRows.length,
        employeeCount: empIds.length,
        grossCommissionVnd: fmtInt(grossTotal),
        totalClawbackVnd: fmtInt(clawbackTotal),
        payableCommissionVnd,
        carryoverClawbackVnd,
      },
      rows: exportRows,
      employeeSummaries,
    });

    const sha256 = sha256Hex(buffer);
    const suffix = input.periodMonth ?? 'all';
    const filename = `ludy-sales-commission-${suffix}.xlsx`;

    // Strictly zero raw VND or employee/order PII in audit_event.
    ctx.audit({
      legalEntityId,
      periodMonth: input.periodMonth ?? null,
      hasDepartmentFilter: input.departmentId !== undefined,
      hasEmployeeFilter: input.employeeId !== undefined,
      statusFilter: input.status ?? null,
      lineKindFilter: input.lineKind ?? null,
      lineCount: exportRows.length,
      employeeCount: empIds.length,
      sha256,
    });

    return {
      filename,
      mimeType: XLSX_MIME,
      base64: buffer.toString('base64'),
      sha256,
      lineCount: exportRows.length,
      employeeCount: empIds.length,
      payableCommissionVnd,
      carryoverClawbackVnd,
    };
  },
});

export const hrSalesCommissionXlsxCommands = [commissionExportXlsx];
