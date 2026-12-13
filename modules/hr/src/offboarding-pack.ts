// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 27 (S27-2, #8651): Atomic Settle-and-Close (`hr.offboarding.settle_and_close`) &
// 1-Click 4-Sheet Offboarding Pack `.xlsx` (`hr.payroll.offboarding_pack.summary`, `hr.payroll.offboarding_pack.export`).
// Zero new DB tables, zero cross-module SQL, zero AI calls. Enforces MANAGERS + hr.payroll.run + ctx_le_scope() +
// HR_DECLARATION_MAX_PEOPLE, never opens sealed CCCD/MST/BHXH tokens, omits raw certificate_03_ref from .xlsx,
// acquires sorted employee erasure advisory locks before FOR UPDATE, and writes zero-PII audit rows.
import { createHash } from 'node:crypto';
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
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  calculateSeveranceAllowance,
  countCompletedCalendarMonths,
  money,
  sum,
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
import { computeAnnualLeaveBalance } from './leave.ts';
import { isoDate as iso, monthEnd, monthStart, previousMonth, termsInForceForMonth } from './payroll-dates.ts';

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

function recentCompletedMonths(endedOn: string, count: number): string[] {
  const endMonth = endedOn.slice(0, 7);
  let cursor = endedOn === monthEnd(endMonth) ? endMonth : previousMonth(endMonth);
  const months: string[] = [];
  for (let i = 0; i < count; i += 1) {
    months.push(cursor);
    cursor = previousMonth(cursor);
  }
  return months.reverse();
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

/** Allocates a sequential, non-colliding 03/TNCN reference number (`03TNCN-YYYY-xxxx`) matching Stage 25. */
export function allocateSequential03TncnRef(options: {
  taxYear: number;
  existingRefs: Iterable<string>;
  alreadyIssuedCount: number;
  maxMatchedSeq?: number | undefined;
  refPrefix?: string | undefined;
}): { ref: string; nextSeq: number; usedRefs: Set<string> } {
  const prefix = options.refPrefix ?? `03TNCN-${options.taxYear}`;
  const usedRefs = new Set<string>();
  let computedMaxSeq = options.maxMatchedSeq ?? 0;
  const expectedHead = `${prefix}-`;
  for (const ref of options.existingRefs) {
    if (!ref) continue;
    usedRefs.add(ref);
    if (ref.startsWith(expectedHead)) {
      const tail = ref.slice(expectedHead.length);
      if (/^\d+$/.test(tail)) {
        const parsedSeq = Number(tail);
        if (Number.isSafeInteger(parsedSeq) && parsedSeq > computedMaxSeq) {
          computedMaxSeq = parsedSeq;
        }
      }
    }
  }
  let seq = Math.max(options.alreadyIssuedCount, computedMaxSeq) + 1;
  let ref = `${prefix}-${String(seq).padStart(4, '0')}`;
  while (usedRefs.has(ref)) {
    seq += 1;
    ref = `${prefix}-${String(seq).padStart(4, '0')}`;
  }
  usedRefs.add(ref);
  return { ref, nextSeq: seq + 1, usedRefs };
}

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
  const [endedInMonthEmps, taskCandidateRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .leftJoin('ludy_hr.department as d', (join) =>
        join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .select([
        'e.id',
        'e.display_name',
        'e.birth_date',
        'e.job_title',
        'd.name as department_name',
        'e.status',
        'e.ended_on',
        'e.erased_at',
        'e.finalization_authorized_years',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.legal_entity_id', '=', entityId)
      .where('e.ended_on', '>=', mStart)
      .where('e.ended_on', '<=', mEnd)
      .where(legalEntityScopeSql('e.legal_entity_id'))
      .limit(HR_DECLARATION_MAX_PEOPLE + 1)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.offboarding_task as t')
      .innerJoin('ludy_hr.payroll_employee as e', (join) =>
        join.onRef('e.org_id', '=', 't.org_id').onRef('e.id', '=', 't.employee_id'),
      )
      .select(['t.employee_id'])
      .distinct()
      .where('t.org_id', '=', ctx.orgId)
      .where('t.legal_entity_id', '=', entityId)
      .where('e.status', '=', 'active')
      .where('e.erased_at', 'is', null)
      .where('t.status', '!=', 'cancelled')
      .where((eb) =>
        eb.or([
          eb.and([eb('t.due_on', '>=', mStart), eb('t.due_on', '<=', mEnd)]),
          eb.and([eb('t.due_on', 'is', null), eb('t.status', '=', 'pending')]),
        ]),
      )
      .where(legalEntityScopeSql('t.legal_entity_id'))
      .execute(),
  ]);

  const departingMap = new Map<
    string,
    {
      id: string;
      display_name: string;
      birth_date: Date | string | null;
      job_title: string | null;
      department_name: string | null;
      status: string;
      ended_on: Date | string | null;
      erased_at: Date | string | null;
      finalization_authorized_years: number[];
    }
  >();
  for (const e of endedInMonthEmps) departingMap.set(e.id, e);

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
    const extraActiveEmps = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .leftJoin('ludy_hr.department as d', (join) =>
        join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .select([
        'e.id',
        'e.display_name',
        'e.birth_date',
        'e.job_title',
        'd.name as department_name',
        'e.status',
        'e.ended_on',
        'e.erased_at',
        'e.finalization_authorized_years',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.legal_entity_id', '=', entityId)
      .where('e.id', 'in', extraActiveIds)
      .where(legalEntityScopeSql('e.legal_entity_id'))
      .execute();
    for (const e of extraActiveEmps) {
      // Include active employees without an ended_on in another month
      if (e.ended_on === null || (iso(e.ended_on) >= mStart && iso(e.ended_on) <= mEnd)) {
        departingMap.set(e.id, e);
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
  const extraD02Emps =
    extraD02Ids.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_employee as e')
          .leftJoin('ludy_hr.department as d', (join) =>
            join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
          )
          .select([
            'e.id',
            'e.display_name',
            'e.birth_date',
            'e.job_title',
            'd.name as department_name',
            'e.status',
            'e.ended_on',
            'e.erased_at',
            'e.finalization_authorized_years',
          ])
          .where('e.org_id', '=', ctx.orgId)
          .where('e.legal_entity_id', '=', entityId)
          .where('e.id', 'in', extraD02Ids)
          .where(legalEntityScopeSql('e.legal_entity_id'))
          .execute();

  const allPersonMap = new Map(departingMap);
  for (const e of extraD02Emps) allPersonMap.set(e.id, e);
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

  // Batch-load offboarding & settlement facts for departingIds (zero N+1 queries)
  const monthRunIds = monthAllRuns.map((r) => r.id);
  const [
    assetRows,
    taskRows,
    leavePendingRows,
    correctionPendingRows,
    timesheetPendingRows,
    openAdvanceRows,
    pitRows,
    leaveEntryRows,
    monthPayrollLines,
  ] = departingIds.length === 0
    ? [[], [], [], [], [], [], [], [], []]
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
          .select(['employee_id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityId)
          .where('employee_id', 'in', departingIds)
          .where('status', '!=', 'cancelled')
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
        ctx.trx
          .selectFrom('ludy_hr.timesheet_confirmation as tc')
          .innerJoin('ludy_hr.timesheet_period as tp', (j) =>
            j.onRef('tp.org_id', '=', 'tc.org_id').onRef('tp.id', '=', 'tc.period_id'),
          )
          .select(['tc.employee_id', sql<string>`count(*)`.as('n')])
          .where('tc.org_id', '=', ctx.orgId)
          .where('tc.legal_entity_id', '=', entityId)
          .where('tc.employee_id', 'in', departingIds)
          .where('tp.status', '!=', 'locked')
          .where('tc.status', 'in', ['pending', 'disputed'])
          .groupBy('tc.employee_id')
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.salary_advance_request')
          .select(['employee_id', 'amount'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityId)
          .where('employee_id', 'in', departingIds)
          .where('status', 'in', ['pending_l1', 'pending_final', 'approved'])
          .where('payroll_run_id', 'is', null)
          .execute(),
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
          ? Promise.resolve([])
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

  // Compute needed historical months across all departing employees for 6-month severance average in one query
  const asOfByEmp = new Map<string, string>();
  const neededHistoryMonths = new Set<string>();
  const historyMonthsByEmp = new Map<string, string[]>();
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
    if (hireDate && asOfDate >= hireDate) {
      const totalWorkedMonths = countCompletedCalendarMonths(hireDate, asOfDate);
      const wageMonthsCount = totalWorkedMonths >= 6 ? 6 : Math.max(1, totalWorkedMonths);
      const months = recentCompletedMonths(asOfDate, wageMonthsCount);
      historyMonthsByEmp.set(empId, months);
      for (const m of months) neededHistoryMonths.add(m);
    }
  }

  const historyLines =
    departingIds.length === 0 || neededHistoryMonths.size === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_line as l')
          .innerJoin('ludy_hr.payroll_run as r', (join) =>
            join.onRef('r.org_id', '=', 'l.org_id').onRef('r.id', '=', 'l.run_id'),
          )
          .select(['l.employee_id', 'r.month', 'l.inputs'])
          .where('l.org_id', '=', ctx.orgId)
          .where('r.legal_entity_id', '=', entityId)
          .where('l.employee_id', 'in', departingIds)
          .where('l.kind', '=', 'pay')
          .where('r.status', '!=', 'draft')
          .where('r.month', 'in', [...neededHistoryMonths])
          .execute();

  const allowancesByEmpMonth = new Map<string, string>();
  for (const hl of historyLines) {
    const parsed = zHrPayrollInputs.safeParse(hl.inputs ?? {});
    if (!parsed.success) continue;
    const named = parsed.data.allowances.filter((a) => a.namedInContract).map((a) => a.amount);
    allowancesByEmpMonth.set(`${hl.employee_id}:${hl.month}`, toMoney(sum(named)));
  }

  const assetsByEmp = new Map<string, string[]>();
  for (const a of assetRows) {
    const list = assetsByEmp.get(a.employee_id) ?? [];
    list.push(`${a.asset_code} - ${a.asset_name}`);
    assetsByEmp.set(a.employee_id, list);
  }

  const tasksByEmp = new Map<string, { pending: number; done: number }>();
  for (const t of taskRows) {
    const cur = tasksByEmp.get(t.employee_id) ?? { pending: 0, done: 0 };
    if (t.status === 'pending') cur.pending += 1;
    else if (t.status === 'completed' || t.status === 'waived') cur.done += 1;
    tasksByEmp.set(t.employee_id, cur);
  }

  const leavePendingByEmp = new Map(leavePendingRows.map((r) => [r.employee_id, Number(r.n)]));
  const corrPendingByEmp = new Map(correctionPendingRows.map((r) => [r.employee_id, Number(r.n)]));
  const tsPendingByEmp = new Map(timesheetPendingRows.map((r) => [r.employee_id, Number(r.n)]));

  const advancesByEmp = new Map<string, string[]>();
  for (const adv of openAdvanceRows) {
    const list = advancesByEmp.get(adv.employee_id) ?? [];
    list.push(adv.amount);
    advancesByEmp.set(adv.employee_id, list);
  }

  const pitByEmp = new Map(pitRows.map((p) => [p.employee_id, p]));

  const leaveEntriesByEmp = new Map<string, LeaveEntry[]>();
  for (const le of leaveEntryRows) {
    const list = leaveEntriesByEmp.get(le.employee_id) ?? [];
    list.push({ month: le.month, kind: le.kind, days: le.days, approved: le.approved });
    leaveEntriesByEmp.set(le.employee_id, list);
  }

  // Group month payroll lines by employee (take primary run in order of monthAllRuns)
  const runPriority = new Map(monthAllRuns.map((r, idx) => [r.id, idx]));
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
    if (line.inputs !== null && line.inputs !== undefined) {
      try {
        const parsedInputs = zHrPayrollInputs.parse(line.inputs);
        if (parsedInputs.advance) bucket.advanceDed = bucket.advanceDed.plus(money(parsedInputs.advance));
        for (const ded of parsedInputs.deductions) {
          if (ded.kind === 'advance') bucket.advanceDed = bucket.advanceDed.plus(money(ded.amount));
        }
      } catch {
        // Ignore malformed legacy inputs json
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

    if (firstTerm && hireDate && asOfDate >= hireDate) {
      const leaveSummary = computeAnnualLeaveBalance({
        year: String(taxYear),
        hireDate,
        endedOn: asOfDate,
        asOfMonth: asOfDate.slice(0, 7),
        entries: leaveEntriesByEmp.get(empId) ?? [],
      });
      const rawRemaining = money(leaveSummary.remainingAnnualDays);
      const unusedLeave = rawRemaining.gt(0) ? rawRemaining : money('0');
      unusedLeaveDays = unusedLeave.isInteger() ? unusedLeave.toFixed(0) : unusedLeave.toDecimalPlaces(2).toFixed();

      const currentTerm = termsInForceForMonth(termsAsc, asOfDate.slice(0, 7)) ?? firstTerm;
      baseWage = currentTerm.base_wage;
      const rawDailyWage = money(currentTerm.base_wage).div(26);
      const leavePayoutDec = rawDailyWage.mul(unusedLeave).toDecimalPlaces(0);
      estimatedLeavePayoutAmount = toMoney(leavePayoutDec);

      const totalWorkedMonths = countCompletedCalendarMonths(hireDate, asOfDate);
      const months = historyMonthsByEmp.get(empId) ?? [];
      const sixMonthWages = months.map((m) => {
        const matched = termsInForceForMonth(termsAsc, m) ?? firstTerm;
        const allowanceTotal = allowancesByEmpMonth.get(`${empId}:${m}`) ?? '0';
        return toMoney(money(matched.base_wage).plus(money(allowanceTotal)));
      });
      const sev = calculateSeveranceAllowance({
        totalWorkedMonths,
        unemploymentInsuredMonths: 0,
        priorSettledMonths: 0,
        sixMonthWages,
        terminationReason: 'contract_expired',
      });
      severanceAmount = toMoney(money(sev.amount));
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
    const empAdvances = erased ? [] : (advancesByEmp.get(empId) ?? []);
    const openSalaryAdvancesCount = empAdvances.length;
    const openSalaryAdvanceAmount = empAdvances.length > 0 ? toMoney(sum(empAdvances)) : '0';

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
    };

    const note = erased
      ? 'Hồ sơ đã xóa thông tin định danh theo PDPL'
      : blocked
        ? `Còn ${blockingItemsCount} vướng mắc cần xử lý hoặc ghi chú ngoại lệ`
        : emp.status === 'ended'
          ? 'Đã hoàn tất bàn giao và kết thúc hợp đồng'
          : 'Sẵn sàng chốt & đóng hồ sơ';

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

async function revokeMembershipInBatch(
  ctx: Parameters<Parameters<typeof defineCommand>[0]['handler']>[0],
  targetUserId: string,
): Promise<boolean> {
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

    const taxYear = Number(input.month.slice(0, 4));
    const defaultEndedOn = input.endedOn ?? monthEnd(input.month);
    const empById = new Map(empRows.map((e) => [e.id, e]));

    // Load department names, employments, blockers, and existing PIT finalization rows for the year
    const [
      deptRows,
      employmentRows,
      unreturnedAssets,
      pendingTasks,
      leavePendingRows,
      correctionPendingRows,
      timesheetPendingRows,
      openAdvances,
      leaveEntryRows,
      yearPitItems,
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
        .select(['id', 'employee_id', 'category'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', uniqueIds)
        .where('status', '=', 'pending')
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
      ctx.trx
        .selectFrom('ludy_hr.timesheet_confirmation as tc')
        .innerJoin('ludy_hr.timesheet_period as tp', (j) =>
          j.onRef('tp.org_id', '=', 'tc.org_id').onRef('tp.id', '=', 'tc.period_id'),
        )
        .select(['tc.employee_id', sql<string>`count(*)`.as('n')])
        .where('tc.org_id', '=', ctx.orgId)
        .where('tc.legal_entity_id', '=', entityId)
        .where('tc.employee_id', 'in', uniqueIds)
        .where('tp.status', '!=', 'locked')
        .where('tc.status', 'in', ['pending', 'disputed'])
        .groupBy('tc.employee_id')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.salary_advance_request')
        .select(['employee_id', 'amount'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', uniqueIds)
        .where('status', 'in', ['pending_l1', 'pending_final', 'approved'])
        .where('payroll_run_id', 'is', null)
        .execute(),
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
        : Promise.resolve([]),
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
    const historyMonthsByEmp = new Map<string, string[]>();
    const neededHistoryMonths = new Set<string>();
    for (const emp of empRows) {
      const endedOn = input.endedOn ?? (emp.ended_on !== null ? iso(emp.ended_on) : defaultEndedOn);
      const firstStart = startedOnByEmp.get(emp.id);
      if (firstStart && endedOn < firstStart) {
        throw new DomainError('HR_END_BEFORE_START', 422, 'Ngày nghỉ việc không thể trước ngày bắt đầu làm việc');
      }
      effectiveEndedOnByEmp.set(emp.id, endedOn);
      if (firstStart) {
        const totalWorkedMonths = countCompletedCalendarMonths(firstStart, endedOn);
        const wageMonthsCount = totalWorkedMonths >= 6 ? 6 : Math.max(1, totalWorkedMonths);
        const months = recentCompletedMonths(endedOn, wageMonthsCount);
        historyMonthsByEmp.set(emp.id, months);
        for (const m of months) neededHistoryMonths.add(m);
      }
    }

    const assetsByEmp = new Map<string, Array<{ asset_code: string; asset_name: string }>>();
    for (const a of unreturnedAssets) {
      const list = assetsByEmp.get(a.employee_id) ?? [];
      list.push({ asset_code: a.asset_code, asset_name: a.asset_name });
      assetsByEmp.set(a.employee_id, list);
    }

    const tasksByEmp = new Map<string, Array<{ id: string; category: string }>>();
    for (const t of pendingTasks) {
      const list = tasksByEmp.get(t.employee_id) ?? [];
      list.push({ id: t.id, category: t.category });
      tasksByEmp.set(t.employee_id, list);
    }

    const leavePendingByEmp = new Map(leavePendingRows.map((r) => [r.employee_id, Number(r.n)]));
    const corrPendingByEmp = new Map(correctionPendingRows.map((r) => [r.employee_id, Number(r.n)]));
    const tsPendingByEmp = new Map(timesheetPendingRows.map((r) => [r.employee_id, Number(r.n)]));

    const advancesByEmp = new Map<string, string[]>();
    for (const adv of openAdvances) {
      const list = advancesByEmp.get(adv.employee_id) ?? [];
      list.push(adv.amount);
      advancesByEmp.set(adv.employee_id, list);
    }

    // Validate blockers across all requested employees before mutating anything
    const overrideText = input.overrideNote?.trim() ?? '';
    for (const empId of uniqueIds) {
      const emp = empById.get(empId)!;
      const empAssets = assetsByEmp.get(empId) ?? [];
      const empTasks = tasksByEmp.get(empId) ?? [];
      const willRemoveMember = Boolean(input.revokeWorkspaceAccess && emp.user_id && activeMemberSet.has(emp.user_id));
      const remainingPendingTasks = empTasks.filter((t) => !(willRemoveMember && t.category === 'access'));
      const empAdvances = advancesByEmp.get(empId) ?? [];

      const check = evaluateOffboardingBlockers(
        {
          unreturnedAssetsCount: empAssets.length,
          pendingTasksCount: remainingPendingTasks.length,
          openSalaryAdvancesCount: empAdvances.length,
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

    // Batch-load historical pay lines for severance + D02-LT approved runs
    const prevMonth = previousMonth(input.month);
    const [historyLines, d02Runs] = await Promise.all([
      neededHistoryMonths.size === 0
        ? Promise.resolve([])
        : ctx.trx
            .selectFrom('ludy_hr.payroll_line as l')
            .innerJoin('ludy_hr.payroll_run as r', (join) =>
              join.onRef('r.org_id', '=', 'l.org_id').onRef('r.id', '=', 'l.run_id'),
            )
            .select(['l.employee_id', 'r.month', 'l.inputs'])
            .where('l.org_id', '=', ctx.orgId)
            .where('r.legal_entity_id', '=', entityId)
            .where('l.employee_id', 'in', uniqueIds)
            .where('l.kind', '=', 'pay')
            .where('r.status', '!=', 'draft')
            .where('r.month', 'in', [...neededHistoryMonths])
            .execute(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'month', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('status', 'in', [...APPROVED_STATUSES])
        .where('month', 'in', [input.month, prevMonth])
        .where(legalEntityScopeSql('legal_entity_id'))
        .execute(),
    ]);

    const allowancesByEmpMonth = new Map<string, string>();
    for (const hl of historyLines) {
      const parsed = zHrPayrollInputs.safeParse(hl.inputs ?? {});
      if (!parsed.success) continue;
      const named = parsed.data.allowances.filter((a) => a.namedInContract).map((a) => a.amount);
      allowancesByEmpMonth.set(`${hl.employee_id}:${hl.month}`, toMoney(sum(named)));
    }

    const leaveEntriesByEmp = new Map<string, LeaveEntry[]>();
    for (const le of leaveEntryRows) {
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
    const usedRefs = new Set<string>(existingRefs);

    const employeesOrdered = [...empRows].sort(
      (a, b) => a.display_name.localeCompare(b.display_name, 'vi') || a.id.localeCompare(b.id),
    );

    const pitUpdates: Array<{ id: string; ref: string }> = [];
    const pitInserts: Array<{ employeeId: string; ref: string; ended: boolean }> = [];
    const certAssignmentByEmp = new Map<string, { issued: boolean; ref: string | null }>();

    if (input.issueCertificates) {
      let runningIssuedCount = alreadyIssuedCount;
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
        const allocated = allocateSequential03TncnRef({
          taxYear,
          existingRefs: usedRefs,
          alreadyIssuedCount: runningIssuedCount,
        });
        usedRefs.add(allocated.ref);
        runningIssuedCount += 1;
        certAssignmentByEmp.set(emp.id, { issued: true, ref: allocated.ref });
        if (existingItem) {
          pitUpdates.push({ id: existingItem.id, ref: allocated.ref });
        } else {
          pitInserts.push({
            employeeId: emp.id,
            ref: allocated.ref,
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

      const completedSettlement = await ctx.trx
        .updateTable('ludy_hr.offboarding_task')
        .set({
          status: 'completed',
          completed_by: actorUserId,
          completed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('category', '=', 'settlement')
        .where('status', '=', 'pending')
        .returning('id')
        .execute();

      const termsAsc = termsByEmp.get(emp.id) ?? [];
      const firstTerm = termsAsc[0];
      const hireDate = firstTerm ? iso(firstTerm.effective_from) : null;
      let unusedLeaveDays = '0';
      let estimatedLeavePayoutAmount = '0';
      let severanceAmount = '0';
      if (firstTerm && hireDate && effectiveEndedOn >= hireDate) {
        const leaveSummary = computeAnnualLeaveBalance({
          year: String(taxYear),
          hireDate,
          endedOn: effectiveEndedOn,
          asOfMonth: effectiveEndedOn.slice(0, 7),
          entries: leaveEntriesByEmp.get(emp.id) ?? [],
        });
        const rawRemaining = money(leaveSummary.remainingAnnualDays);
        const unusedLeave = rawRemaining.gt(0) ? rawRemaining : money('0');
        unusedLeaveDays = unusedLeave.isInteger() ? unusedLeave.toFixed(0) : unusedLeave.toDecimalPlaces(2).toFixed();
        const currentTerm = termsInForceForMonth(termsAsc, effectiveEndedOn.slice(0, 7)) ?? firstTerm;
        const rawDailyWage = money(currentTerm.base_wage).div(26);
        estimatedLeavePayoutAmount = toMoney(rawDailyWage.mul(unusedLeave).toDecimalPlaces(0));

        const totalWorkedMonths = countCompletedCalendarMonths(hireDate, effectiveEndedOn);
        const months = historyMonthsByEmp.get(emp.id) ?? [];
        const sixMonthWages = months.map((m) => {
          const matched = termsInForceForMonth(termsAsc, m) ?? firstTerm;
          const allowanceTotal = allowancesByEmpMonth.get(`${emp.id}:${m}`) ?? '0';
          return toMoney(money(matched.base_wage).plus(money(allowanceTotal)));
        });
        const sev = calculateSeveranceAllowance({
          totalWorkedMonths,
          unemploymentInsuredMonths: 0,
          priorSettledMonths: 0,
          sixMonthWages,
          terminationReason,
        });
        severanceAmount = toMoney(money(sev.amount));
      }

      const empAdvances = advancesByEmp.get(emp.id) ?? [];
      const openAdvanceBalance = empAdvances.length > 0 ? toMoney(sum(empAdvances)) : '0';
      const totalSettlementAmount = toMoney(money(estimatedLeavePayoutAmount).plus(money(severanceAmount)));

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
        completedSettlementTasks: completedSettlement.length,
        unusedLeaveDays,
        estimatedLeavePayoutAmount,
        severanceAmount,
        openAdvanceBalance,
        totalSettlementAmount,
        certificate03Issued: cert.issued,
        certificate03Ref: cert.ref,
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

export const hrOffboardingPackQueries = [offboardingPackSummaryQuery];
export const hrOffboardingPackCommands = [offboardingPackExportCommand, offboardingSettleAndCloseCommand];
