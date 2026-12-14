// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 27 (S27-2, #8651): Atomic Settle-and-Close (`hr.offboarding.settle_and_close`) &
// 1-Click 4-Sheet Offboarding Pack `.xlsx` (`hr.payroll.offboarding_pack.summary`, `hr.payroll.offboarding_pack.export`).
// Zero new DB tables, zero cross-module SQL, zero AI calls. Enforces MANAGERS + hr.payroll.run + ctx_le_scope() +
// HR_DECLARATION_MAX_PEOPLE, never opens sealed CCCD/MST/BHXH tokens, omits raw certificate_03_ref from .xlsx,
// acquires sorted employee erasure advisory locks before FOR UPDATE, and writes zero-PII audit rows.
import { createHash, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  HR_DECLARATION_MAX_PEOPLE,
  HR_ERASED_NAME,
  vietnamToday,
  zHrOffboardingPackAsk,
  zHrOffboardingSettleAndCloseAsk,
  zHrPayrollInputs,
  type HrOffboardingD02DecreaseRow,
  type HrOffboardingPackAsk,
  type HrOffboardingPackEmployeePreview,
  type HrOffboardingPackExportResult,
  type HrOffboardingPackSummary,
  type HrOffboardingSettleAndCloseAsk,
  type HrOffboardingSettleAndCloseEmployeeResult,
  type HrOffboardingSettleAndCloseResult,
  type HrPitAuthorizationStatus,
  type HrSeveranceTerminationReason,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import {
  LEAVE_ENTRY_KINDS,
  countCompletedCalendarMonths,
  money,
  toMoney,
  type DecimalValue,
  type LeaveEntry,
} from '@ludy/l10n-vn';
import {
  DECLARATION_NOT_SENT,
  DECLARATION_NOTICE,
  buildD02LtListing,
  type DeclarationBreakdown,
  type DeclarationContractTerm,
  type DeclarationContractType,
  type DeclarationDocument,
  type DeclarationEmployer,
  type DeclarationLine,
  type DeclarationPerson,
} from './declarations.ts';
import { neutralizeSpreadsheetCell } from './employee-bulk-io.ts';
import { assertLegalEntityAllowed, legalEntityScopeSql, userOf } from './employees.ts';
import { resolveScopedEntity } from './executive-dashboard.ts';
import { setCountCell, setMoneyCell, writeDeclarationBanner, writeDeclarationTable } from './filing-pack-xlsx.ts';
import { isoDate as iso, monthEnd, monthStart, previousMonth, termsInForceForMonth } from './payroll-dates.ts';
import { figuresOf, parseInputs } from './payroll-run.ts';
import {
  allocateSequential03TncnRef,
  computeOffboardingSettlementFromData,
  createSequential03TncnAllocator,
  formatSettlementSnapshotNote,
  loadFrozenPayLinesByEmployee,
  loadOpenSalaryAdvancesByEmployee,
  lockPitCert03Allocation,
  parseSettlementSnapshotNote,
  resolveDraftPayLinePerson,
  safeParsePayrollInputs,
  type FrozenPayLine,
} from './stage8d.ts';

export { allocateSequential03TncnRef };

type StrictLeaveRow = { month: string; kind: LeaveEntry['kind']; days: string; approved: boolean };

type PackEmpDbRow = {
  id: string;
  display_name: string;
  birth_date: Date | string | null;
  job_title: string | null;
  department_id: string | null;
  status: string;
  ended_on: Date | string | null;
  erased_at: Date | string | null;
  finalization_authorized_years: number[];
};

type PackPersonMetaRow = Omit<PackEmpDbRow, 'department_id'> & { department_name: string | null };
type PackDeptRow = { id: string; name: string };
type PackCountRow = { employee_id: string; n: string };

async function loadPendingTimesheetCountsByEmployee(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entityId: string,
  employeeIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (employeeIds.length === 0) return counts;
  const openPeriods: Array<{ id: string }> = await ctx.trx
    .selectFrom('ludy_hr.timesheet_period')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entityId)
    .where('status', '!=', 'locked')
    .execute();
  if (openPeriods.length === 0) return counts;
  const rows: PackCountRow[] = await ctx.trx
    .selectFrom('ludy_hr.timesheet_confirmation')
    .select(['employee_id', sql<string>`count(*)`.as('n')])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entityId)
    .where('period_id', 'in', openPeriods.map((p) => p.id))
    .where('employee_id', 'in', [...employeeIds])
    .where('status', 'in', ['pending', 'disputed'])
    .groupBy('employee_id')
    .execute();
  for (const r of rows) {
    counts.set(r.employee_id, Number(r.n));
  }
  return counts;
}

const isLeaveEntryKind = (kind: string): kind is LeaveEntry['kind'] =>
  (LEAVE_ENTRY_KINDS as readonly string[]).includes(kind);

/** Ensures a draft payroll line is not refused before recomputing final settlement figures. */
export function assertDraftSettlementPayLineCalculable(status: string): void {
  if (status === 'refused') {
    throw new DomainError(
      'HR_OFFBOARDING_PAYROLL_LINE_NOT_CALCULATED',
      409,
      'Dòng lương nháp của nhân viên chưa ở trạng thái đã tính hợp lệ để chốt quyết toán',
    );
  }
}

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const APPROVED_STATUSES = ['approved', 'paid', 'closed'] as const;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' as const;
const EXCEL_TEXT_FMT = '@';

const SEALED_OFFBOARDING_NOTICE =
  'Gói hồ sơ nghỉ việc 1 chạm giữ nguyên trạng thái niêm phong cho số CCCD, mã số thuế, số sổ BHXH và không xuất mã chứng từ 03/TNCN thô trong tệp Excel.';

const PIT_AUTH_LABEL: Readonly<Record<string, string>> = {
  not_requested: 'Chưa gửi ủy quyền 08/UQ',
  pending_employee: 'Đã cam kết (chờ ký 08/UQ)',
  pending_sign: 'Đang chờ ký số 08/UQ',
  authorized: 'Đã ủy quyền quyết toán (08/UQ)',
  declined: 'Từ chối ủy quyền (tự quyết toán)',
  not_applicable: 'Tự quyết toán (không ủy quyền)',
};

/** Neutralizes spreadsheet formula prefixes and replaces em/en dashes with ASCII hyphens. */
export function sanitizeOffboardingText(value: string): string {
  return neutralizeSpreadsheetCell(value.replace(/\u2014/g, '-').replace(/\u2013/g, '-'));
}

function setSafeOffboardingText(cell: ExcelJS.Cell, value: string): void {
  cell.value = sanitizeOffboardingText(value);
  cell.numFmt = EXCEL_TEXT_FMT;
}

function addOffboardingTextRow(ws: ExcelJS.Worksheet, values: readonly string[], bold = false): void {
  const row = ws.addRow([]);
  values.forEach((v, idx) => setSafeOffboardingText(row.getCell(idx + 1), v));
  if (bold) row.font = { bold: true };
  row.commit();
}

