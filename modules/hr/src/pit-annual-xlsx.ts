// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 25 (S25-2, #8576): Formula-injection-safe 4-sheet Excel (.xlsx) builder for the Annual PIT Finalization Pack:
// 1. Doi chieu 3335 nam (Annual PIT totals + GL 3335 tie-out + 08/UQ & 03/TNCN readiness counts)
// 2. 05-1-BK-QTT-TNCN (Resident employee annual PIT schedule via buildAnnual)
// 3. 05-2-BK-QTT-TNCN (Contractor/10%/20% PIT schedule via loadQtt052Document)
// 4. 08-UQ & 03-TNCN (Per-employee checklist status without raw certificate refs or CCCD/MST)
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import {
  HR_ERASED_NAME,
  type HrDeclarationDocument,
  type HrPitAnnualPackSummary,
  type HrPitAuthorizationStatus,
  type HrPitEligibilityStatus,
} from '@ludy/kernel-contract';
import {
  DECLARATION_NOT_SENT,
  DECLARATION_NOTICE,
  type DeclarationDocument,
  type DeclarationEmployer,
} from './declarations.ts';
import {
  addTextRow,
  setCountCell,
  setMoneyCell,
  setSafeText,
  writeDeclarationBanner,
  writeDeclarationTable,
} from './filing-pack-xlsx.ts';

export interface PitAnnualChecklistExportRow {
  employeeName: string;
  eligibilityStatus: HrPitEligibilityStatus;
  authorizationStatus: HrPitAuthorizationStatus;
  certificate03Issued: boolean;
  erased: boolean;
}

export interface BuildPitAnnualPackWorkbookInput {
  summary: HrPitAnnualPackSummary;
  employer: DeclarationEmployer;
  qtt051Doc: DeclarationDocument;
  qtt052Doc: HrDeclarationDocument;
  checklistRows: readonly PitAnnualChecklistExportRow[];
  sealedNotice: string;
  brand?: string;
}

const ELIGIBILITY_LABEL: Readonly<Record<HrPitEligibilityStatus, string>> = {
  eligible: 'Đủ điều kiện ủy quyền',
  ineligible_mid_year: 'Không đủ điều kiện (vào giữa năm)',
  ineligible_multi_income: 'Không đủ điều kiện (nhiều nguồn thu nhập)',
  ineligible_ended: 'Không đủ điều kiện (đã nghỉ việc)',
  ineligible_flat_tax: 'Không đủ điều kiện (khấu trừ toàn phần / dưới 3 tháng)',
  unverified: 'Chưa xác minh cam kết một nguồn thu nhập',
};

const AUTHORIZATION_LABEL: Readonly<Record<HrPitAuthorizationStatus, string>> = {
  not_requested: 'Chưa gửi yêu cầu ủy quyền',
  pending_employee: 'Nhân viên đã cam kết (chờ ký 08/UQ)',
  pending_sign: 'Đang chờ ký số 08/UQ-QTT-TNCN',
  authorized: 'Đã ủy quyền quyết toán (08/UQ)',
  declined: 'Từ chối ủy quyền (tự quyết toán)',
  not_applicable: 'Không áp dụng ủy quyền (tự quyết toán)',
};

function writeDocNotes(ws: ExcelJS.Worksheet, notes: readonly string[]): void {
  addTextRow(ws, []);
  addTextRow(ws, ['Ghi chú'], true);
  for (const note of notes) {
    addTextRow(ws, [note]);
  }
}

