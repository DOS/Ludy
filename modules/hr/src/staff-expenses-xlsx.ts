// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39B Slice 2 (#10651, docs/plan/payroll.md section 39):
// Formula-safe XLSX export for non-trip staff daily operating expenses and branch petty cash.
// Zero formula cells, zero salary/payroll columns, zero raw VND or merchant PII in audit_event.
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import { sql } from 'kysely';
import {
  HR_ERASED_NAME,
  zHrStaffExpenseExportXlsxAsk,
  type HrStaffExpenseCategoryValue,
  type HrStaffExpenseExportXlsxResult,
  type HrStaffExpenseSettlementModeValue,
  type HrStaffExpenseStatusValue,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, sha256Hex } from '@ludy/kernel-runtime';
import { amountCell } from './declaration-xlsx.ts';
import { MANAGERS, assertLegalEntityAllowed, resolveEntity } from './employees.ts';
import { neutralizeFormulaText } from './executive-dashboard.ts';
import { isoDate as iso } from './payroll-dates.ts';
import {
  STAFF_EXPENSE_CATEGORY_EN_LABELS,
  STAFF_EXPENSE_CATEGORY_VI_LABELS,
  computeMonthlySoftCapBuckets,
  loadActivePolicyRows,
  loadCrossTableDuplicateInfos,
  monthDateRange,
  resolveEffectivePolicyFromRows,
  type RawClaimRow,
} from './staff-expenses.ts';
import { isoTimestamp, loadDepartmentNameMap, normalizeStage6bMoney } from './stage6b-shared.ts';
import { loadWorkLocationLabels } from './work-locations.ts';

const EXCEL_TEXT_FMT = '@';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' as const;
const STRICT_FORMULA_PREFIX_RE = /^(?:[\s\p{C}]*[=+\-@]|[\t\r\n])/u;

/**
 * Neutralizes spreadsheet formula prefixes (`=`, `+`, `-`, `@`) including leading
 * whitespace or control characters (`\t`, `\r`, `\n`, Unicode control chars).
 */
export function neutralizeStaffExpenseCellText(value: string): string {
  const clean = value.replace(/[\u2014\u2013]/g, '-');
  if (STRICT_FORMULA_PREFIX_RE.test(clean)) {
    return `'${clean}`;
  }
  return neutralizeFormulaText(clean);
}

function setSafeText(cell: ExcelJS.Cell, value: string): void {
  cell.value = neutralizeStaffExpenseCellText(value);
  cell.numFmt = EXCEL_TEXT_FMT;
}