function writeDocNotes(ws: ExcelJS.Worksheet, notes: readonly string[]): void {
  addOffboardingTextRow(ws, []);
  addOffboardingTextRow(ws, ['Ghi chú'], true);
  for (const note of notes) {
    addOffboardingTextRow(ws, [note]);
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function declarationBreakdownOf(raw: unknown, kind: string): DeclarationBreakdown | null {
  if (raw === null || raw === undefined || kind === 'adjustment') return null;
  const parsed = parseJsonObject(raw) as DeclarationBreakdown | null;
  if (!parsed?.insurance?.funds || !parsed?.tax) return null;
  return {
    insurance: {
      suspended: parsed.insurance.suspended,
      funds: parsed.insurance.funds.map((f) => ({
        fund: f.fund,
        wage: f.wage,
        employee: f.employee,
        employer: f.employer,
      })),
    },
    tax: parsed.tax,
  };
}

export interface BlockerCounts {
  unreturnedAssetsCount: number;
  pendingTasksCount: number;
  openSalaryAdvancesCount: number;
  pendingLeaveRequestsCount: number;
  pendingAttendanceCorrectionsCount: number;
  unconfirmedTimesheetsCount: number;
}

export interface BlockerEvaluation {
  blocked: boolean;
  errorCode: 'HR_UNRETURNED_ASSETS' | 'HR_OFFBOARDING_INCOMPLETE' | null;
  message: string | null;
}

/** Evaluates offboarding/termination blockers deterministically; returns 409 error code unless overrideNote is provided. */
export function evaluateOffboardingBlockers(
  counts: BlockerCounts,
  overrideNote: string | null | undefined,
  assetLabelSummary = '',
): BlockerEvaluation {
  const overrideText = overrideNote?.trim() ?? '';
  const hasAnyBlocker =
    counts.unreturnedAssetsCount > 0 ||
    counts.pendingTasksCount > 0 ||
    counts.openSalaryAdvancesCount > 0 ||
    counts.pendingLeaveRequestsCount > 0 ||
    counts.pendingAttendanceCorrectionsCount > 0 ||
    counts.unconfirmedTimesheetsCount > 0;

  if (!hasAnyBlocker || overrideText.length > 0) {
    return { blocked: false, errorCode: null, message: null };
  }

  if (counts.unreturnedAssetsCount > 0) {
    const detail = assetLabelSummary ? ` (${assetLabelSummary})` : '';
    return {
      blocked: true,
      errorCode: 'HR_UNRETURNED_ASSETS',
      message: `Nhân viên còn ${counts.unreturnedAssetsCount} tài sản chưa thu hồi${detail}. Hãy thu hồi hoặc nhập ghi chú ngoại lệ trước khi chốt nghỉ việc.`,
    };
  }

  const reasons: string[] = [];
  if (counts.pendingTasksCount > 0) reasons.push(`${counts.pendingTasksCount} hạng mục bàn giao`);
  if (counts.openSalaryAdvancesCount > 0) reasons.push(`${counts.openSalaryAdvancesCount} khoản tạm ứng chưa trừ lương`);
  if (counts.pendingLeaveRequestsCount > 0) reasons.push(`${counts.pendingLeaveRequestsCount} đơn nghỉ phép chờ duyệt`);
  if (counts.pendingAttendanceCorrectionsCount > 0) {
    reasons.push(`${counts.pendingAttendanceCorrectionsCount} yêu cầu sửa công chờ duyệt`);
  }
  if (counts.unconfirmedTimesheetsCount > 0) {
    reasons.push(`${counts.unconfirmedTimesheetsCount} bảng chấm công chưa xác nhận`);
  }

  return {
    blocked: true,
    errorCode: 'HR_OFFBOARDING_INCOMPLETE',
    message: `Còn ${reasons.join(', ')} chưa hoàn tất. Hãy xử lý hết hoặc nhập ghi chú xác nhận ngoại lệ.`,
  };
}

/** Sequential 03/TNCN reference allocator is shared via stage8d.ts (`allocateSequential03TncnRef`). */

export interface OffboardingPackEmployeeExportRow {
  preview: HrOffboardingPackEmployeePreview;
  baseWage: string;
  taxableIncome: string;
  advanceDeductionInPayroll: string;
  unreturnedAssetLabels: string[];
  note: string;
}

export interface BuildOffboardingPackWorkbookInput {
  summary: HrOffboardingPackSummary;
  employer: DeclarationEmployer;
  employeeRows: readonly OffboardingPackEmployeeExportRow[];
  d02DecreaseDoc: DeclarationDocument;
  sealedNotice?: string | undefined;
  brand?: string | undefined;
}

/** Builds a formula-injection-safe 4-sheet Excel (.xlsx) workbook for the 1-Click Offboarding Pack. */
export async function buildOffboardingPackWorkbook(
  input: BuildOffboardingPackWorkbookInput,
): Promise<Uint8Array> {
  const {
    summary,
    employer,
    employeeRows,
    d02DecreaseDoc,
    sealedNotice = SEALED_OFFBOARDING_NOTICE,
    brand = 'Ludy',
  } = input;

  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (chunk: Buffer) => chunks.push(chunk));
  const finished = new Promise<void>((resolve, reject) => {
    sink.once('end', resolve);
    sink.once('error', reject);
  });
  finished.catch(() => undefined);

  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: sink,
    useStyles: true,
    useSharedStrings: false,
  });
  workbook.creator = brand;
  workbook.lastModifiedBy = brand;

  try {
    // Sheet 1: Tong hop nghi viec
    const wsSummary = workbook.addWorksheet('Tong hop nghi viec');
    addOffboardingTextRow(wsSummary, [DECLARATION_NOTICE.toUpperCase()], true);
    addOffboardingTextRow(wsSummary, [`GÓI HỒ SƠ NGHỈ VIỆC THÁNG ${summary.month} - TỔNG HỢP QUYẾT TOÁN`], true);
    addOffboardingTextRow(wsSummary, [DECLARATION_NOT_SENT]);
    addOffboardingTextRow(wsSummary, ['Đơn vị', employer.name]);
    addOffboardingTextRow(wsSummary, ['Mã số thuế', employer.taxCode ?? '']);
    addOffboardingTextRow(wsSummary, ['Địa chỉ', employer.address ?? '']);
    addOffboardingTextRow(wsSummary, ['Tháng tổng hợp', summary.month]);
    addOffboardingTextRow(wsSummary, []);

    addOffboardingTextRow(wsSummary, ['1. Tổng hợp nhân sự và chứng từ nghỉ việc'], true);
    addOffboardingTextRow(wsSummary, ['Chỉ tiêu', 'Số lượng'], true);

    const writeCountRow = (label: string, val: number): void => {
      const row = wsSummary.addRow([]);
      setSafeOffboardingText(row.getCell(1), label);
      setCountCell(row.getCell(2), String(val));
      row.commit();
    };

    writeCountRow('Tổng nhân sự nghỉ việc / đang bàn giao trong tháng', summary.totalDepartingCount);
    writeCountRow('Nhân sự đã chốt & đóng hồ sơ (không còn vướng mắc)', summary.settledCount);
    writeCountRow('Nhân sự còn vướng mắc (tài sản, đầu việc, tạm ứng, công)', summary.blockedCount);
    writeCountRow('Nhân sự sẵn sàng chốt ngay', summary.readyToCloseCount);
    writeCountRow('Chứng từ khấu trừ thuế 03/TNCN đã cấp', summary.certificate03IssuedCount);
    writeCountRow('Số dòng báo giảm BHXH D02-LT (Giảm lao động)', summary.d02DecreaseCount);

    addOffboardingTextRow(wsSummary, []);
    addOffboardingTextRow(wsSummary, ['2. Tổng hợp giá trị quyết toán cuối kỳ (VND)'], true);
    addOffboardingTextRow(wsSummary, ['Chỉ tiêu', 'Số tiền (VND)'], true);

    const writeMoneyRow = (label: string, amount: string): void => {
      const row = wsSummary.addRow([]);
      setSafeOffboardingText(row.getCell(1), label);
      setMoneyCell(row.getCell(2), amount);
      row.commit();
    };

    writeMoneyRow('Tổng lương thực nhận cuối kỳ (Net bảng lương)', summary.totalFinalPayNet);
    writeMoneyRow('Tổng tiền phép năm chưa nghỉ dự kiến', summary.totalUnusedLeavePayout);
    writeMoneyRow('Tổng trợ cấp thôi việc dự kiến', summary.totalSeverance);
    writeMoneyRow('Tổng tạm ứng lương cần thu hồi / đối trừ', summary.totalAdvanceClawback);
    writeMoneyRow('Tổng dự kiến quyết toán bổ sung (Phép + Trợ cấp)', summary.totalEstimatedSettlement);

    addOffboardingTextRow(wsSummary, []);
    addOffboardingTextRow(wsSummary, ['Lưu ý'], true);
    addOffboardingTextRow(wsSummary, [sealedNotice]);
    for (const warning of summary.warnings) {
      addOffboardingTextRow(wsSummary, [warning]);
    }
    wsSummary.commit();

    // Sheet 2: Quyet toan luong-phep-ung
    const wsSettlement = workbook.addWorksheet('Quyet toan luong-phep-ung');
    addOffboardingTextRow(wsSettlement, [DECLARATION_NOTICE.toUpperCase()], true);
    addOffboardingTextRow(
      wsSettlement,
      [`CHI TIẾT QUYẾT TOÁN LƯƠNG, PHÉP NĂM, TRỢ CẤP VÀ TẠM ỨNG THÁNG ${summary.month}`],
      true,
    );
    addOffboardingTextRow(wsSettlement, [DECLARATION_NOT_SENT]);
    addOffboardingTextRow(wsSettlement, ['Đơn vị', employer.name]);
    addOffboardingTextRow(wsSettlement, ['Tháng', summary.month]);
    addOffboardingTextRow(wsSettlement, []);
    addOffboardingTextRow(
      wsSettlement,
      [
        'STT',
        'Họ và tên nhân viên',
        'Phòng ban',
        'Ngày nghỉ việc',
        'Trạng thái hồ sơ',
        'Lương hợp đồng',
        'Lương Gross kỳ',
        'Thuế TNCN kỳ',
        'Lương Net bảng lương',
        'Phép tồn (ngày)',
        'Tiền phép chưa nghỉ',
        'Trợ cấp thôi việc',
        'Tạm ứng cần thu hồi',
        'Tổng quyết toán (Phép + Trợ cấp)',
        'Ghi chú',
      ],
      true,
    );

    employeeRows.forEach((item, index) => {
      const p = item.preview;
      const row = wsSettlement.addRow([]);
      const displayName = p.erased ? HR_ERASED_NAME : p.displayName;
      const statusLabel = p.erased
        ? 'Đã xóa theo PDPL'
        : p.employeeStatus === 'ended' && !p.blocked
          ? 'Đã chốt & đóng'
          : p.blocked
            ? 'Còn vướng mắc'
            : 'Sẵn sàng chốt';
      const clawbackTotal = toMoney(
        money(p.openSalaryAdvanceAmount).plus(money(item.advanceDeductionInPayroll)),
      );

      setCountCell(row.getCell(1), String(index + 1));
      setSafeOffboardingText(row.getCell(2), displayName);
      setSafeOffboardingText(row.getCell(3), p.erased ? '' : (p.departmentName ?? ''));
      setSafeOffboardingText(row.getCell(4), p.endedOn ?? '');
      setSafeOffboardingText(row.getCell(5), statusLabel);
      setMoneyCell(row.getCell(6), p.erased ? '0' : item.baseWage);
      setMoneyCell(row.getCell(7), p.payrollGross);
      setMoneyCell(row.getCell(8), p.payrollPit);
      setMoneyCell(row.getCell(9), p.payrollNet);
      setSafeOffboardingText(row.getCell(10), p.unusedLeaveDays);
      setMoneyCell(row.getCell(11), p.estimatedLeavePayoutAmount);
      setMoneyCell(row.getCell(12), p.severanceAmount);
      setMoneyCell(row.getCell(13), clawbackTotal);
      setMoneyCell(row.getCell(14), p.totalSettlementAmount);
      setSafeOffboardingText(row.getCell(15), item.note);
      row.commit();
    });

    writeDocNotes(wsSettlement, [sealedNotice]);
    wsSettlement.commit();

    // Sheet 3: Bao giam D02-LT
    const wsD02 = workbook.addWorksheet('Bao giam D02-LT');
    writeDeclarationBanner(wsD02, d02DecreaseDoc);
    addOffboardingTextRow(wsD02, []);
    for (const sheet of d02DecreaseDoc.sheets) {
      writeDeclarationTable(wsD02, sheet, false);
    }
    writeDocNotes(wsD02, d02DecreaseDoc.notes);
    wsD02.commit();

    // Sheet 4: 03-TNCN & Tai san (never exposes raw certificate_03_ref or sealed IDs)
    const wsAssetsCert = workbook.addWorksheet('03-TNCN & Tai san');
    addOffboardingTextRow(wsAssetsCert, [DECLARATION_NOTICE.toUpperCase()], true);
    addOffboardingTextRow(
      wsAssetsCert,
      [`CHỨNG TỪ KHẤU TRỪ THUẾ 03/TNCN, BÀN GIAO TÀI SẢN VÀ TẠM ỨNG THÁNG ${summary.month}`],
      true,
    );
    addOffboardingTextRow(wsAssetsCert, [DECLARATION_NOT_SENT]);
    addOffboardingTextRow(wsAssetsCert, ['Đơn vị', employer.name]);
    addOffboardingTextRow(wsAssetsCert, ['Tháng', summary.month]);
    addOffboardingTextRow(wsAssetsCert, []);
    addOffboardingTextRow(
      wsAssetsCert,
      [
        'STT',
        'Họ và tên nhân viên',
        'Trạng thái ủy quyền 08/UQ',
        'Trạng thái chứng từ 03/TNCN',
        'Thu nhập chịu thuế kỳ',
        'Thuế TNCN đã khấu trừ kỳ',
        'Tài sản chưa thu hồi',
        'Đầu mục bàn giao chờ',
        'Đầu mục bàn giao đã xong',
        'Số khoản tạm ứng mở',
        'Số tiền tạm ứng mở',
        'Nghỉ phép / Sửa công / Bảng công chờ',
        'Ghi chú',
      ],
      true,
    );

    employeeRows.forEach((item, index) => {
      const p = item.preview;
      const row = wsAssetsCert.addRow([]);
      const displayName = p.erased ? HR_ERASED_NAME : p.displayName;
      const authLabel = p.pitAuthorizationStatus
        ? (PIT_AUTH_LABEL[p.pitAuthorizationStatus] ?? p.pitAuthorizationStatus)
        : 'Chưa lập hồ sơ quyết toán';
      const certLabel =
        p.pitAuthorizationStatus === 'authorized'
          ? 'Không cần (đã ủy quyền 08/UQ)'
          : p.certificate03Issued
            ? 'Đã cấp 03/TNCN'
            : 'Chưa cấp';
      const assetCell = p.erased
        ? '0'
        : p.unreturnedAssetsCount > 0 && item.unreturnedAssetLabels.length > 0
          ? `${p.unreturnedAssetsCount} (${item.unreturnedAssetLabels.join(', ')})`
          : String(p.unreturnedAssetsCount);
      const timeBlockers =
        p.pendingLeaveRequestsCount + p.pendingAttendanceCorrectionsCount + p.unconfirmedTimesheetsCount;

      setCountCell(row.getCell(1), String(index + 1));
      setSafeOffboardingText(row.getCell(2), displayName);
      setSafeOffboardingText(row.getCell(3), authLabel);
      setSafeOffboardingText(row.getCell(4), certLabel);
      setMoneyCell(row.getCell(5), item.taxableIncome);
      setMoneyCell(row.getCell(6), p.payrollPit);
      setSafeOffboardingText(row.getCell(7), assetCell);
      setCountCell(row.getCell(8), String(p.pendingTasksCount));
      setCountCell(row.getCell(9), String(p.completedOrWaivedTasksCount));
      setCountCell(row.getCell(10), String(p.openSalaryAdvancesCount));
      setMoneyCell(row.getCell(11), p.openSalaryAdvanceAmount);
      setCountCell(row.getCell(12), String(timeBlockers));
      setSafeOffboardingText(row.getCell(13), item.note);
      row.commit();
    });

    writeDocNotes(wsAssetsCert, [sealedNotice]);
    wsAssetsCert.commit();

    await workbook.commit();
  } catch (error) {
    sink.destroy();
    throw error;
  }

  await finished;
  return new Uint8Array(Buffer.concat(chunks));
}