/** Builds a formula-injection-safe 4-sheet Excel (.xlsx) workbook for the Annual PIT Finalization Pack. */
export async function buildPitAnnualPackWorkbook(input: BuildPitAnnualPackWorkbookInput): Promise<Uint8Array> {
  const { summary, employer, qtt051Doc, qtt052Doc, checklistRows, sealedNotice, brand = 'Ludy' } = input;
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
    // Sheet 1: Annual 3335 Tie-Out & Readiness Summary
    const wsCover = workbook.addWorksheet('Doi chieu 3335 nam');
    addTextRow(wsCover, [DECLARATION_NOTICE.toUpperCase()], true);
    addTextRow(wsCover, [`GÓI QUYẾT TOÁN THUẾ TNCN NĂM ${summary.taxYear} - ĐỐI CHIẾU TK 3335`], true);
    addTextRow(wsCover, [DECLARATION_NOT_SENT]);
    addTextRow(wsCover, ['Đơn vị', employer.name]);
    addTextRow(wsCover, ['Mã số thuế', employer.taxCode ?? '']);
    addTextRow(wsCover, ['Địa chỉ', employer.address ?? '']);
    addTextRow(wsCover, ['Năm tính thuế', String(summary.taxYear)]);
    addTextRow(wsCover, ['Số tháng bảng lương đã duyệt', String(summary.approvedMonths.length)]);
    addTextRow(wsCover, ['Số lượt chi trả CTV đã duyệt', String(summary.contractorPayoutCount)]);
    addTextRow(wsCover, []);

    addTextRow(wsCover, ['1. Đối chiếu thuế TNCN năm và TK 3335 trên Sổ cái'], true);
    addTextRow(wsCover, ['Chỉ tiêu', 'Số tiền / Giá trị', 'Ghi chú'], true);

    const writeMoneySummaryRow = (label: string, amount: string, note = '') => {
      const row = wsCover.addRow([]);
      setSafeText(row.getCell(1), label);
      setMoneyCell(row.getCell(2), amount);
      setSafeText(row.getCell(3), note);
      row.commit();
    };

    writeMoneySummaryRow('Thuế TNCN nhân viên đã khấu trừ (Bảng lương năm)', summary.employeePitTotal);
    writeMoneySummaryRow('Thuế TNCN CTV/vãng lai đã khấu trừ (05-2/BK-QTT-TNCN)', summary.contractorPitTotal);
    writeMoneySummaryRow('Tổng thuế TNCN dự kiến quyết toán năm', summary.expectedTotalPit);
    writeMoneySummaryRow('Sổ cái TK 3335 Có năm', summary.gl3335AnnualCredit);
    writeMoneySummaryRow('Sổ cái TK 3335 Nợ năm', summary.gl3335AnnualDebit);
    writeMoneySummaryRow(
      'Chênh lệch (Bảng lương & CTV - Có TK 3335)',
      summary.annualDelta,
      !summary.glAvailable ? 'Chưa có sổ cái' : summary.pitMatchesGl ? 'Khớp' : 'Chênh lệch',
    );

    addTextRow(wsCover, []);
    addTextRow(wsCover, ['2. Tóm tắt sẵn sàng phụ lục và hồ sơ 08/UQ, 03/TNCN'], true);
    addTextRow(wsCover, ['Chỉ tiêu', 'Số lượng'], true);

    const writeCountSummaryRow = (label: string, count: number) => {
      const row = wsCover.addRow([]);
      setSafeText(row.getCell(1), label);
      setCountCell(row.getCell(2), String(count));
      row.commit();
    };

    writeCountSummaryRow('Số nhân viên trong phụ lục 05-1/BK-QTT-TNCN', summary.row051Count);
    writeCountSummaryRow('Số cá nhân trong phụ lục 05-2/BK-QTT-TNCN', summary.row052Count);
    writeCountSummaryRow('Nhân viên đủ điều kiện ủy quyền 08/UQ', summary.eligibleCount);
    writeCountSummaryRow('Nhân viên đã ủy quyền 08/UQ', summary.authorizedCount);
    writeCountSummaryRow('Nhân viên đã cấp chứng từ 03/TNCN', summary.issued03TncnCount);
    writeCountSummaryRow('Nhân viên cần cấp chứng từ 03/TNCN', summary.missing03TncnCount);

    addTextRow(wsCover, []);
    addTextRow(wsCover, ['Lưu ý'], true);
    addTextRow(wsCover, [sealedNotice]);
    for (const warning of summary.warnings) {
      addTextRow(wsCover, [warning]);
    }
    wsCover.commit();

    // Sheet 2: 05-1-BK-QTT-TNCN (from buildAnnual)
    const ws051 = workbook.addWorksheet('05-1-BK-QTT-TNCN');
    writeDeclarationBanner(ws051, qtt051Doc);
    for (let i = 0; i < qtt051Doc.sheets.length; i += 1) {
      addTextRow(ws051, []);
      writeDeclarationTable(ws051, qtt051Doc.sheets[i]!, i === 0);
    }
    writeDocNotes(ws051, qtt051Doc.notes);
    ws051.commit();

    // Sheet 3: 05-2-BK-QTT-TNCN (from loadQtt052Document)
    const ws052 = workbook.addWorksheet('05-2-BK-QTT-TNCN');
    writeDeclarationBanner(ws052, qtt052Doc);
    for (let i = 0; i < qtt052Doc.sheets.length; i += 1) {
      addTextRow(ws052, []);
      writeDeclarationTable(ws052, qtt052Doc.sheets[i]!, i === 0);
    }
    writeDocNotes(ws052, qtt052Doc.notes);
    ws052.commit();

    // Sheet 4: 08-UQ & 03-TNCN checklist status (never exposes raw certificate_03_ref or CCCD/MST)
    const wsChecklist = workbook.addWorksheet('08-UQ & 03-TNCN');
    addTextRow(wsChecklist, [DECLARATION_NOTICE.toUpperCase()], true);
    addTextRow(
      wsChecklist,
      [`TỔNG HỢP ỦY QUYỀN 08/UQ-QTT-TNCN VÀ CHỨNG TỪ 03/TNCN NĂM ${summary.taxYear}`],
      true,
    );
    addTextRow(wsChecklist, [DECLARATION_NOT_SENT]);
    addTextRow(wsChecklist, ['Đơn vị', employer.name]);
    addTextRow(wsChecklist, ['Năm tính thuế', String(summary.taxYear)]);
    addTextRow(wsChecklist, []);
    addTextRow(
      wsChecklist,
      [
        'STT',
        'Họ và tên nhân viên',
        'Điều kiện 08/UQ',
        'Trạng thái 08/UQ-QTT-TNCN',
        'Đã cấp chứng từ 03/TNCN',
        'Ghi chú',
      ],
      true,
    );
    checklistRows.forEach((item, index) => {
      const row = wsChecklist.addRow([]);
      const displayName = item.erased ? HR_ERASED_NAME : item.employeeName;
      const certStatus = item.authorizationStatus === 'authorized'
        ? 'Không cần (đã ủy quyền)'
        : item.certificate03Issued
          ? 'Đã cấp'
          : 'Chưa cấp';
      const note = item.erased ? 'Hồ sơ đã xóa thông tin định danh theo PDPL' : '';
      setCountCell(row.getCell(1), String(index + 1));
      setSafeText(row.getCell(2), displayName);
      setSafeText(row.getCell(3), ELIGIBILITY_LABEL[item.eligibilityStatus]);
      setSafeText(row.getCell(4), AUTHORIZATION_LABEL[item.authorizationStatus]);
      setSafeText(row.getCell(5), certStatus);
      setSafeText(row.getCell(6), note);
      row.commit();
    });
    writeDocNotes(wsChecklist, [sealedNotice]);
    wsChecklist.commit();

    await workbook.commit();
  } catch (error) {
    sink.destroy();
    throw error;
  }

  await finished;
  return new Uint8Array(Buffer.concat(chunks));
}