function setMoneyCell(cell: ExcelJS.Cell, vnd: string): void {
  const a = amountCell(vnd);
  cell.value = a.value;
  if (a.kind === 'number') {
    cell.numFmt = a.numFmt;
  } else {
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

const STATUS_LABELS: Record<'vi' | 'en', Record<HrStaffExpenseStatusValue, string>> = {
  vi: {
    draft: 'Nháp',
    submitted: 'Chờ duyệt',
    approved: 'Đã duyệt',
    rejected: 'Từ chối',
    cancelled: 'Đã hủy',
  },
  en: {
    draft: 'Draft',
    submitted: 'Pending',
    approved: 'Approved',
    rejected: 'Rejected',
    cancelled: 'Cancelled',
  },
};

const SETTLEMENT_LABELS: Record<'vi' | 'en', Record<HrStaffExpenseSettlementModeValue, string>> = {
  vi: {
    payroll_reimbursement: 'Hoàn ứng qua lương',
    finance_voucher: 'Phiếu chi Tài chính',
  },
  en: {
    payroll_reimbursement: 'Payroll reimbursement',
    finance_voucher: 'Finance voucher',
  },
};

export interface StaffExpenseExportRow {
  expenseOn: string;
  employeeName: string;
  departmentName: string;
  branchName: string;
  category: HrStaffExpenseCategoryValue;
  vendorName: string;
  invoiceNumber: string;
  hasVatInvoice: boolean;
  amountVnd: string;
  status: HrStaffExpenseStatusValue;
  settlementMode: HrStaffExpenseSettlementModeValue | null;
  settlementMonth: string | null;
  settledAt: string | null;
  duplicateWarning: boolean;
  missingVatInvoiceWarning: boolean;
  description: string;
}

export interface StaffExpenseSubtotalRow {
  branchName: string;
  category: HrStaffExpenseCategoryValue;
  claimCount: number;
  submittedVnd: string;
  approvedVnd: string;
  monthlySoftCapVnd: string | null;
  utilizationPct: string | null;
  exceeded: boolean;
  alert: boolean;
}

export interface BuildStaffExpenseRegisterWorkbookInput {
  legalEntityName: string;
  month: string | null;
  lang: 'vi' | 'en';
  summary: {
    claimCount: number;
    submittedCount: number;
    approvedCount: number;
    approvedUnsettledCount: number;
    settledPayrollCount: number;
    settledVoucherCount: number;
    totalSubmittedVnd: string;
    totalApprovedVnd: string;
    duplicateCount: number;
    missingVatCount: number;
    softCapAlertCount: number;
  };
  rows: readonly StaffExpenseExportRow[];
  subtotals: readonly StaffExpenseSubtotalRow[];
}

export async function buildStaffExpenseRegisterWorkbook(
  input: BuildStaffExpenseRegisterWorkbookInput,
): Promise<Uint8Array> {
  const isVi = input.lang === 'vi';
  const catLabels = isVi ? STAFF_EXPENSE_CATEGORY_VI_LABELS : STAFF_EXPENSE_CATEGORY_EN_LABELS;
  const statusLabels = STATUS_LABELS[input.lang];
  const settleLabels = SETTLEMENT_LABELS[input.lang];

  const chunks: Buffer[] = [];
  const sink = new PassThrough();
  const finished = new Promise<void>((resolve, reject) => {
    sink.on('data', (chunk: Buffer) =>
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
    );
    sink.on('end', resolve);
    sink.on('error', reject);
  });

  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: sink,
    useStyles: true,
    useSharedStrings: true,
  });

  try {
    // Sheet 1: Summary
    const wsSummary = workbook.addWorksheet((isVi ? '1. Tổng hợp' : '1. Summary').slice(0, 31));
    addTextRow(
      wsSummary,
      [
        isVi
          ? 'SỔ TỔNG HỢP CHI PHÍ NHÂN VIÊN & QUỸ LẶT VẶT CHI NHÁNH'
          : 'STAFF OPERATING EXPENSES & BRANCH PETTY CASH REGISTER',
      ],
      true,
    );
    addTextRow(wsSummary, [isVi ? 'Pháp nhân' : 'Legal entity', input.legalEntityName]);
    addTextRow(wsSummary, [
      isVi ? 'Kỳ báo cáo' : 'Period',
      input.month ?? (isVi ? 'Tất cả thời gian' : 'All periods'),
    ]);
    addTextRow(wsSummary, []);
    addTextRow(wsSummary, [isVi ? 'Chỉ tiêu' : 'Metric', isVi ? 'Giá trị' : 'Value'], true);

    const writeInt = (label: string, n: number) => {
      const row = wsSummary.addRow([]);
      setSafeText(row.getCell(1), label);
      row.getCell(2).value = n;
      row.getCell(2).numFmt = '#,##0';
      row.commit();
    };
    const writeMoney = (label: string, vnd: string) => {
      const row = wsSummary.addRow([]);
      setSafeText(row.getCell(1), label);
      setMoneyCell(row.getCell(2), vnd);
      row.commit();
    };

    writeInt(isVi ? 'Tổng số khoản chi' : 'Total claims', input.summary.claimCount);
    writeInt(isVi ? 'Số khoản chờ duyệt' : 'Pending claims', input.summary.submittedCount);
    writeInt(isVi ? 'Số khoản đã duyệt' : 'Approved claims', input.summary.approvedCount);
    writeInt(
      isVi ? 'Đã duyệt chờ quyết toán' : 'Approved awaiting settlement',
      input.summary.approvedUnsettledCount,
    );
    writeInt(
      isVi ? 'Đã quyết toán qua bảng lương' : 'Settled via payroll reimbursement',
      input.summary.settledPayrollCount,
    );
    writeInt(
      isVi ? 'Đã đề xuất phiếu chi Tài chính' : 'Settled via Finance voucher',
      input.summary.settledVoucherCount,
    );
    writeMoney(isVi ? 'Tổng tiền chờ duyệt (VND)' : 'Total pending (VND)', input.summary.totalSubmittedVnd);
    writeMoney(isVi ? 'Tổng tiền đã duyệt (VND)' : 'Total approved (VND)', input.summary.totalApprovedVnd);
    writeInt(
      isVi ? 'Cảnh báo trùng chứng từ' : 'Duplicate receipt warnings',
      input.summary.duplicateCount,
    );
    writeInt(
      isVi ? 'Khoản đạt ngưỡng thiếu hóa đơn VAT' : 'Missing VAT invoice warnings',
      input.summary.missingVatCount,
    );
    writeInt(
      isVi ? 'Cảnh báo hạn mức tháng' : 'Monthly soft-cap alerts',
      input.summary.softCapAlertCount,
    );
    wsSummary.commit();

    // Sheet 2: Staff Expense Register (strictly ZERO salary/payroll/tax columns)
    const wsRegister = workbook.addWorksheet(
      (isVi ? '2. Chi tiết khoản chi' : '2. Expense Register').slice(0, 31),
    );
    addTextRow(
      wsRegister,
      isVi
        ? [
            'Ngày chi',
            'Nhân viên',
            'Phòng ban',
            'Chi nhánh',
            'Nhóm chi phí',
            'Nhà cung cấp',
            'Số hóa đơn',
            'Hóa đơn VAT',
            'Số tiền (VND)',
            'Trạng thái',
            'Hình thức quyết toán',
            'Tháng lương quyết toán',
            'Thời điểm quyết toán',
            'Cảnh báo trùng',
            'Thiếu VAT',
            'Ghi chú',
          ]
        : [
            'Expense Date',
            'Employee',
            'Department',
            'Branch',
            'Category',
            'Vendor',
            'Invoice No.',
            'VAT Invoice',
            'Amount (VND)',
            'Status',
            'Settlement Mode',
            'Settlement Month',
            'Settled At',
            'Duplicate Flag',
            'Missing VAT',
            'Description',
          ],
      true,
    );

    let registerTotal = money('0');
    for (const item of input.rows) {
      const row = wsRegister.addRow([]);
      setSafeText(row.getCell(1), item.expenseOn);
      setSafeText(row.getCell(2), item.employeeName);
      setSafeText(row.getCell(3), item.departmentName);
      setSafeText(row.getCell(4), item.branchName);
      setSafeText(row.getCell(5), catLabels[item.category]);
      setSafeText(row.getCell(6), item.vendorName);
      setSafeText(row.getCell(7), item.invoiceNumber);
      setSafeText(row.getCell(8), item.hasVatInvoice ? (isVi ? 'Có' : 'Yes') : isVi ? 'Không' : 'No');
      setMoneyCell(row.getCell(9), item.amountVnd);
      setSafeText(row.getCell(10), statusLabels[item.status]);
      setSafeText(row.getCell(11), item.settlementMode ? settleLabels[item.settlementMode] : '');
      setSafeText(row.getCell(12), item.settlementMonth ?? '');
      setSafeText(row.getCell(13), item.settledAt ? item.settledAt.slice(0, 10) : '');
      setSafeText(
        row.getCell(14),
        item.duplicateWarning ? (isVi ? 'Cảnh báo' : 'Warning') : '',
      );
      setSafeText(
        row.getCell(15),
        item.missingVatInvoiceWarning ? (isVi ? 'Thiếu VAT' : 'Missing VAT') : '',
      );
      setSafeText(row.getCell(16), item.description);
      row.commit();
      registerTotal = registerTotal.plus(money(item.amountVnd));
    }

    const regTotalRow = wsRegister.addRow([]);
    setSafeText(regTotalRow.getCell(1), '');
    setSafeText(regTotalRow.getCell(2), isVi ? 'Tổng cộng' : 'Total');
    for (let c = 3; c <= 8; c += 1) {
      setSafeText(regTotalRow.getCell(c), '');
    }
    setMoneyCell(regTotalRow.getCell(9), normalizeStage6bMoney(registerTotal.toFixed()));
    for (let c = 10; c <= 16; c += 1) {
      setSafeText(regTotalRow.getCell(c), '');
    }
    regTotalRow.font = { bold: true };
    regTotalRow.commit();
    wsRegister.commit();

    // Sheet 3: Branch & Category Subtotals
    const wsSub = workbook.addWorksheet(
      (isVi ? '3. Chi nhánh & Nhóm chi' : '3. Branch & Category').slice(0, 31),
    );
    addTextRow(
      wsSub,
      isVi
        ? [
            'Chi nhánh',
            'Nhóm chi phí',
            'Số khoản',
            'Chờ duyệt (VND)',
            'Đã duyệt (VND)',
            'Hạn mức tháng (VND)',
            'Tỷ lệ sử dụng (%)',
            'Trạng thái hạn mức',
          ]
        : [
            'Branch',
            'Category',
            'Claims',
            'Pending (VND)',
            'Approved (VND)',
            'Monthly Soft Cap (VND)',
            'Utilization (%)',
            'Cap Status',
          ],
      true,
    );

    let subSubmitted = money('0');
    let subApproved = money('0');
    let subClaims = 0;
    for (const s of input.subtotals) {
      const row = wsSub.addRow([]);
      setSafeText(row.getCell(1), s.branchName);
      setSafeText(row.getCell(2), catLabels[s.category]);
      row.getCell(3).value = s.claimCount;
      row.getCell(3).numFmt = '#,##0';
      setMoneyCell(row.getCell(4), s.submittedVnd);
      setMoneyCell(row.getCell(5), s.approvedVnd);
      if (s.monthlySoftCapVnd !== null) {
        setMoneyCell(row.getCell(6), s.monthlySoftCapVnd);
      } else {
        setSafeText(row.getCell(6), '');
      }
      setSafeText(row.getCell(7), s.utilizationPct !== null ? `${s.utilizationPct}%` : '');
      const capStatus = s.exceeded
        ? isVi
          ? 'Vượt hạn mức'
          : 'Exceeded'
        : s.alert
          ? isVi
            ? 'Gần chạm trần'
            : 'Warning'
          : s.monthlySoftCapVnd !== null
            ? isVi
              ? 'Trong hạn mức'
              : 'Within cap'
            : '';
      setSafeText(row.getCell(8), capStatus);
      row.commit();
      subClaims += s.claimCount;
      subSubmitted = subSubmitted.plus(money(s.submittedVnd));
      subApproved = subApproved.plus(money(s.approvedVnd));
    }

    const subTotRow = wsSub.addRow([]);
    setSafeText(subTotRow.getCell(1), isVi ? 'Tổng cộng' : 'Total');
    setSafeText(subTotRow.getCell(2), '');
    subTotRow.getCell(3).value = subClaims;
    subTotRow.getCell(3).numFmt = '#,##0';
    setMoneyCell(subTotRow.getCell(4), normalizeStage6bMoney(subSubmitted.toFixed()));
    setMoneyCell(subTotRow.getCell(5), normalizeStage6bMoney(subApproved.toFixed()));
    setSafeText(subTotRow.getCell(6), '');
    setSafeText(subTotRow.getCell(7), '');
    setSafeText(subTotRow.getCell(8), '');
    subTotRow.font = { bold: true };
    subTotRow.commit();
    wsSub.commit();

    await workbook.commit();
  } catch (error) {
    sink.destroy();
    throw error;
  }

  await finished;
  return new Uint8Array(Buffer.concat(chunks));
}