async function loadEmployer(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
): Promise<{ entityId: string; employer: DeclarationEmployer }> {
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id', 'name', 'tax_code', 'is_default'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .where(legalEntityScopeSql('id'))
    .executeTakeFirst();
  if (!entityRow) {
    throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
  }
  const tenantAddress = entityRow.is_default
    ? ((
        await ctx.trx
          .selectFrom('ludy_kernel.tenant')
          .select('address')
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirst()
      )?.address ?? null)
    : null;
  return {
    entityId: entityRow.id,
    employer: {
      name: entityRow.name,
      taxCode: entityRow.tax_code,
      address: tenantAddress,
    },
  };
}

function buildD02DecreaseDocument(
  month: string,
  employer: DeclarationEmployer,
  fullDoc: DeclarationDocument,
  extraNote?: string,
): { doc: DeclarationDocument; decreaseRows: Array<Record<string, string>> } {
  const firstSheet = fullDoc.sheets[0];
  const decreaseRaw = (firstSheet?.rows ?? []).filter((r) => r.movement === 'Giảm lao động');
  const numbered = decreaseRaw.map((r, idx) => ({ ...r, seq: String(idx + 1) }));
  const notes = fullDoc.notes.includes(SEALED_OFFBOARDING_NOTICE)
    ? [...fullDoc.notes]
    : [...fullDoc.notes, SEALED_OFFBOARDING_NOTICE];
  if (extraNote && !notes.includes(extraNote)) {
    notes.push(extraNote);
  }
  if (numbered.length === 0) {
    const emptyMsg = `Chưa có dòng báo giảm lao động (D02-LT) trong tháng ${month} hoặc chưa có kỳ lương đóng BHXH đã duyệt.`;
    if (!notes.includes(emptyMsg)) notes.push(emptyMsg);
  }
  const decreaseSheet = firstSheet
    ? {
        ...firstSheet,
        title: `D02-LT Báo giảm lao động tháng ${month}`,
        rows: numbered,
      }
    : {
        name: 'D02-LT',
        title: `D02-LT Báo giảm lao động tháng ${month}`,
        columns: [],
        rows: numbered,
      };
  return {
    doc: {
      ...fullDoc,
      title: `${DECLARATION_NOTICE} D02-LT Báo giảm tháng ${month}`,
      sheets: [decreaseSheet],
      notes,
    },
    decreaseRows: numbered,
  };
}

interface ComputedOffboardingPack {
  summary: HrOffboardingPackSummary;
  employer: DeclarationEmployer;
  employeeRows: OffboardingPackEmployeeExportRow[];
  d02DecreaseDoc: DeclarationDocument;
}

async function computeOffboardingPack(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  rawInput: HrOffboardingPackAsk,
  options: { requireReady: boolean },
): Promise<ComputedOffboardingPack> {
  const { month, legalEntityId: requestedEntityId } = zHrOffboardingPackAsk.parse(rawInput);
  const scoped = await resolveScopedEntity(ctx, requestedEntityId);
  await assertLegalEntityAllowed(ctx, scoped.id);
  const { entityId, employer } = await loadEmployer(ctx, scoped.id);

  const mStart = monthStart(month);
  const mEnd = monthEnd(month);
  const prevMonth = previousMonth(month);
  const taxYear = Number(month.slice(0, 4));
  const today = vietnamToday(new Date());

  // Identify departing employees for the month: ended_on in [mStart, mEnd], OR active with open/month-due offboarding tasks
  const [packDepts, endedInMonthEmps, taskCandidateRows]: [
    PackDeptRow[],
    PackEmpDbRow[],
    Array<{ employee_id: string }>,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.department')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityId)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select([
        'id',
        'display_name',
        'birth_date',
        'job_title',
        'department_id',
        'status',
        'ended_on',
        'erased_at',
        'finalization_authorized_years',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityId)
      .where('ended_on', '>=', mStart)
      .where('ended_on', '<=', mEnd)
      .where(legalEntityScopeSql('legal_entity_id'))
      .limit(HR_DECLARATION_MAX_PEOPLE + 1)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.offboarding_task')
      .select(['employee_id'])
      .distinct()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityId)
      .where('status', '!=', 'cancelled')
      .where((eb) =>
        eb.or([
          eb.and([eb('due_on', '>=', mStart), eb('due_on', '<=', mEnd)]),
          eb.and([eb('due_on', 'is', null), eb('status', '=', 'pending')]),
        ]),
      )
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute(),
  ]);

  const packDeptNameById = new Map(packDepts.map((d) => [d.id, d.name]));
  const withDeptName = (e: PackEmpDbRow): PackPersonMetaRow => ({
    id: e.id,
    display_name: e.display_name,
    birth_date: e.birth_date,
    job_title: e.job_title,
    department_name: e.department_id ? (packDeptNameById.get(e.department_id) ?? null) : null,
    status: e.status,
    ended_on: e.ended_on,
    erased_at: e.erased_at,
    finalization_authorized_years: e.finalization_authorized_years,
  });

  const departingMap = new Map<string, PackPersonMetaRow>();
  for (const e of endedInMonthEmps) departingMap.set(e.id, withDeptName(e));

  const extraActiveIds = taskCandidateRows
    .map((r) => r.employee_id)
    .filter((id) => !departingMap.has(id));

  if (extraActiveIds.length > 0) {
    if (departingMap.size + extraActiveIds.length > HR_DECLARATION_MAX_PEOPLE) {
      throw new DomainError(
        'EXPORT_TOO_LARGE',
        422,
        `Có hơn ${HR_DECLARATION_MAX_PEOPLE} người trong bảng kê này; không xuất được một lần`,
      );
    }
    const extraActiveEmps: PackEmpDbRow[] = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select([
        'id',
        'display_name',
        'birth_date',
        'job_title',
        'department_id',
        'status',
        'ended_on',
        'erased_at',
        'finalization_authorized_years',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityId)
      .where('id', 'in', extraActiveIds)
      .where('status', '=', 'active')
      .where('erased_at', 'is', null)
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute();
    for (const e of extraActiveEmps) {
      // Include active employees without an ended_on in another month
      if (e.ended_on === null || (iso(e.ended_on) >= mStart && iso(e.ended_on) <= mEnd)) {
        departingMap.set(e.id, withDeptName(e));
      }
    }
  }

  const departingIds = [...departingMap.keys()];
  if (departingIds.length > HR_DECLARATION_MAX_PEOPLE) {
    throw new DomainError(
      'EXPORT_TOO_LARGE',
      422,
      `Có hơn ${HR_DECLARATION_MAX_PEOPLE} người trong bảng kê này; không xuất được một lần`,
    );
  }

  // Load approved payroll runs for [month, prevMonth] for D02-LT + month draft/approved run for settlement preview
  const [runsForD02, monthAllRuns] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'month', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityId)
      .where('status', 'in', [...APPROVED_STATUSES])
      .where('month', 'in', [month, prevMonth])
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'month', 'status', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityId)
      .where('month', '=', month)
      .where(legalEntityScopeSql('legal_entity_id'))
      .orderBy(sql`CASE WHEN status IN ('approved', 'paid', 'closed') THEN 0 ELSE 1 END`, 'asc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
  ]);

  const monthOfD02Run = new Map(runsForD02.map((r) => [r.id, r.month]));
  const approvedMonthsSet = new Set(runsForD02.map((r) => r.month));

  const rawD02Lines =
    runsForD02.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_line')
          .select([
            'run_id',
            'employee_id',
            'kind',
            'adjusts_run_id',
            'gross',
            'employee_insurance',
            'employer_insurance',
            'union_fee',
            'taxable_income',
            'pit',
            'breakdown',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityId)
          .where('run_id', 'in', [...monthOfD02Run.keys()])
          .where('status', '=', 'calculated')
          .where(legalEntityScopeSql('legal_entity_id'))
          .execute();

  const adjustedRunIds = [...new Set(rawD02Lines.flatMap((r) => (r.adjusts_run_id ? [r.adjusts_run_id] : [])))];
  const adjustedMonths = new Map<string, string>();
  if (adjustedRunIds.length > 0) {
    const adjustedRuns = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'month'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', adjustedRunIds)
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute();
    for (const r of adjustedRuns) adjustedMonths.set(r.id, r.month);
  }

  const d02Lines: DeclarationLine[] = rawD02Lines.map((r) => ({
    month: monthOfD02Run.get(r.run_id) as string,
    employeeId: r.employee_id,
    kind: r.kind as 'pay' | 'adjustment',
    gross: String(r.gross ?? '0'),
    employeeInsurance: String(r.employee_insurance ?? '0'),
    employerInsurance: String(r.employer_insurance ?? '0'),
    unionFee: String(r.union_fee ?? '0'),
    taxableIncome: String(r.taxable_income ?? '0'),
    pit: String(r.pit ?? '0'),
    breakdown: declarationBreakdownOf(r.breakdown, r.kind),
    adjustsMonth: r.adjusts_run_id ? (adjustedMonths.get(r.adjusts_run_id) ?? null) : null,
  }));

  const allD02EmployeeIds = [...new Set([...departingIds, ...d02Lines.map((l) => l.employeeId)])];
  if (allD02EmployeeIds.length > HR_DECLARATION_MAX_PEOPLE) {
    throw new DomainError(
      'EXPORT_TOO_LARGE',
      422,
      `Có hơn ${HR_DECLARATION_MAX_PEOPLE} người trong bảng kê này; không xuất được một lần`,
    );
  }

  // Never select or open sealed columns; query only display metadata
  const extraD02Ids = allD02EmployeeIds.filter((id) => !departingMap.has(id));
  const extraD02Emps: PackEmpDbRow[] =
    extraD02Ids.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_employee')
          .select([
            'id',
            'display_name',
            'birth_date',
            'job_title',
            'department_id',
            'status',
            'ended_on',
            'erased_at',
            'finalization_authorized_years',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityId)
          .where('id', 'in', extraD02Ids)
          .where(legalEntityScopeSql('legal_entity_id'))
          .execute();

  const allPersonMap = new Map(departingMap);
  for (const e of extraD02Emps) allPersonMap.set(e.id, withDeptName(e));
  if (allPersonMap.size !== allD02EmployeeIds.length) {
    throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 409, 'Một dòng lương nêu một nhân viên không còn trong danh sách');
  }

  const d02EmploymentRows =
    allD02EmployeeIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['employee_id', 'effective_from', 'contract_type', 'base_wage'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityId)
          .where('employee_id', 'in', allD02EmployeeIds)
          .where(legalEntityScopeSql('legal_entity_id'))
          .orderBy('effective_from', 'asc')
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute();

  const startedOnMap = new Map<string, string>();
  const contractsByEmp = new Map<string, DeclarationContractTerm[]>();
  const termsByEmp = new Map<string, Array<{ effective_from: Date | string; base_wage: string }>>();
  for (const row of d02EmploymentRows) {
    const eff = iso(row.effective_from);
    if (!startedOnMap.has(row.employee_id)) startedOnMap.set(row.employee_id, eff);
    const cList = contractsByEmp.get(row.employee_id) ?? [];
    cList.push({ effectiveFrom: eff, contractType: row.contract_type as DeclarationContractType });
    contractsByEmp.set(row.employee_id, cList);
    const tList = termsByEmp.get(row.employee_id) ?? [];
    tList.push({ effective_from: row.effective_from, base_wage: row.base_wage });
    termsByEmp.set(row.employee_id, tList);
  }

  const d02Persons: DeclarationPerson[] = allD02EmployeeIds.map((empId) => {
    const e = allPersonMap.get(empId)!;
    const erased = e.erased_at !== null;
    return {
      employeeId: e.id,
      name: erased ? HR_ERASED_NAME : e.display_name,
      birthDate: !erased && e.birth_date !== null ? iso(e.birth_date) : null,
      taxCode: null,
      insuranceNumber: null,
      identityNumber: null,
      position: erased ? null : (e.job_title ?? null),
      workplace: erased ? null : (e.department_name ?? null),
      contracts: erased ? [] : (contractsByEmp.get(e.id) ?? []),
      startedOn: startedOnMap.get(e.id) ?? '1900-01-01',
      endedOn: e.ended_on === null ? null : iso(e.ended_on),
      finalizationAuthorizedYears: [...e.finalization_authorized_years],
    };
  });

  const d02ApprovedMonths = [...new Set([month, prevMonth].filter((m) => approvedMonthsSet.has(m)))].sort();
  const d02Result = buildD02LtListing({
    month,
    employer,
    persons: d02Persons,
    lines: d02Lines.filter((l) => l.month === month),
    previousLines: approvedMonthsSet.has(prevMonth)
      ? d02Lines.filter((l) => l.month === prevMonth && l.kind === 'pay')
      : null,
    approvedMonths: d02ApprovedMonths,
  });

  const { doc: d02DecreaseDoc, decreaseRows } = buildD02DecreaseDocument(month, employer, d02Result.document);

  type PackAssetRow = { employee_id: string; asset_code: string; asset_name: string; status: string };
  type PackTaskRow = { employee_id: string; category: string; status: string; note: string | null };
  type PackPitRow = {
    employee_id: string;
    authorization_status: string;
    certificate_03_issued: boolean;
    erased_at: Date | string | null;
  };
  type PackLeaveEntryRow = {
    employee_id: string;
    month: string;
    kind: string;
    days: string;
    approved: boolean;
  };
  type PackMonthLineRow = {
    run_id: string;
    employee_id: string;
    kind: string;
    status: string;
    gross: string | null;
    taxable_income: string | null;
    pit: string | null;
    net: string | null;
    inputs: unknown;
  };

  // Batch-load offboarding & settlement facts for departingIds (zero N+1 queries)
  const monthRunIds = monthAllRuns.map((r) => r.id);
  const [
    assetRows,
    taskRows,
    leavePendingRows,
    correctionPendingRows,
    tsPendingByEmp,
    openAdvancesByEmp,
    pitRows,
    leaveEntryRows,
    monthPayrollLines,
  ]: [
    PackAssetRow[],
    PackTaskRow[],
    PackCountRow[],
    PackCountRow[],
    Map<string, number>,
    Awaited<ReturnType<typeof loadOpenSalaryAdvancesByEmployee>>,
    PackPitRow[],
    PackLeaveEntryRow[],
    PackMonthLineRow[],
  ] = departingIds.length === 0
    ? [[], [], [], [], new Map(), new Map(), [], [], []]
    : await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.employee_asset_handover')
          .select(['employee_id', 'asset_code', 'asset_name', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityId)
          .where('employee_id', 'in', departingIds)
          .where('status', '=', 'assigned')
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.offboarding_task')
          .select(['employee_id', 'category', 'status', 'note'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityId)
          .where('employee_id', 'in', departingIds)
          .where('status', '!=', 'cancelled')
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.leave_request')
          .select(['employee_id', sql<string>`count(*)`.as('n')])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityId)
          .where('employee_id', 'in', departingIds)
          .where('status', 'in', ['pending_l1', 'pending_final'])
          .groupBy('employee_id')
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.attendance_correction_request')
          .select(['employee_id', sql<string>`count(*)`.as('n')])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityId)
          .where('employee_id', 'in', departingIds)
          .where('status', 'in', ['pending', 'pending_l1', 'pending_final'])
          .groupBy('employee_id')
          .execute(),
        loadPendingTimesheetCountsByEmployee(ctx, entityId, departingIds),
        loadOpenSalaryAdvancesByEmployee(ctx, departingIds, entityId),
        ctx.trx
          .selectFrom('ludy_hr.pit_finalization_item')
          .select(['employee_id', 'authorization_status', 'certificate_03_issued', 'erased_at'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityId)
          .where('tax_year', '=', taxYear)
          .where('employee_id', 'in', departingIds)
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.payroll_leave_entry')
          .select(['employee_id', 'month', 'kind', 'days', 'approved'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityId)
          .where('employee_id', 'in', departingIds)
          .where('month', 'like', `${taxYear}-%`)
          .execute(),
        monthRunIds.length === 0
          ? Promise.resolve<PackMonthLineRow[]>([])
          : ctx.trx
              .selectFrom('ludy_hr.payroll_line')
              .select([
                'run_id',
                'employee_id',
                'kind',
                'status',
                'gross',
                'taxable_income',
                'pit',
                'net',
                'inputs',
              ])
              .where('org_id', '=', ctx.orgId)
              .where('legal_entity_id', '=', entityId)
              .where('run_id', 'in', monthRunIds)
              .where('employee_id', 'in', departingIds)
              .where('status', '=', 'calculated')
              .execute(),
      ]);

  // Compute asOfDate per departing employee and batch-load frozen payroll lines for BHTN & 6-month wage verification
  const asOfByEmp = new Map<string, string>();
  let maxAsOfMonth = month;
  for (const empId of departingIds) {
    const emp = departingMap.get(empId)!;
    const termsAsc = termsByEmp.get(empId) ?? [];
    const firstTerm = termsAsc[0];
    const hireDate = firstTerm ? iso(firstTerm.effective_from) : null;
    const asOfDate =
      emp.ended_on !== null
        ? iso(emp.ended_on)
        : hireDate && mEnd < hireDate
          ? hireDate
          : today >= mStart && today <= mEnd
            ? today
            : mEnd;
    asOfByEmp.set(empId, asOfDate);
    const asOfM = asOfDate.slice(0, 7);
    if (asOfM > maxAsOfMonth) maxAsOfMonth = asOfM;
  }

  const frozenPayLinesByEmp = await loadFrozenPayLinesByEmployee(ctx, entityId, departingIds, maxAsOfMonth);

  const assetsByEmp = new Map<string, string[]>();
  for (const a of assetRows) {
    const list = assetsByEmp.get(a.employee_id) ?? [];
    list.push(`${a.asset_code} - ${a.asset_name}`);
    assetsByEmp.set(a.employee_id, list);
  }

  const tasksByEmp = new Map<string, { pending: number; done: number }>();
  const settlementTasksByEmp = new Map<string, { note: string | null }[]>();
  for (const t of taskRows) {
    const cur = tasksByEmp.get(t.employee_id) ?? { pending: 0, done: 0 };
    if (t.status === 'pending') cur.pending += 1;
    else if (t.status === 'completed' || t.status === 'waived') cur.done += 1;
    tasksByEmp.set(t.employee_id, cur);
    if (t.category === 'settlement' && t.status === 'completed') {
      const sList = settlementTasksByEmp.get(t.employee_id) ?? [];
      sList.push({ note: t.note });
      settlementTasksByEmp.set(t.employee_id, sList);
    }
  }

  const leavePendingByEmp = new Map(leavePendingRows.map((r) => [r.employee_id, Number(r.n)]));
  const corrPendingByEmp = new Map(correctionPendingRows.map((r) => [r.employee_id, Number(r.n)]));

  const pitByEmp = new Map(pitRows.map((p) => [p.employee_id, p]));

  const leaveEntriesByEmp = new Map<string, StrictLeaveRow[]>();
  for (const le of leaveEntryRows) {
    if (!isLeaveEntryKind(le.kind)) continue;
    const list = leaveEntriesByEmp.get(le.employee_id) ?? [];
    list.push({ month: le.month, kind: le.kind, days: le.days, approved: le.approved });
    leaveEntriesByEmp.set(le.employee_id, list);
  }

  // Group month payroll lines by employee (take primary run in order of monthAllRuns)
  const runPriority = new Map(monthAllRuns.map((r, idx) => [r.id, idx]));
  const runStatusById = new Map(monthAllRuns.map((r) => [r.id, r.status]));
  const payrollByEmp = new Map<
    string,
    { gross: DecimalValue; taxable: DecimalValue; pit: DecimalValue; net: DecimalValue; advanceDed: DecimalValue }
  >();
  const primaryRunSeen = new Map<string, string>();
  const sortedMonthLines = [...monthPayrollLines].sort(
    (a, b) => (runPriority.get(a.run_id) ?? 999) - (runPriority.get(b.run_id) ?? 999),
  );
  for (const line of sortedMonthLines) {
    const chosenRun = primaryRunSeen.get(line.employee_id);
    if (!chosenRun) {
      primaryRunSeen.set(line.employee_id, line.run_id);
    } else if (chosenRun !== line.run_id && line.kind === 'pay') {
      continue;
    }
    const bucket = payrollByEmp.get(line.employee_id) ?? {
      gross: money(0),
      taxable: money(0),
      pit: money(0),
      net: money(0),
      advanceDed: money(0),
    };
    bucket.gross = bucket.gross.plus(money(line.gross ?? '0'));
    bucket.taxable = bucket.taxable.plus(money(line.taxable_income ?? '0'));
    bucket.pit = bucket.pit.plus(money(line.pit ?? '0'));
    bucket.net = bucket.net.plus(money(line.net ?? '0'));
    const runStatus = runStatusById.get(line.run_id) ?? 'draft';
    const isFrozenRun = (APPROVED_STATUSES as readonly string[]).includes(runStatus);
    if (line.inputs !== null && line.inputs !== undefined) {
      const parsedInputs = safeParsePayrollInputs(line.inputs);
      if (parsedInputs.advance && (isFrozenRun || parsedInputs.advanceFromRequests !== true)) {
        bucket.advanceDed = bucket.advanceDed.plus(money(parsedInputs.advance));
      }
    }
    payrollByEmp.set(line.employee_id, bucket);
  }

  let totalFinalPayNetDec = money(0);
  let totalUnusedLeavePayoutDec = money(0);
  let totalAdvanceClawbackDec = money(0);
  let totalSeveranceDec = money(0);
  let totalEstimatedSettlementDec = money(0);
  let settledCount = 0;
  let blockedCount = 0;
  let readyToCloseCount = 0;
  let certificate03IssuedCount = 0;
  let incompleteSeveranceCount = 0;

  const employeeRows: OffboardingPackEmployeeExportRow[] = [];

  for (const empId of departingIds) {
    const emp = departingMap.get(empId)!;
    const erased = emp.erased_at !== null;
    const termsAsc = termsByEmp.get(empId) ?? [];
    const firstTerm = termsAsc[0];
    const hireDate = firstTerm ? iso(firstTerm.effective_from) : null;
    const asOfDate = asOfByEmp.get(empId) ?? mEnd;

    let unusedLeaveDays = '0';
    let estimatedLeavePayoutAmount = '0';
    let severanceAmount = '0';
    let baseWage = '0';
    let unemploymentInsuredMonths = 0;
    let priorSettledMonths = 0;
    let severanceInputsIncomplete = false;

    if (firstTerm && hireDate && asOfDate >= hireDate) {
      const currentTerm = termsInForceForMonth(termsAsc, asOfDate.slice(0, 7)) ?? firstTerm;
      baseWage = currentTerm.base_wage;
      const settlement = computeOffboardingSettlementFromData({
        termsAsc,
        leaveRows: leaveEntriesByEmp.get(empId) ?? [],
        payLines: frozenPayLinesByEmp.get(empId) ?? [],
        endedOn: emp.ended_on,
        explicitEndedOn: asOfDate,
        terminationReason: 'contract_expired',
        today,
        settlementTasks: settlementTasksByEmp.get(empId) ?? [],
      });
      unusedLeaveDays = settlement.unusedLeaveDays;
      estimatedLeavePayoutAmount = settlement.estimatedLeavePayoutAmount;
      severanceAmount = settlement.severanceAmount;
      unemploymentInsuredMonths = settlement.unemploymentInsuredMonths ?? 0;
      priorSettledMonths = settlement.priorSettledMonths ?? 0;
      severanceInputsIncomplete = Boolean(settlement.severanceInputsIncomplete);
    }
    if (!erased && severanceInputsIncomplete) {
      incompleteSeveranceCount += 1;
    }

    const totalSettlementAmount = toMoney(money(estimatedLeavePayoutAmount).plus(money(severanceAmount)));
    const payBucket = payrollByEmp.get(empId);
    const payrollGross = toMoney(payBucket?.gross ?? money(0));
    const payrollTaxable = toMoney(payBucket?.taxable ?? money(0));
    const payrollPit = toMoney(payBucket?.pit ?? money(0));
    const payrollNet = toMoney(payBucket?.net ?? money(0));
    const advanceDeductionInPayroll = toMoney(payBucket?.advanceDed ?? money(0));

    const assetLabels = erased ? [] : (assetsByEmp.get(empId) ?? []);
    const unreturnedAssetsCount = erased ? 0 : assetLabels.length;
    const taskBucket = tasksByEmp.get(empId) ?? { pending: 0, done: 0 };
    const pendingTasksCount = erased ? 0 : taskBucket.pending;
    const completedOrWaivedTasksCount = taskBucket.done;
    const pendingLeaveRequestsCount = erased ? 0 : (leavePendingByEmp.get(empId) ?? 0);
    const pendingAttendanceCorrectionsCount = erased ? 0 : (corrPendingByEmp.get(empId) ?? 0);
    const unconfirmedTimesheetsCount = erased ? 0 : (tsPendingByEmp.get(empId) ?? 0);
    const empAdvanceSummary = erased ? undefined : openAdvancesByEmp.get(empId);
    const openSalaryAdvancesCount = empAdvanceSummary?.count ?? 0;
    const openSalaryAdvanceAmount = empAdvanceSummary?.totalAmount ?? '0';

    const blockingItemsCount =
      unreturnedAssetsCount +
      pendingTasksCount +
      pendingLeaveRequestsCount +
      pendingAttendanceCorrectionsCount +
      unconfirmedTimesheetsCount +
      openSalaryAdvancesCount;
    const blocked = !erased && blockingItemsCount > 0;

    const pitItem = pitByEmp.get(empId);
    const authorizedInYears = emp.finalization_authorized_years.includes(taxYear);
    const pitAuthorizationStatus: string | null = pitItem
      ? pitItem.authorization_status
      : authorizedInYears
        ? 'authorized'
        : null;
    const certificate03Issued = !erased && Boolean(pitItem?.certificate_03_issued);
    if (certificate03Issued) certificate03IssuedCount += 1;

    if (emp.status === 'ended' && !blocked) settledCount += 1;
    if (blocked) blockedCount += 1;
    if (!erased && !blocked && (emp.status === 'active' || !certificate03Issued)) {
      readyToCloseCount += 1;
    }

    totalFinalPayNetDec = totalFinalPayNetDec.plus(money(payrollNet));
    totalUnusedLeavePayoutDec = totalUnusedLeavePayoutDec.plus(money(estimatedLeavePayoutAmount));
    totalAdvanceClawbackDec = totalAdvanceClawbackDec
      .plus(money(openSalaryAdvanceAmount))
      .plus(money(advanceDeductionInPayroll));
    totalSeveranceDec = totalSeveranceDec.plus(money(severanceAmount));
    totalEstimatedSettlementDec = totalEstimatedSettlementDec.plus(money(totalSettlementAmount));

    const d02DecreaseIncluded = d02Result.listed.has(empId) && emp.ended_on !== null && iso(emp.ended_on).slice(0, 7) === month;

    const preview: HrOffboardingPackEmployeePreview = {
      employeeId: emp.id,
      displayName: erased ? HR_ERASED_NAME : emp.display_name,
      departmentName: erased ? null : (emp.department_name ?? null),
      jobTitle: erased ? null : (emp.job_title ?? null),
      employeeStatus: emp.status as 'active' | 'ended',
      endedOn: emp.ended_on === null ? null : iso(emp.ended_on),
      erased,
      unreturnedAssetsCount,
      pendingTasksCount,
      completedOrWaivedTasksCount,
      pendingLeaveRequestsCount,
      pendingAttendanceCorrectionsCount,
      unconfirmedTimesheetsCount,
      openSalaryAdvancesCount,
      openSalaryAdvanceAmount,
      blockingItemsCount,
      blocked,
      unusedLeaveDays,
      estimatedLeavePayoutAmount,
      severanceAmount,
      payrollGross,
      payrollPit,
      payrollNet,
      totalSettlementAmount,
      certificate03Issued,
      pitAuthorizationStatus,
      d02DecreaseIncluded,
      eligibleToSettle: !erased && (emp.status === 'active' || !certificate03Issued || pendingTasksCount > 0),
      unemploymentInsuredMonths,
      priorSettledMonths,
      severanceInputsIncomplete,
    };

    const baseNote = erased
      ? 'Hồ sơ đã xóa thông tin định danh theo PDPL'
      : blocked
        ? `Còn ${blockingItemsCount} vướng mắc cần xử lý hoặc ghi chú ngoại lệ`
        : emp.status === 'ended'
          ? 'Đã hoàn tất bàn giao và kết thúc hợp đồng'
          : 'Sẵn sàng chốt & đóng hồ sơ';
    const note =
      !erased && severanceInputsIncomplete
        ? `${baseNote}; cần rà soát lịch sử BHTN/trợ cấp đã chi trước đây`
        : baseNote;

    employeeRows.push({
      preview,
      baseWage,
      taxableIncome: payrollTaxable,
      advanceDeductionInPayroll,
      unreturnedAssetLabels: assetLabels,
      note,
    });
  }

  employeeRows.sort(
    (a, b) =>
      a.preview.displayName.localeCompare(b.preview.displayName, 'vi') ||
      a.preview.employeeId.localeCompare(b.preview.employeeId),
  );

  const ready = departingIds.length > 0 || decreaseRows.length > 0;
  if (options.requireReady && !ready) {
    throw new DomainError(
      'HR_OFFBOARDING_PACK_NOT_READY',
      409,
      `Chưa có nhân sự nghỉ việc hoặc biến động giảm D02-LT trong tháng ${month} nên chưa xuất được gói hồ sơ nghỉ việc`,
    );
  }

  const warnings: string[] = [];
  if (!ready) {
    warnings.push(`Chưa có nhân sự nghỉ việc hoặc biến động giảm D02-LT trong tháng ${month}.`);
  }
  if (blockedCount > 0) {
    warnings.push(`Còn ${blockedCount} nhân sự có tài sản, đầu việc bàn giao, tạm ứng hoặc công chưa hoàn tất.`);
  }
  if (incompleteSeveranceCount > 0) {
    warnings.push(
      `Còn ${incompleteSeveranceCount} nhân sự có lịch sử đóng BHTN hoặc số tháng đã chi trợ cấp trước đây chưa đầy đủ trên hệ thống; vui lòng rà soát trước khi chi trả.`,
    );
  }
  if (departingIds.length > 0 && !approvedMonthsSet.has(month)) {
    warnings.push(`Chưa có bảng lương đã duyệt tháng ${month}; báo giảm D02-LT tạm lấy mức đóng tháng trước nếu có.`);
  }

  const summary: HrOffboardingPackSummary = {
    legalEntityId: entityId,
    legalEntityName: employer.name,
    month,
    ready,
    totalDepartingCount: departingIds.length,
    settledCount,
    blockedCount,
    readyToCloseCount,
    totalFinalPayNet: toMoney(totalFinalPayNetDec),
    totalUnusedLeavePayout: toMoney(totalUnusedLeavePayoutDec),
    totalAdvanceClawback: toMoney(totalAdvanceClawbackDec),
    totalSeverance: toMoney(totalSeveranceDec),
    totalEstimatedSettlement: toMoney(totalEstimatedSettlementDec),
    certificate03IssuedCount,
    d02DecreaseCount: decreaseRows.length,
    employees: employeeRows.map((r) => r.preview),
    warnings,
  };

  return {
    summary,
    employer,
    employeeRows,
    d02DecreaseDoc,
  };
}