/** Reads an exported staff expense register workbook for test assertions (sheet names, formula count, text cells). */
export async function inspectStaffExpenseRegisterWorkbook(
  bytes: Uint8Array,
): Promise<{ sheetNames: string[]; formulaCells: number; stringValues: string[] }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(bytes) as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);
  const sheetNames = wb.worksheets.map((ws) => ws.name);
  let formulaCells = 0;
  const stringValues: string[] = [];

  for (const ws of wb.worksheets) {
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        if (cell.type === ExcelJS.ValueType.Formula) {
          formulaCells += 1;
        }
        const v = cell.value;
        if (typeof v === 'string') {
          stringValues.push(v);
        } else if (v && typeof v === 'object' && 'formula' in v) {
          formulaCells += 1;
        }
      });
    });
  }

  return { sheetNames, formulaCells, stringValues };
}

export const staffExpenseExportXlsx = defineCommand({
  name: 'hr.staff_expense.export_xlsx',
  input: zHrStaffExpenseExportXlsxAsk,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [],
  handler: async (ctx, input): Promise<HrStaffExpenseExportXlsxResult> => {
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);

    const entityRow = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirst();
    const legalEntityName = entityRow?.name ?? legalEntityId;

    let query = ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim as c')
      .leftJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
      )
      .select([
        'c.id',
        'c.legal_entity_id',
        'c.employee_id',
        'e.display_name as employee_name',
        'e.erased_at as employee_erased_at',
        'c.department_id',
        'c.work_location_id',
        'c.category',
        'c.expense_on',
        'c.amount',
        'c.vendor_name',
        'c.invoice_number',
        'c.has_vat_invoice',
        'c.description',
        'c.receipt_filename',
        'c.receipt_mime_type',
        'c.receipt_size_bytes',
        'c.receipt_sha256',
        'c.ocr_suggested',
        'c.status',
        'c.settlement_mode',
        'c.settlement_month',
        'c.payroll_run_id',
        'c.finance_proposal_id',
        'c.settled_at',
        'c.reviewed_by',
        'c.reviewed_at',
        'c.decision_note',
        'c.created_by',
        'c.created_at',
        'c.updated_at',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.legal_entity_id', '=', legalEntityId)
      .orderBy('c.expense_on', 'desc')
      .orderBy('c.created_at', 'desc')
      .limit(2001);

    if (input.workLocationId !== undefined) {
      query = query.where('c.work_location_id', '=', input.workLocationId);
    }
    if (input.category !== undefined) {
      query = query.where('c.category', '=', input.category);
    }
    if (input.status !== undefined) {
      query = query.where('c.status', '=', input.status);
    }
    const monthRange = input.month !== undefined ? monthDateRange(input.month) : null;
    if (monthRange !== null) {
      query = query
        .where('c.expense_on', '>=', monthRange.start)
        .where('c.expense_on', '<', monthRange.nextStart);
    }

    const rawClaims = (await query.execute()) as unknown as RawClaimRow[];
    if (rawClaims.length > 2000) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Số lượng khoản chi vượt giới hạn xuất 2.000 dòng; vui lòng thu hẹp bộ lọc theo tháng, chi nhánh hoặc trạng thái',
      );
    }

    type MonthlyCapSpendRow = {
      legal_entity_id: string;
      work_location_id: string | null;
      category: HrStaffExpenseCategoryValue;
      status: HrStaffExpenseStatusValue;
      amount: string | null;
    };

    const loadMonthlyCapSpend = (): Promise<MonthlyCapSpendRow[]> => {
      if (monthRange === null) return Promise.resolve([]);
      let capQuery = ctx.trx
        .selectFrom('ludy_hr.staff_expense_claim as c')
        .select([
          'c.legal_entity_id',
          'c.work_location_id',
          'c.category',
          'c.status',
          sql<string>`pg_catalog.sum(c.amount)::text`.as('amount'),
        ])
        .where('c.org_id', '=', ctx.orgId)
        .where('c.legal_entity_id', '=', legalEntityId)
        .where('c.expense_on', '>=', monthRange.start)
        .where('c.expense_on', '<', monthRange.nextStart)
        .where('c.status', 'in', ['submitted', 'approved'])
        .groupBy(['c.legal_entity_id', 'c.work_location_id', 'c.category', 'c.status']);
      if (input.workLocationId !== undefined) {
        capQuery = capQuery.where('c.work_location_id', '=', input.workLocationId);
      }
      return capQuery.execute() as Promise<MonthlyCapSpendRow[]>;
    };

    const [policyRows, deptNames, locationLabels, dupMap, capSpendRows] = await Promise.all([
      loadActivePolicyRows(ctx.trx, ctx.orgId, [legalEntityId]),
      loadDepartmentNameMap(
        ctx.trx,
        ctx.orgId,
        [...new Set(rawClaims.map((r) => r.department_id).filter((id): id is string => id !== null))],
      ),
      loadWorkLocationLabels(
        ctx.trx,
        ctx.orgId,
        rawClaims.map((r) => r.work_location_id),
      ),
      loadCrossTableDuplicateInfos(
        ctx.trx,
        ctx.orgId,
        rawClaims.map((r) => ({
          id: r.id,
          status: r.status,
          vendorName: r.vendor_name,
          invoiceNumber: r.invoice_number,
          amount: r.amount,
          expenseOn: r.expense_on,
          receiptSha256: r.receipt_sha256,
        })),
      ),
      loadMonthlyCapSpend(),
    ]);

    // Monthly soft-cap alerts only apply when scoped to a single calendar month so multi-month exports
    // do not compare multi-month sums against a single-month cap, and always aggregate both submitted
    // and approved spend independent of any `status`/`category` export filter.
    const softCapBuckets =
      monthRange !== null
        ? computeMonthlySoftCapBuckets({
            claims: capSpendRows.map((r) => ({
              legal_entity_id: r.legal_entity_id,
              work_location_id: r.work_location_id,
              category: r.category,
              status: r.status,
              amount: r.amount ?? '0',
            })),
            policies: policyRows,
            scope: 'org',
            managedLocationIds: new Set<string>(),
            filterWorkLocationId: input.workLocationId,
          })
        : [];
    const capByKey = new Map(
      softCapBuckets.map((b) => [`${b.workLocationId ?? '__entity__'}|${b.category}`, b]),
    );

    const isVi = input.lang === 'vi';
    const unassignedBranch = isVi ? 'Chưa gắn chi nhánh' : 'Unassigned branch';
    let submittedCount = 0;
    let approvedCount = 0;
    let approvedUnsettledCount = 0;
    let settledPayrollCount = 0;
    let settledVoucherCount = 0;
    let totalSubmitted = money('0');
    let totalApproved = money('0');
    let duplicateCount = 0;
    let missingVatCount = 0;

    const branchKeys = new Set<string>();
    const categoryKeys = new Set<HrStaffExpenseCategoryValue>();
    const subtotalMap = new Map<
      string,
      {
        workLocationId: string | null;
        branchName: string;
        category: HrStaffExpenseCategoryValue;
        claimCount: number;
        submitted: ReturnType<typeof money>;
        approved: ReturnType<typeof money>;
      }
    >();

    const exportRows: StaffExpenseExportRow[] = rawClaims.map((row) => {
      const amtNorm = normalizeStage6bMoney(row.amount);
      const amt = money(amtNorm);
      const branchName = row.work_location_id
        ? (locationLabels.get(row.work_location_id)?.name ?? unassignedBranch)
        : unassignedBranch;
      const departmentName = row.department_id ? (deptNames.get(row.department_id)?.name ?? '') : '';
      const employeeName =
        row.employee_erased_at !== null || !row.employee_name ? HR_ERASED_NAME : row.employee_name;

      const dup = dupMap.get(row.id);
      const duplicateWarning = dup?.duplicateWarning === true;
      if (duplicateWarning) duplicateCount += 1;

      const effPolicy = resolveEffectivePolicyFromRows(
        policyRows,
        row.legal_entity_id,
        row.category,
        row.work_location_id,
      );
      const isActiveForVat = row.status === 'submitted' || row.status === 'approved';
      const hasInvoiceNumber = (row.invoice_number ?? '').trim().length > 0;
      const missingVatInvoiceWarning =
        isActiveForVat &&
        (!row.has_vat_invoice || !hasInvoiceNumber) &&
        amt.gte(money(effPolicy.vatInvoiceThresholdVnd));
      if (missingVatInvoiceWarning) missingVatCount += 1;

      if (row.status === 'submitted') {
        submittedCount += 1;
        totalSubmitted = totalSubmitted.plus(amt);
      } else if (row.status === 'approved') {
        approvedCount += 1;
        totalApproved = totalApproved.plus(amt);
        if (row.settlement_mode === 'payroll_reimbursement') settledPayrollCount += 1;
        else if (row.settlement_mode === 'finance_voucher') settledVoucherCount += 1;
        else approvedUnsettledCount += 1;
      }

      branchKeys.add(row.work_location_id ?? '__unassigned__');
      categoryKeys.add(row.category);

      const subKey = `${row.work_location_id ?? '__unassigned__'}|${row.category}`;
      let sub = subtotalMap.get(subKey);
      if (!sub) {
        sub = {
          workLocationId: row.work_location_id,
          branchName,
          category: row.category,
          claimCount: 0,
          submitted: money('0'),
          approved: money('0'),
        };
        subtotalMap.set(subKey, sub);
      }
      sub.claimCount += 1;
      if (row.status === 'submitted') sub.submitted = sub.submitted.plus(amt);
      if (row.status === 'approved') sub.approved = sub.approved.plus(amt);

      return {
        expenseOn: iso(row.expense_on),
        employeeName,
        departmentName,
        branchName,
        category: row.category,
        vendorName: row.vendor_name ?? '',
        invoiceNumber: row.invoice_number ?? '',
        hasVatInvoice: row.has_vat_invoice,
        amountVnd: amtNorm,
        status: row.status,
        settlementMode: row.settlement_mode,
        settlementMonth: row.settlement_month,
        settledAt: isoTimestamp(row.settled_at),
        duplicateWarning,
        missingVatInvoiceWarning,
        description: row.description ?? '',
      };
    });

    const subtotals: StaffExpenseSubtotalRow[] = [...subtotalMap.values()]
      .sort((a, b) => a.branchName.localeCompare(b.branchName) || a.category.localeCompare(b.category))
      .map((s) => {
        const cap =
          (s.workLocationId ? capByKey.get(`${s.workLocationId}|${s.category}`) : undefined) ??
          capByKey.get(`__entity__|${s.category}`);
        return {
          branchName: s.branchName,
          category: s.category,
          claimCount: s.claimCount,
          submittedVnd: normalizeStage6bMoney(s.submitted.toFixed()),
          approvedVnd: normalizeStage6bMoney(s.approved.toFixed()),
          monthlySoftCapVnd: cap?.monthlySoftCapVnd ?? null,
          utilizationPct: cap?.utilizationPct ?? null,
          exceeded: cap?.exceeded ?? false,
          alert: cap?.alert ?? false,
        };
      });

    const totalApprovedVnd = normalizeStage6bMoney(totalApproved.toFixed());
    const softCapAlertCount = softCapBuckets.filter((b) => b.alert).length;

    const bytes = await buildStaffExpenseRegisterWorkbook({
      legalEntityName,
      month: input.month ?? null,
      lang: input.lang,
      summary: {
        claimCount: rawClaims.length,
        submittedCount,
        approvedCount,
        approvedUnsettledCount,
        settledPayrollCount,
        settledVoucherCount,
        totalSubmittedVnd: normalizeStage6bMoney(totalSubmitted.toFixed()),
        totalApprovedVnd,
        duplicateCount,
        missingVatCount,
        softCapAlertCount,
      },
      rows: exportRows,
      subtotals,
    });

    const periodTag = input.month ?? 'all';
    const filename = `staff-expenses-${periodTag}.xlsx`;
    const sha256 = sha256Hex(bytes);

    // Strictly zero raw VND, zero merchant names, and zero employee PII in audit_event.
    ctx.audit({
      legalEntityId,
      month: input.month ?? null,
      workLocationId: input.workLocationId ?? null,
      category: input.category ?? null,
      status: input.status ?? null,
      claimCount: rawClaims.length,
      branchCount: branchKeys.size,
      categoryCount: categoryKeys.size,
    });

    return {
      filename,
      mimeType: XLSX_MIME,
      base64: Buffer.from(bytes).toString('base64'),
      sha256,
      claimCount: rawClaims.length,
      branchCount: branchKeys.size,
      categoryCount: categoryKeys.size,
      totalApprovedVnd,
    };
  },
});

export const hrStaffExpenseXlsxCommands = [staffExpenseExportXlsx];