const entityTargetOf = (input: { legalEntityId?: string | undefined }) =>
  input.legalEntityId ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null;

export const offboardingPackSummaryQuery = defineQuery({
  name: 'hr.payroll.offboarding_pack.summary',
  input: zHrOffboardingPackAsk,
  access: MANAGERS,
  sensitive: true,
  target: entityTargetOf,
  auditDetail: (input) => ({
    scope: 'hr.payroll_offboarding_pack',
    month: `m_${input.month.replace('-', '_')}`,
  }),
  handler: async (ctx, input: HrOffboardingPackAsk): Promise<HrOffboardingPackSummary> => {
    const { summary } = await computeOffboardingPack(ctx, input, { requireReady: false });
    return summary;
  },
});

export const offboardingPackExportCommand = defineCommand({
  name: 'hr.payroll.offboarding_pack.export',
  input: zHrOffboardingPackAsk,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: entityTargetOf,
  writes: [],
  handler: async (ctx, input: HrOffboardingPackAsk): Promise<HrOffboardingPackExportResult> => {
    const { summary, employer, employeeRows, d02DecreaseDoc } = await computeOffboardingPack(ctx, input, {
      requireReady: true,
    });

    const bytes = await buildOffboardingPackWorkbook({
      summary,
      employer,
      employeeRows,
      d02DecreaseDoc,
      sealedNotice: SEALED_OFFBOARDING_NOTICE,
    });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const filename = `ludy-ho-so-nghi-viec-${summary.month}.xlsx`;

    // Zero-PII audit row before returning exported bytes
    ctx.audit({
      month: summary.month,
      legalEntityId: summary.legalEntityId,
      departingCount: summary.totalDepartingCount,
      settledCount: summary.settledCount,
      blockedCount: summary.blockedCount,
      d02DecreaseCount: summary.d02DecreaseCount,
      certificate03IssuedCount: summary.certificate03IssuedCount,
      sha256,
    });

    return {
      filename,
      mimeType: XLSX_MIME,
      sha256,
      xlsxBase64: Buffer.from(bytes).toString('base64'),
      month: summary.month,
      legalEntityId: summary.legalEntityId,
      departingCount: summary.totalDepartingCount,
      settledCount: summary.settledCount,
      blockedCount: summary.blockedCount,
      d02DecreaseCount: summary.d02DecreaseCount,
      certificate03IssuedCount: summary.certificate03IssuedCount,
    };
  },
});

async function revokeMembershipInBatch(ctx: CommandContext, targetUserId: string): Promise<boolean> {
  const existingMember = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['user_id', 'role'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', targetUserId)
    .executeTakeFirst();

  if (!existingMember) {
    return false;
  }
  if (existingMember.role === 'owner') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Không thể thu hồi quyền truy cập của Chủ doanh nghiệp qua thao tác chốt nghỉ việc',
    );
  }

  await ctx.trx
    .updateTable('ludy_hr.department')
    .set({ manager_user_id: null, updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('manager_user_id', '=', targetUserId)
    .execute();

  await ctx.run('kernel.member.remove', { userId: targetUserId });
  return true;
}

export const offboardingSettleAndCloseCommand = defineCommand({
  name: 'hr.offboarding.settle_and_close',
  input: zHrOffboardingSettleAndCloseAsk,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: entityTargetOf,
  handler: async (ctx, rawInput: HrOffboardingSettleAndCloseAsk): Promise<HrOffboardingSettleAndCloseResult> => {
    const actorUserId = userOf(ctx.actor);
    const input = zHrOffboardingSettleAndCloseAsk.parse(rawInput);

    if (input.revokeWorkspaceAccess && ctx.role !== 'owner') {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ Chủ doanh nghiệp mới có quyền thu hồi quyền truy cập workspace khi chốt nghỉ việc',
      );
    }

    const uniqueIds = [...new Set(input.employeeIds.map((id) => id.toLowerCase()))].sort();
    if (uniqueIds.length > HR_DECLARATION_MAX_PEOPLE) {
      throw new DomainError(
        'EXPORT_TOO_LARGE',
        422,
        `Có hơn ${HR_DECLARATION_MAX_PEOPLE} người trong đợt chốt nghỉ việc; không xử lý được một lần`,
      );
    }

    const scoped = await resolveScopedEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, scoped.id);
    const { entityId, employer } = await loadEmployer(ctx, scoped.id);
    const taxYear = Number(input.month.slice(0, 4));

    // Acquire shared per-(org, entity, taxYear) 03/TNCN advisory lock BEFORE hr_emp_erase and FOR UPDATE locks
    // so batch_issue_03 and offboarding.settle_and_close serialize cleanly without AB-BA deadlocks.
    if (input.issueCertificates) {
      await lockPitCert03Allocation(ctx.trx, ctx.orgId, entityId, taxYear);
    }

    // Acquire sorted employee erasure advisory locks BEFORE any FOR UPDATE row locks (zero AB-BA deadlocks).
    const lockKeys = uniqueIds.map(
      (empId) => `hr_emp_erase:${ctx.orgId.toLowerCase()}:${empId.toLowerCase()}`,
    );
    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(u.k, 0))
        FROM pg_catalog.unnest(${lockKeys}::text[]) WITH ORDINALITY AS u(k, ord)
       ORDER BY u.ord
    `.execute(ctx.trx);

    // Lock target payroll_employee rows deterministically in sorted id order
    const empRows = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select([
        'id',
        'legal_entity_id',
        'display_name',
        'birth_date',
        'job_title',
        'department_id',
        'user_id',
        'status',
        'ended_on',
        'erased_at',
        'finalization_authorized_years',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', uniqueIds)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    if (empRows.length !== uniqueIds.length) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    }

    for (const emp of empRows) {
      await assertLegalEntityAllowed(ctx, emp.legal_entity_id);
      if (emp.legal_entity_id !== entityId) {
        throw new DomainError(
          'HR_EMPLOYEE_LEGAL_ENTITY_MISMATCH',
          409,
          'Nhân viên được chọn thuộc pháp nhân khác với pháp nhân đang xử lý',
        );
      }
      if (emp.erased_at !== null) {
        throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
      }
    }

    const defaultEndedOn = input.endedOn ?? monthEnd(input.month);
    const empById = new Map(empRows.map((e) => [e.id, e]));

    type SettleEmpTermRow = {
      employee_id: string;
      effective_from: Date | string;
      contract_type: string;
      base_wage: string;
    };
    type SettleAssetRow = { id: string; employee_id: string; asset_code: string; asset_name: string };
    type SettleTaskRow = { id: string; employee_id: string; category: string; status: string; note: string | null };
    type SettleLeaveRow = { employee_id: string; month: string; kind: string; days: string; approved: boolean };
    type SettlePitRow = {
      id: string;
      employee_id: string;
      authorization_status: string;
      certificate_03_issued: boolean;
      certificate_03_ref: string | null;
      erased_at: Date | string | null;
    };

    // Load department names, employments, blockers, and existing PIT finalization rows for the year
    const [
      deptRows,
      employmentRows,
      unreturnedAssets,
      offboardingTaskRows,
      leavePendingRows,
      correctionPendingRows,
      tsPendingByEmp,
      openAdvancesByEmp,
      leaveEntryRows,
      yearPitItems,
    ]: [
      PackDeptRow[],
      SettleEmpTermRow[],
      SettleAssetRow[],
      SettleTaskRow[],
      PackCountRow[],
      PackCountRow[],
      Map<string, number>,
      Awaited<ReturnType<typeof loadOpenSalaryAdvancesByEmployee>>,
      SettleLeaveRow[],
      SettlePitRow[],
    ] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select(['employee_id', 'effective_from', 'contract_type', 'base_wage'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', uniqueIds)
        .orderBy('effective_from', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.employee_asset_handover')
        .select(['id', 'employee_id', 'asset_code', 'asset_name'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', uniqueIds)
        .where('status', '=', 'assigned')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.offboarding_task')
        .select(['id', 'employee_id', 'category', 'status', 'note'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', uniqueIds)
        .where('status', '!=', 'cancelled')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .forUpdate()
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.leave_request')
        .select(['employee_id', sql<string>`count(*)`.as('n')])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', uniqueIds)
        .where('status', 'in', ['pending_l1', 'pending_final'])
        .groupBy('employee_id')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.attendance_correction_request')
        .select(['employee_id', sql<string>`count(*)`.as('n')])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', uniqueIds)
        .where('status', 'in', ['pending', 'pending_l1', 'pending_final'])
        .groupBy('employee_id')
        .execute(),
      loadPendingTimesheetCountsByEmployee(ctx, entityId, uniqueIds),
      loadOpenSalaryAdvancesByEmployee(ctx, uniqueIds, entityId),
      ctx.trx
        .selectFrom('ludy_hr.payroll_leave_entry')
        .select(['employee_id', 'month', 'kind', 'days', 'approved'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', uniqueIds)
        .where('month', 'like', `${taxYear}-%`)
        .execute(),
      input.issueCertificates
        ? ctx.trx
            .selectFrom('ludy_hr.pit_finalization_item')
            .select([
              'id',
              'employee_id',
              'authorization_status',
              'certificate_03_issued',
              'certificate_03_ref',
              'erased_at',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', entityId)
            .where('tax_year', '=', taxYear)
            .where(legalEntityScopeSql('legal_entity_id'))
            .orderBy('employee_id', 'asc')
            .orderBy('id', 'asc')
            .forUpdate()
            .execute()
        : Promise.resolve<SettlePitRow[]>([]),
    ]);

    const linkedUserIds = [
      ...new Set(empRows.map((e) => e.user_id).filter((id): id is string => id !== null)),
    ];
    const activeMembers =
      input.revokeWorkspaceAccess && linkedUserIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_kernel.tenant_member')
            .select(['user_id', 'role'])
            .where('org_id', '=', ctx.orgId)
            .where('user_id', 'in', linkedUserIds)
            .execute()
        : [];
    for (const m of activeMembers) {
      if (m.role === 'owner') {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Không thể thu hồi quyền truy cập của Chủ doanh nghiệp qua thao tác chốt nghỉ việc',
        );
      }
    }
    const activeMemberSet = new Set(activeMembers.map((m) => m.user_id));

    const deptNameById = new Map(deptRows.map((d) => [d.id, d.name]));
    const termsByEmp = new Map<
      string,
      Array<{ effective_from: Date | string; contract_type: string; base_wage: string }>
    >();
    const contractsByEmp = new Map<string, DeclarationContractTerm[]>();
    const startedOnByEmp = new Map<string, string>();
    for (const row of employmentRows) {
      const eff = iso(row.effective_from);
      if (!startedOnByEmp.has(row.employee_id)) startedOnByEmp.set(row.employee_id, eff);
      const tList = termsByEmp.get(row.employee_id) ?? [];
      tList.push({ effective_from: row.effective_from, contract_type: row.contract_type, base_wage: row.base_wage });
      termsByEmp.set(row.employee_id, tList);
      const cList = contractsByEmp.get(row.employee_id) ?? [];
      cList.push({ effectiveFrom: eff, contractType: row.contract_type as DeclarationContractType });
      contractsByEmp.set(row.employee_id, cList);
    }

    const effectiveEndedOnByEmp = new Map<string, string>();
    let maxEndedMonth = input.month;
    const settlementTargetMonths = new Set<string>();
    for (const emp of empRows) {
      const endedOn = input.endedOn ?? (emp.ended_on !== null ? iso(emp.ended_on) : defaultEndedOn);
      const firstStart = startedOnByEmp.get(emp.id);
      if (firstStart && endedOn < firstStart) {
        throw new DomainError('HR_END_BEFORE_START', 422, 'Ngày nghỉ việc không thể trước ngày bắt đầu làm việc');
      }
      effectiveEndedOnByEmp.set(emp.id, endedOn);
      const endedMonth = endedOn.slice(0, 7);
      settlementTargetMonths.add(endedMonth);
      if (endedMonth > maxEndedMonth) maxEndedMonth = endedMonth;
    }

    const assetsByEmp = new Map<string, Array<{ asset_code: string; asset_name: string }>>();
    for (const a of unreturnedAssets) {
      const list = assetsByEmp.get(a.employee_id) ?? [];
      list.push({ asset_code: a.asset_code, asset_name: a.asset_name });
      assetsByEmp.set(a.employee_id, list);
    }

    const pendingTasksByEmp = new Map<string, Array<{ id: string; category: string; note: string | null }>>();
    const completedSettlementTasksByEmp = new Map<string, Array<{ id: string; note: string | null }>>();
    for (const t of offboardingTaskRows) {
      if (t.status === 'pending') {
        const list = pendingTasksByEmp.get(t.employee_id) ?? [];
        list.push({ id: t.id, category: t.category, note: t.note });
        pendingTasksByEmp.set(t.employee_id, list);
      } else if (t.status === 'completed' && t.category === 'settlement') {
        const sList = completedSettlementTasksByEmp.get(t.employee_id) ?? [];
        sList.push({ id: t.id, note: t.note });
        completedSettlementTasksByEmp.set(t.employee_id, sList);
      }
    }

    const leavePendingByEmp = new Map(leavePendingRows.map((r) => [r.employee_id, Number(r.n)]));
    const corrPendingByEmp = new Map(correctionPendingRows.map((r) => [r.employee_id, Number(r.n)]));

    // Validate blockers across all requested employees before mutating anything
    const overrideText = input.overrideNote?.trim() ?? '';
    for (const empId of uniqueIds) {
      const emp = empById.get(empId)!;
      const empAssets = assetsByEmp.get(empId) ?? [];
      const empTasks = pendingTasksByEmp.get(empId) ?? [];
      const willRemoveMember = Boolean(input.revokeWorkspaceAccess && emp.user_id && activeMemberSet.has(emp.user_id));
      const remainingPendingTasks = empTasks.filter((t) => !(willRemoveMember && t.category === 'access'));
      const openAdvanceCount = openAdvancesByEmp.get(empId)?.count ?? 0;

      const check = evaluateOffboardingBlockers(
        {
          unreturnedAssetsCount: empAssets.length,
          pendingTasksCount: remainingPendingTasks.length,
          openSalaryAdvancesCount: openAdvanceCount,
          pendingLeaveRequestsCount: leavePendingByEmp.get(empId) ?? 0,
          pendingAttendanceCorrectionsCount: corrPendingByEmp.get(empId) ?? 0,
          unconfirmedTimesheetsCount: tsPendingByEmp.get(empId) ?? 0,
        },
        overrideText,
        empAssets.map((a) => `${a.asset_code} (${a.asset_name})`).join(', '),
      );
      if (check.blocked && check.errorCode && check.message) {
        throw new DomainError(check.errorCode, 409, check.message);
      }
    }

    // Batch-load frozen pay lines for BHTN & 6-month wage verification, D02-LT approved runs, and settlement-month payroll runs
    type D02RunRow = { id: string; month: string; status: string };
    type SettlementRunRow = {
      id: string;
      month: string;
      status: string;
      working_days: string;
      created_at: Date | string;
    };
    type SettlementLineRow = {
      id: string;
      run_id: string;
      employee_id: string;
      status: string;
      inputs: unknown;
      employment_id: string | null;
    };

    const prevMonth = previousMonth(input.month);
    const [frozenPayLinesByEmp, d02Runs, settlementMonthRuns]: [
      Map<string, FrozenPayLine[]>,
      D02RunRow[],
      SettlementRunRow[],
    ] = await Promise.all([
      loadFrozenPayLinesByEmployee(ctx, entityId, uniqueIds, maxEndedMonth),
      ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'month', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('status', 'in', [...APPROVED_STATUSES])
        .where('month', 'in', [input.month, prevMonth])
        .where(legalEntityScopeSql('legal_entity_id'))
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'month', 'status', 'working_days', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('month', 'in', [...settlementTargetMonths])
        .where(legalEntityScopeSql('legal_entity_id'))
        .orderBy('id', 'asc')
        .forUpdate()
        .execute(),
    ]);

    // Index target-month draft & frozen payroll runs and lock matching pay lines deterministically
    const draftRunByMonth = new Map<string, SettlementRunRow>();
    const frozenRunByMonth = new Map<string, SettlementRunRow>();
    const orderedSettlementRuns = [...settlementMonthRuns].sort((a, b) => {
      const aTime = a.created_at instanceof Date ? a.created_at.getTime() : Date.parse(String(a.created_at));
      const bTime = b.created_at instanceof Date ? b.created_at.getTime() : Date.parse(String(b.created_at));
      return bTime - aTime || b.id.localeCompare(a.id);
    });
    for (const run of orderedSettlementRuns) {
      if (run.status === 'draft') {
        if (!draftRunByMonth.has(run.month)) draftRunByMonth.set(run.month, run);
      } else if ((APPROVED_STATUSES as readonly string[]).includes(run.status)) {
        if (!frozenRunByMonth.has(run.month)) frozenRunByMonth.set(run.month, run);
      }
    }

    const settlementRunIds = settlementMonthRuns.map((r) => r.id);
    const settlementRunLines: SettlementLineRow[] =
      settlementRunIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_hr.payroll_line')
            .select(['id', 'run_id', 'employee_id', 'status', 'inputs', 'employment_id'])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', entityId)
            .where('run_id', 'in', settlementRunIds)
            .where('employee_id', 'in', uniqueIds)
            .where('kind', '=', 'pay')
            .orderBy('id', 'asc')
            .forUpdate()
            .execute();
    const settlementLineByRunEmp = new Map(
      settlementRunLines.map((l) => [`${l.run_id}:${l.employee_id}`, l]),
    );

    const leaveEntriesByEmp = new Map<string, StrictLeaveRow[]>();
    for (const le of leaveEntryRows) {
      if (!isLeaveEntryKind(le.kind)) continue;
      const list = leaveEntriesByEmp.get(le.employee_id) ?? [];
      list.push({ month: le.month, kind: le.kind, days: le.days, approved: le.approved });
      leaveEntriesByEmp.set(le.employee_id, list);
    }

    // Prepare 03/TNCN sequential certificate allocator if enabled
    const existingRefs: string[] = [];
    let alreadyIssuedCount = 0;
    const pitByEmpId = new Map<string, (typeof yearPitItems)[number]>();
    for (const item of yearPitItems) {
      pitByEmpId.set(item.employee_id, item);
      if (item.certificate_03_issued) alreadyIssuedCount += 1;
      if (item.certificate_03_ref) existingRefs.push(item.certificate_03_ref);
    }

    const employeesOrdered = [...empRows].sort(
      (a, b) => a.display_name.localeCompare(b.display_name, 'vi') || a.id.localeCompare(b.id),
    );

    const pitUpdates: Array<{ id: string; ref: string }> = [];
    const pitInserts: Array<{ employeeId: string; ref: string; ended: boolean }> = [];
    const certAssignmentByEmp = new Map<string, { issued: boolean; ref: string | null }>();

    if (input.issueCertificates) {
      const certAllocator = createSequential03TncnAllocator({
        taxYear,
        existingRefs,
        alreadyIssuedCount,
      });
      for (const emp of employeesOrdered) {
        const existingItem = pitByEmpId.get(emp.id);
        const isAuthorized =
          emp.finalization_authorized_years.includes(taxYear) ||
          existingItem?.authorization_status === 'authorized';
        if (isAuthorized) {
          certAssignmentByEmp.set(emp.id, { issued: false, ref: null });
          continue;
        }
        if (existingItem?.certificate_03_issued) {
          certAssignmentByEmp.set(emp.id, {
            issued: true,
            ref: existingItem.certificate_03_ref,
          });
          continue;
        }
        const ref = certAllocator.next();
        certAssignmentByEmp.set(emp.id, { issued: true, ref });
        if (existingItem) {
          pitUpdates.push({ id: existingItem.id, ref });
        } else {
          pitInserts.push({
            employeeId: emp.id,
            ref,
            ended: input.markEnded || emp.status === 'ended',
          });
        }
      }
    }

    // Mutate state atomically inside ctx.trx
    let revokedAccessCount = 0;
    let certificatesIssuedCount = 0;
    let totalLeavePayoutDec = money(0);
    let totalSeveranceDec = money(0);
    let totalAdvanceBalanceDec = money(0);
    let totalSettlementDec = money(0);
    const employeeResults: HrOffboardingSettleAndCloseEmployeeResult[] = [];
    const terminationReason: HrSeveranceTerminationReason = input.terminationReason ?? 'contract_expired';

    for (const emp of employeesOrdered) {
      const effectiveEndedOn = effectiveEndedOnByEmp.get(emp.id)!;
      let memberRemoved = false;
      if (input.revokeWorkspaceAccess && emp.user_id !== null) {
        memberRemoved = await revokeMembershipInBatch(ctx, emp.user_id);
        if (memberRemoved) revokedAccessCount += 1;
      }

      if (input.markEnded) {
        await ctx.trx
          .updateTable('ludy_hr.payroll_employee')
          .set({
            status: 'ended',
            ended_on: effectiveEndedOn,
            ...(input.revokeWorkspaceAccess ? { user_id: null } : {}),
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', emp.id)
          .execute();
      } else if (input.revokeWorkspaceAccess && emp.user_id !== null) {
        await ctx.trx
          .updateTable('ludy_hr.payroll_employee')
          .set({ user_id: null, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', emp.id)
          .execute();
      }

      if (memberRemoved) {
        await ctx.trx
          .updateTable('ludy_hr.offboarding_task')
          .set({
            status: 'completed',
            completed_by: actorUserId,
            completed_at: ctx.now,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', emp.id)
          .where('category', '=', 'access')
          .where('status', '=', 'pending')
          .execute();
      }

      const termsAsc = termsByEmp.get(emp.id) ?? [];
      const firstTerm = termsAsc[0];
      const hireDate = firstTerm ? iso(firstTerm.effective_from) : null;
      const empCompletedSettlementTasks = completedSettlementTasksByEmp.get(emp.id) ?? [];
      const empCompletedSettlementTasksAsc = [...empCompletedSettlementTasks].reverse();
      let unusedLeaveDays = '0';
      let estimatedLeavePayoutAmount = '0';
      let severanceAmount = '0';
      let unemploymentInsuredMonths = 0;
      let priorSettledMonths = 0;
      let severanceInputsIncomplete = false;
      let settledMonths = 0;

      if (firstTerm && hireDate && effectiveEndedOn >= hireDate) {
        const settlement = computeOffboardingSettlementFromData({
          termsAsc,
          leaveRows: leaveEntriesByEmp.get(emp.id) ?? [],
          payLines: frozenPayLinesByEmp.get(emp.id) ?? [],
          endedOn: emp.ended_on,
          explicitEndedOn: effectiveEndedOn,
          terminationReason,
          settlementTasks: empCompletedSettlementTasksAsc,
        });
        unusedLeaveDays = settlement.unusedLeaveDays;
        estimatedLeavePayoutAmount = settlement.estimatedLeavePayoutAmount;
        severanceAmount = settlement.severanceAmount;
        unemploymentInsuredMonths = settlement.unemploymentInsuredMonths ?? 0;
        priorSettledMonths = settlement.priorSettledMonths ?? 0;
        severanceInputsIncomplete = Boolean(settlement.severanceInputsIncomplete);
        const totalWorkedMonths = countCompletedCalendarMonths(hireDate, effectiveEndedOn);
        settledMonths =
          settlement.severanceEligible && money(severanceAmount).gt(0)
            ? Math.max(0, totalWorkedMonths - unemploymentInsuredMonths - priorSettledMonths)
            : 0;
      }

      const openAdvanceBalance = openAdvancesByEmp.get(emp.id)?.totalAmount ?? '0';
      const totalSettlementAmount = toMoney(money(estimatedLeavePayoutAmount).plus(money(severanceAmount)));

      // Persist final settlement to target-month draft payroll line (or link frozen run / record settlement snapshot)
      const targetSettlementMonth = effectiveEndedOn.slice(0, 7);
      const draftRun = draftRunByMonth.get(targetSettlementMonth);
      const frozenRun = frozenRunByMonth.get(targetSettlementMonth);
      let persistedRunId: string | null = null;
      let persistedLineId: string | null = null;
      let settlementPersistence: HrOffboardingSettleAndCloseEmployeeResult['settlementPersistence'] =
        'recorded_on_settlement_task';
      let preserveSettledMonthsOnFrozen = false;

      if (draftRun) {
        const draftLine = settlementLineByRunEmp.get(`${draftRun.id}:${emp.id}`);
        if (draftLine) {
          assertDraftSettlementPayLineCalculable(draftLine.status);
        }
        if (!draftLine && money(totalSettlementAmount).gt(0)) {
          throw new DomainError(
            'HR_OFFBOARDING_PAYROLL_LINE_MISSING',
            409,
            'Nhân viên chưa có dòng lương trong bảng lương nháp tháng nghỉ việc để ghi nhận quyết toán cuối kỳ',
          );
        }
        if (draftLine) {
          const calcPerson = await resolveDraftPayLinePerson(
            ctx,
            entityId,
            draftRun.month,
            emp.id,
            draftLine.employment_id,
          );
          const existingInputs = parseInputs(draftLine.inputs);
          const nextInputs = zHrPayrollInputs.parse({
            ...existingInputs,
            offboardingLeavePayout: estimatedLeavePayoutAmount,
            offboardingSeverance: severanceAmount,
          });
          const figures = figuresOf(calcPerson, nextInputs, draftRun.month, draftRun.working_days);
          if (figures.status === 'refused') {
            throw new DomainError(
              'HR_OFFBOARDING_PAYROLL_LINE_REFUSED',
              409,
              figures.refusal ?? 'Không thể tính lại dòng lương sau khi đồng bộ quyết toán',
            );
          }
          await ctx.trx
            .updateTable('ludy_hr.payroll_line')
            .set({
              employment_id: draftLine.employment_id ?? calcPerson.terms.id,
              inputs: JSON.stringify(nextInputs),
              ...figures,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', draftLine.id)
            .execute();
          persistedRunId = draftRun.id;
          persistedLineId = draftLine.id;
          settlementPersistence = 'synced_to_draft_payroll';
        }
      } else if (frozenRun) {
        const frozenLine = settlementLineByRunEmp.get(`${frozenRun.id}:${emp.id}`);
        persistedRunId = frozenRun.id;
        persistedLineId = frozenLine?.id ?? null;
        const parsedFrozen = frozenLine ? safeParsePayrollInputs(frozenLine.inputs) : null;
        const frozenHasSeverance =
          frozenLine !== undefined &&
          frozenLine.status === 'calculated' &&
          parsedFrozen !== null &&
          money(parsedFrozen.offboardingSeverance ?? '0').gt(0);
        const alreadyCovered =
          frozenLine !== undefined &&
          frozenLine.status === 'calculated' &&
          parsedFrozen !== null &&
          money(parsedFrozen.offboardingLeavePayout ?? '0').gte(estimatedLeavePayoutAmount) &&
          money(parsedFrozen.offboardingSeverance ?? '0').gte(severanceAmount);
        settlementPersistence =
          alreadyCovered || money(totalSettlementAmount).isZero()
            ? 'already_in_frozen_payroll'
            : 'recorded_pending_adjustment_run';
        preserveSettledMonthsOnFrozen =
          settlementPersistence === 'already_in_frozen_payroll' || frozenHasSeverance;
      }

      let sameMonthCompletedTask: { id: string; note: string | null } | undefined;
      let sameMonthSnap: { month: string; settledMonths: number } | null = null;
      let legacySnapshotlessTask: { id: string; note: string | null } | undefined;
      for (const cTask of empCompletedSettlementTasks) {
        const parsedSnap = parseSettlementSnapshotNote(cTask.note);
        if (parsedSnap === null) {
          if (!legacySnapshotlessTask) legacySnapshotlessTask = cTask;
        } else if (parsedSnap.month === targetSettlementMonth && !sameMonthCompletedTask) {
          sameMonthCompletedTask = cTask;
          sameMonthSnap = parsedSnap;
        }
      }
      if (sameMonthSnap && preserveSettledMonthsOnFrozen) {
        settledMonths = Math.max(settledMonths, sameMonthSnap.settledMonths);
      }

      const pendingSettlementTasks = (pendingTasksByEmp.get(emp.id) ?? []).filter(
        (t) => t.category === 'settlement',
      );
      const snapshotPayload = {
        month: targetSettlementMonth,
        leave: estimatedLeavePayoutAmount,
        severance: severanceAmount,
        total: totalSettlementAmount,
        insuredMonths: unemploymentInsuredMonths,
        priorSettled: priorSettledMonths,
        settledMonths,
        incomplete: severanceInputsIncomplete,
        mode: settlementPersistence,
        runId: persistedRunId,
        lineId: persistedLineId,
      };

      let settlementTaskId: string | null = null;
      let completedSettlementCount = 0;

      if (pendingSettlementTasks.length > 0) {
        for (const pTask of pendingSettlementTasks) {
          await ctx.trx
            .updateTable('ludy_hr.offboarding_task')
            .set({
              status: 'completed',
              settlement_amount: totalSettlementAmount,
              note: formatSettlementSnapshotNote(pTask.note, snapshotPayload),
              completed_by: actorUserId,
              completed_at: ctx.now,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', pTask.id)
            .execute();
        }
        completedSettlementCount = pendingSettlementTasks.length;
        settlementTaskId = pendingSettlementTasks[0]!.id;
      } else if (sameMonthCompletedTask || legacySnapshotlessTask) {
        const taskToUpdate = sameMonthCompletedTask ?? legacySnapshotlessTask!;
        await ctx.trx
          .updateTable('ludy_hr.offboarding_task')
          .set({
            settlement_amount: totalSettlementAmount,
            note: formatSettlementSnapshotNote(taskToUpdate.note, snapshotPayload),
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', taskToUpdate.id)
          .execute();
        settlementTaskId = taskToUpdate.id;
      } else {
        const newTaskId = randomUUID();
        await ctx.trx
          .insertInto('ludy_hr.offboarding_task')
          .values({
            org_id: ctx.orgId,
            id: newTaskId,
            legal_entity_id: entityId,
            employee_id: emp.id,
            title: 'Đối chiếu phép năm tồn, tạm ứng và trợ cấp thôi việc cuối kỳ',
            category: 'settlement',
            status: 'completed',
            linked_asset_id: null,
            settlement_amount: totalSettlementAmount,
            due_on: effectiveEndedOn,
            note: formatSettlementSnapshotNote(null, snapshotPayload),
            completed_by: actorUserId,
            completed_at: ctx.now,
            created_by: actorUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .execute();
        completedSettlementCount = 1;
        settlementTaskId = newTaskId;
      }

      totalLeavePayoutDec = totalLeavePayoutDec.plus(money(estimatedLeavePayoutAmount));
      totalSeveranceDec = totalSeveranceDec.plus(money(severanceAmount));
      totalAdvanceBalanceDec = totalAdvanceBalanceDec.plus(money(openAdvanceBalance));
      totalSettlementDec = totalSettlementDec.plus(money(totalSettlementAmount));

      const cert = certAssignmentByEmp.get(emp.id) ?? { issued: false, ref: null };
      if (cert.issued) certificatesIssuedCount += 1;

      employeeResults.push({
        employeeId: emp.id,
        endedOn: effectiveEndedOn,
        employeeStatus: input.markEnded ? 'ended' : (emp.status as 'active' | 'ended'),
        revokedUserId: memberRemoved ? emp.user_id : null,
        completedSettlementTasks: completedSettlementCount,
        unusedLeaveDays,
        estimatedLeavePayoutAmount,
        severanceAmount,
        openAdvanceBalance,
        totalSettlementAmount,
        certificate03Issued: cert.issued,
        certificate03Ref: cert.ref,
        unemploymentInsuredMonths,
        priorSettledMonths,
        severanceInputsIncomplete,
        settlementTaskId,
        payrollRunId: persistedRunId,
        payrollLineId: persistedLineId,
        settlementPersistence,
      });
    }

    if (pitUpdates.length > 0) {
      const ids = pitUpdates.map((u) => u.id);
      const refs = pitUpdates.map((u) => u.ref);
      await sql`
        UPDATE ludy_hr.pit_finalization_item AS p
           SET certificate_03_issued = true,
               certificate_03_ref = v.ref,
               updated_at = ${ctx.now}
          FROM ROWS FROM (pg_catalog.unnest(${ids}::uuid[]), pg_catalog.unnest(${refs}::text[])) AS v(id, ref)
         WHERE p.org_id = ${ctx.orgId}
           AND p.id = v.id
      `.execute(ctx.trx);
    }

    if (pitInserts.length > 0) {
      await ctx.trx
        .insertInto('ludy_hr.pit_finalization_item')
        .values(
          pitInserts.map((ins) => ({
            org_id: ctx.orgId,
            legal_entity_id: entityId,
            tax_year: taxYear,
            employee_id: ins.employeeId,
            eligibility_status: ins.ended ? 'ineligible_ended' : 'unverified',
            continuous_12m: false,
            single_income_attested: false,
            authorization_status: 'not_applicable' as HrPitAuthorizationStatus,
            certificate_03_issued: true,
            certificate_03_ref: ins.ref,
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .execute();
    }

    // Build D02-LT decrease payload via buildD02LtListing for the settled employees
    const d02RunMonthMap = new Map(d02Runs.map((r) => [r.id, r.month]));
    const approvedMonths = [...new Set(d02Runs.map((r) => r.month))].sort();
    const rawSettledLines =
      d02Runs.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_hr.payroll_line')
            .select([
              'run_id',
              'employee_id',
              'kind',
              'adjusts_run_id',
              'gross',
              'employee_insurance',
              'employer_insurance',
              'union_fee',
              'taxable_income',
              'pit',
              'breakdown',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', entityId)
            .where('run_id', 'in', [...d02RunMonthMap.keys()])
            .where('employee_id', 'in', uniqueIds)
            .where('status', '=', 'calculated')
            .execute();

    const settledD02Lines: DeclarationLine[] = rawSettledLines.map((r) => ({
      month: d02RunMonthMap.get(r.run_id) as string,
      employeeId: r.employee_id,
      kind: r.kind as 'pay' | 'adjustment',
      gross: String(r.gross ?? '0'),
      employeeInsurance: String(r.employee_insurance ?? '0'),
      employerInsurance: String(r.employer_insurance ?? '0'),
      unionFee: String(r.union_fee ?? '0'),
      taxableIncome: String(r.taxable_income ?? '0'),
      pit: String(r.pit ?? '0'),
      breakdown: declarationBreakdownOf(r.breakdown, r.kind),
      adjustsMonth: null,
    }));

    const d02DecreaseRows: HrOffboardingD02DecreaseRow[] = [];
    for (const emp of employeesOrdered) {
      const effectiveEndedOn = effectiveEndedOnByEmp.get(emp.id)!;
      const person: DeclarationPerson = {
        employeeId: emp.id,
        name: emp.display_name,
        birthDate: emp.birth_date !== null ? iso(emp.birth_date) : null,
        taxCode: null,
        insuranceNumber: null,
        identityNumber: null,
        position: emp.job_title ?? null,
        workplace: emp.department_id ? (deptNameById.get(emp.department_id) ?? null) : null,
        contracts: contractsByEmp.get(emp.id) ?? [],
        startedOn: startedOnByEmp.get(emp.id) ?? '1900-01-01',
        endedOn: input.markEnded ? effectiveEndedOn : emp.ended_on !== null ? iso(emp.ended_on) : null,
        finalizationAuthorizedYears: [...emp.finalization_authorized_years],
      };
      const empMonthLines = settledD02Lines.filter((l) => l.employeeId === emp.id && l.month === input.month);
      const empPrevLines = approvedMonths.includes(prevMonth)
        ? settledD02Lines.filter((l) => l.employeeId === emp.id && l.month === prevMonth && l.kind === 'pay')
        : null;
      const res = buildD02LtListing({
        month: input.month,
        employer,
        persons: [person],
        lines: empMonthLines,
        previousLines: empPrevLines,
        approvedMonths,
      });
      for (const row of res.document.sheets[0]?.rows ?? []) {
        if (row.movement === 'Giảm lao động') {
          d02DecreaseRows.push({
            employeeId: emp.id,
            name: row.name ?? emp.display_name,
            effectiveOn: row.effectiveOn ?? effectiveEndedOn,
            contractType: row.contractType ?? '',
            wageRetirement: row.wageRetirement ?? '0',
            wageSickness: row.wageSickness ?? '0',
            wageAccident: row.wageAccident ?? '0',
            wageHealth: row.wageHealth ?? '0',
            wageUnemployment: row.wageUnemployment ?? '0',
            note: row.note ?? '',
          });
        }
      }
    }

    // Zero-PII ctx.audit (omits names, certificate_03_ref, overrideNote, and individual amounts)
    ctx.audit({
      month: input.month,
      legalEntityId: entityId,
      requestedCount: uniqueIds.length,
      settledCount: employeeResults.length,
      markEnded: input.markEnded,
      revokeWorkspaceAccess: input.revokeWorkspaceAccess,
      revokedAccessCount,
      issueCertificates: input.issueCertificates,
      certificatesIssuedCount,
      d02DecreaseCount: d02DecreaseRows.length,
      overrideProvided: overrideText.length > 0,
    });

    return {
      month: input.month,
      legalEntityId: entityId,
      settledCount: employeeResults.length,
      certificatesIssuedCount,
      totalLeavePayoutAmount: toMoney(totalLeavePayoutDec),
      totalSeveranceAmount: toMoney(totalSeveranceDec),
      totalAdvanceBalance: toMoney(totalAdvanceBalanceDec),
      totalSettlementAmount: toMoney(totalSettlementDec),
      d02DecreaseCount: d02DecreaseRows.length,
      d02DecreaseRows,
      employees: employeeResults,
    };
  },
});

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() / hrQueries signature and avoids union explosion in .d.ts emit.
export const hrOffboardingPackQueries: QueryDef<any, any>[] = [offboardingPackSummaryQuery];
// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() / hrCommands signature and avoids union explosion in .d.ts emit.
export const hrOffboardingPackCommands: CommandDef<any, any>[] = [
  offboardingPackExportCommand,
  offboardingSettleAndCloseCommand,
];
